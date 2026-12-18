#!/usr/bin/env node
// Drives a vehicle round a real bend against the deployed backend and checks
// that the curve physics shows up in the alert it receives.
const WS = process.env.DK_WS || 'wss://ub0me3z3ib.execute-api.ap-southeast-2.amazonaws.com/v1';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const uuid = () => crypto.randomUUID();
const M = 1 / 111320;
const BASE = 30 + Math.random() * 20;

function connect(role='driver', sid=uuid()) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(`${WS}?sid=${sid}&role=${role}&lang=en&pv=1`);
    ws.frames = []; ws.sid = sid;
    ws.onmessage = e => ws.frames.push(JSON.parse(e.data));
    ws.onopen = () => { ws.send(JSON.stringify({type:'hello'})); res(ws); };
    ws.onerror = () => rej(new Error('socket'));
    setTimeout(() => rej(new Error('timeout')), 12000);
  });
}
const tx = (w,o) => w.send(JSON.stringify(o));
const last = (w,t) => w.frames.filter(f=>f.type===t).at(-1);

// Walk a vehicle along an arc of the given radius, sending pings as it goes.
async function driveArc(ws, lat0, lon0, radiusM, speedMs, cls, steps=5, dtMs=900) {
  const omega = speedMs / radiusM;             // rad/s
  let heading = 0, lat = lat0, lon = lon0;
  for (let i = 0; i < steps; i++) {
    tx(ws, { type:'ping', seq:i, lat, lon, heading, speed:speedMs, acc:6, vehicleClass:cls });
    await sleep(dtMs);
    const dt = dtMs/1000;
    heading = (heading + omega*dt*180/Math.PI) % 360;
    const d = speedMs*dt;
    lat += d*Math.cos(heading*Math.PI/180)*M;
    lon += d*Math.sin(heading*Math.PI/180)*M/Math.cos(lat*Math.PI/180);
  }
  return { lat, lon, heading };
}

let pass=0, fail=0;
const check=(n,ok,d='')=>{ ok?(pass++,console.log('  PASS ',n)):(fail++,console.log('  FAIL ',n,d?'-> '+d:'')); };

const main = async () => {
  console.log('Curve behaviour against the deployed backend\n');

  // ---- straight reference ----
  console.log('[A] car on a straight road, hazard 300 m ahead');
  let lat = BASE, lon = 77.5;
  const lead = await connect(), car = await connect();
  await sleep(2000);
  tx(lead, { type:'ping', seq:1, lat: lat+300*M, lon, heading:0, speed:22.2, acc:6, vehicleClass:'car' });
  for (let i=0;i<5;i++){ tx(car,{type:'ping',seq:i,lat,lon,heading:0,speed:22.2,acc:6,vehicleClass:'car'}); await sleep(800); }
  await sleep(1500); car.frames.length=0;
  tx(lead, { type:'hazard', clientEventId:uuid(), kind:'brake', lat:lat+300*M, lon, heading:0,
             speed:18, peak:7.8, durationMs:620, gpsConfirmed:true });
  await sleep(3000);
  const straight = last(car,'alert');
  check('alert on straight road', !!straight);
  if (straight) console.log(`         urgency=${straight.urgency} margin=${straight.marginRatio} onCurve=${straight.onCurve} cornerLimited=${straight.cornerLimited}`);
  lead.close(); car.close();

  // ---- truck on a tight bend ----
  console.log('\n[B] truck on a 150 m bend, hazard ahead');
  lat = BASE + 1.0;
  const lead2 = await connect(), truck = await connect();
  await sleep(2000);
  const end = await driveArc(truck, lat, lon, 150, 22.2, 'truck', 5, 900);
  // Put the hazard ahead along the truck's current heading.
  const hz = { lat: end.lat + 250*Math.cos(end.heading*Math.PI/180)*M,
               lon: end.lon + 250*Math.sin(end.heading*Math.PI/180)*M/Math.cos(end.lat*Math.PI/180) };
  tx(lead2, { type:'ping', seq:1, lat:hz.lat, lon:hz.lon, heading:end.heading, speed:20, acc:6, vehicleClass:'car' });
  await sleep(1500); truck.frames.length=0;
  tx(lead2, { type:'hazard', clientEventId:uuid(), kind:'brake', lat:hz.lat, lon:hz.lon,
              heading:end.heading, speed:15, peak:7.8, durationMs:620, gpsConfirmed:true });
  await sleep(3000);
  const curved = last(truck,'alert');
  check('alert reaches a vehicle mid-bend', !!curved,
        JSON.stringify(truck.frames.map(f=>f.type)));
  if (curved) {
    console.log(`         urgency=${curved.urgency} margin=${curved.marginRatio} onCurve=${curved.onCurve} cornerLimited=${curved.cornerLimited} advised=${curved.advisedSpeedKmh}kmh`);
    check('backend detected the curve', curved.onCurve === true, `onCurve=${curved.onCurve}`);
    check('margin tighter than on the straight',
          straight ? curved.marginRatio < straight.marginRatio : false,
          `${curved.marginRatio} vs ${straight?.marginRatio}`);
  }
  lead2.close(); truck.close();

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail?1:0);
};
main().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
