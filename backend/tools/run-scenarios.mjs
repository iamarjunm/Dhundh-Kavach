#!/usr/bin/env node
// Headless runner for the same scenarios the browser console uses.
import { SCENARIOS, M, band } from './scenarios.js';
const WS = process.env.DK_WS || 'wss://ub0me3z3ib.execute-api.ap-southeast-2.amazonaws.com/v1';
const sleep = ms => new Promise(r => setTimeout(r, ms));

function connect(label, lang) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(`${WS}?sid=${crypto.randomUUID()}&role=driver&lang=${lang||'hi'}&pv=1`);
    ws.label = label; ws.alerts = []; ws.clears = []; ws.acks = []; ws.errors = [];
    ws.onopen = () => { ws.send(JSON.stringify({type:'hello'})); res(ws); };
    ws.onerror = () => rej(new Error('socket ' + label));
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.type === 'alert') { m.via = label; ws.alerts.push(m); }
      if (m.type === 'clear') ws.clears.push(m);
      if (m.type === 'hazardAck') ws.acks.push(m);
      if (m.type === 'error') ws.errors.push(m);
    };
    setTimeout(() => rej(new Error('timeout ' + label)), 12000);
  });
}
const tx = (ws,o) => ws.send(JSON.stringify(o));

async function run(s) {
  const lat = band(), lon = 77.5, spec = s.build(lat, lon), socks = {};
  try {
    for (const v of spec.vehicles) { socks[v.id] = await connect(v.id, v.lang); await sleep(150); }
    await sleep(1400);
    for (const v of spec.vehicles)
      tx(socks[v.id], {type:'ping',seq:1,lat:v.lat,lon:v.lon,heading:v.heading,speed:v.speed,acc:6,vehicleClass:v.cls});
    await sleep(2200);
    Object.values(socks).forEach(w => { w.alerts.length=0;w.clears.length=0;w.acks.length=0;w.errors.length=0; });

    const fire = step => {
      const v = spec.vehicles.find(x => x.id === step.from);
      tx(socks[step.from], {type:'hazard',clientEventId:crypto.randomUUID(),kind:step.kind,
        manualKind:step.manualKind,lat:v.lat,lon:v.lon,heading:v.heading,speed:v.speed*0.8,
        peak:step.kind==='crash'?42:7.8,durationMs:step.kind==='crash'?300:640,gpsConfirmed:true});
    };
    if (spec.spam) for (let i=0;i<spec.spam.times;i++){ fire(spec.spam); await sleep(220); }
    if (spec.act) fire(spec.act);
    await sleep(2600);
    if (spec.then) { await sleep(spec.then.afterMs||0); fire(spec.then); await sleep(2800); }
    if (spec.drivePast) {
      await sleep(spec.drivePast.afterMs||0);
      // Drive past in realistic steps: one big jump trips the implausible
      // movement check, which is the backend being right and the test wrong.
      const v = spec.vehicles.find(x => x.id === spec.drivePast.who);
      let y = v.lat;
      for (let i = 0; i < spec.drivePast.steps; i++) {
        y += spec.drivePast.stepM * M;
        tx(socks[v.id], { type:'ping', seq: 2 + i, lat: y, lon: v.lon,
          heading: v.heading, speed: v.speed, acc: 6, vehicleClass: v.cls });
        await sleep(2600);
      }
      await sleep(1500);
    }
    const watchers = spec.vehicles.filter(v=>v.watch).map(v=>socks[v.id]);
    const alerts = watchers.flatMap(w=>w.alerts), clears = watchers.flatMap(w=>w.clears);
    const acks = Object.values(socks).flatMap(w=>w.acks), errs = Object.values(socks).flatMap(w=>w.errors);
    return { ok: !!spec.check(alerts.at(-1), alerts, clears, acks, errs), alerts, clears, acks, errs };
  } finally { Object.values(socks).forEach(w => { try { w.close(); } catch {} }); }
}

const main = async () => {
  console.log(`${SCENARIOS.length} scenarios against ${WS}\n`);
  let pass = 0, fail = 0;
  for (const s of SCENARIOS) {
    let r;
    try { r = await run(s); } catch (e) { r = { ok:false, alerts:[], clears:[], acks:[], errs:[], err:e.message }; }
    r.ok ? pass++ : fail++;
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${s.name}`);
    if (r.err) console.log(`        error: ${r.err}`);
    else {
      const a = r.alerts.at(-1);
      console.log(`        alerts=${r.alerts.length}${a ? ` last=${a.kind}/${a.urgency} ${a.distanceM}m ${a.clipUrl}` : ''}` +
        (r.clears.length ? ` clears=${r.clears.map(c=>c.reason).join(',')}` : '') +
        (r.errs.length ? ` errors=${[...new Set(r.errs.map(e=>e.code))].join(',')}` : ''));
    }
    await sleep(500);
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
};
main();
