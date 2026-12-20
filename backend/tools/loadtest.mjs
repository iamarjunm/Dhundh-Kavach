#!/usr/bin/env node
// Concurrent drivers pinging on a shared stretch of road, then one brakes.
// Measures ping throughput, alert fan-out and latency under load.
const WS = process.env.DK_WS || 'wss://ub0me3z3ib.execute-api.ap-southeast-2.amazonaws.com/v1';
const N = Number(process.argv[2] || 40);
const SECONDS = Number(process.argv[3] || 12);
const M = 1 / 111320;
const LAT = 15 + Math.random() * 10, LON = 77.5;
const sleep = ms => new Promise(r => setTimeout(r, ms));

const cars = [];
let pings = 0, alerts = 0, errors = 0, frames = 0;
const byType = {};
const latencies = [];
let hazardSentAt = 0;

function open(i) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(`${WS}?sid=${crypto.randomUUID()}&role=driver&lang=${i%2?'hi':'en'}&pv=1`);
    ws.i = i; ws.x = -i * 45;            // 45 m apart, car 0 at the front
    ws.onmessage = e => {
      frames++;
      const m = JSON.parse(e.data);
      byType[m.type] = (byType[m.type] || 0) + 1;
      if (m.type === 'alert') { alerts++; if (hazardSentAt) latencies.push(Date.now() - hazardSentAt); }
      if (m.type === 'error') errors++;
    };
    ws.onopen = () => { ws.send(JSON.stringify({ type: 'hello' })); res(ws); };
    ws.onerror = () => rej(new Error('socket ' + i));
    setTimeout(() => rej(new Error('timeout ' + i)), 15000);
  });
}

const main = async () => {
  console.log(`${N} concurrent drivers, ${SECONDS}s of pings, 45 m apart\n`);
  const t0 = Date.now();
  for (let i = 0; i < N; i += 10) {
    cars.push(...await Promise.all(Array.from({length: Math.min(10, N-i)}, (_, k) => open(i+k))));
    await sleep(250);
  }
  console.log(`connected ${cars.length} in ${Date.now()-t0} ms`);

  // Everyone pings for a while, 3 s apart, staggered.
  const stop = Date.now() + SECONDS * 1000;
  const tick = async (ws) => {
    while (Date.now() < stop) {
      if (ws.readyState === 1) {
        ws.x += 22.2 * 3;
        ws.send(JSON.stringify({ type:'ping', seq: ++ws.seq || 1,
          lat: LAT + ws.x * M, lon: LON, heading: 0, speed: 22.2, acc: 6,
          vehicleClass: ws.i % 5 === 0 ? 'truck' : 'car' }));
        pings++;
      }
      await sleep(3000 + Math.random() * 400);
    }
  };
  const pt0 = Date.now();
  await Promise.all(cars.map(tick));
  const pingSecs = (Date.now() - pt0) / 1000;

  // The lead car brakes. Everyone behind within the alert radius should hear it.
  await sleep(1200);
  alerts = 0; latencies.length = 0;
  hazardSentAt = Date.now();
  cars[0].send(JSON.stringify({ type:'hazard', clientEventId: crypto.randomUUID(),
    kind:'brake', lat: LAT + cars[0].x * M, lon: LON, heading: 0, speed: 18,
    peak: 7.8, durationMs: 640, gpsConfirmed: true }));
  await sleep(5000);

  latencies.sort((a,b)=>a-b);
  const pct = p => latencies.length ? latencies[Math.floor(latencies.length*p)] : 0;
  console.log(`\npings sent        : ${pings} over ${pingSecs.toFixed(1)}s = ${(pings/pingSecs).toFixed(1)}/s`);
  console.log(`frames received   : ${frames}`);
  console.log(`errors            : ${errors}`);
  console.log(`alerted by 1 brake: ${alerts} of ${N} vehicles`);
  console.log(`alert latency     : p50 ${pct(0.5)} ms  p90 ${pct(0.9)} ms  max ${latencies.at(-1)||0} ms`);
  console.log(`frames per ping   : ${(frames/Math.max(1,pings)).toFixed(2)}  (1.0 would mean a reply to every ping)`);
  console.log('frame breakdown   :', JSON.stringify(byType));
  cars.forEach(c => c.close());
  await sleep(500);
  process.exit(0);
};
main().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
