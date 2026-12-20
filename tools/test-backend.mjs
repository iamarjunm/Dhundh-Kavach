#!/usr/bin/env node
// End-to-end tests against the deployed backend.
//   node tools/test-backend.mjs [wss://...]
// Each test uses its own latitude band so runs cannot contaminate each other.

const WS = process.argv[2] || process.env.DK_WS
  || 'wss://ub0me3z3ib.execute-api.ap-southeast-2.amazonaws.com/v1';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const uuid = () => crypto.randomUUID();
const M = 1 / 111320;                       // metres -> degrees latitude
// A fresh latitude band per run as well as per test: hazards live for 10
// minutes, so re-using a band would let the previous run's hazards leak in.
let band = 0;
// Continuous, not stepped: a stepped offset lands on the same latitude grid as
// an earlier run whenever the step divides the band spacing, and a hazard from
// that run is still alive for its full TTL. That made [6] fail at random.
const RUN_OFFSET = Math.random() * 20;
const nextBand = () => 10.0 + RUN_OFFSET + (band++) * 0.5;

function connect(role = 'driver', sid = uuid(), lang = 'hi', pv = '1') {
  return new Promise((res, rej) => {
    const ws = new WebSocket(`${WS}?sid=${sid}&role=${role}&lang=${lang}&pv=${pv}`);
    ws.sid = sid; ws.frames = [];
    ws.onmessage = e => ws.frames.push(JSON.parse(e.data));
    ws.onopen = () => { ws.send(JSON.stringify({ type: 'hello' })); res(ws); };
    ws.onerror = () => rej(new Error(`${role} socket failed`));
    ws.onclose = ev => { ws.closeCode = ev.code; };
    setTimeout(() => rej(new Error(`${role} connect timeout`)), 12000);
  });
}
const tx = (ws, o) => ws.send(JSON.stringify(o));
const ping = (ws, lat, lon, heading = 0, speed = 22.2, seq = 1) =>
  tx(ws, { type: 'ping', seq, lat, lon, heading, speed, acc: 8 });
const hazard = (ws, lat, lon, extra = {}) =>
  tx(ws, { type: 'hazard', clientEventId: uuid(), kind: 'brake', lat, lon,
           heading: 0, speed: 18.6, peak: 7.8, durationMs: 620,
           gpsConfirmed: false, ...extra });
const got = (ws, type) => ws.frames.filter(f => f.type === type);
const last = (ws, type) => got(ws, type).at(-1);

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? '  -> ' + detail : ''}`); }
};

// --------------------------------------------------------------------------
async function tAlertAndNoSelfAlert() {
  console.log('\n[1] alert reaches the car behind, not the reporter');
  const lat = nextBand(), lon = 77.5;
  const lead = await connect(), follow = await connect();
  await sleep(2000);
  ping(lead, lat, lon); ping(follow, lat - 500 * M, lon);
  await sleep(2500);
  lead.frames.length = 0; follow.frames.length = 0;
  hazard(lead, lat, lon);
  await sleep(3000);
  const a = last(follow, 'alert');
  check('follower alerted', !!a, JSON.stringify(follow.frames.map(f => f.type)));
  check('distance ~500 m', a && Math.abs(a.distanceM - 500) < 60, a && String(a.distanceM));
  check('bucket within 50 m of 500', a && Math.abs(a.distanceBucket - 500) <= 50, String(a?.distanceBucket));
  check('brake clip chosen', /^hz_brake_/.test(a?.clipKey || ''), a?.clipKey);
  check('reporter not self-alerted', got(lead, 'alert').length === 0);
  lead.close(); follow.close();
}

async function tOppositeCarriageway() {
  console.log('\n[2] opposite carriageway is not alerted');
  const lat = nextBand(), lon = 77.5;
  const lead = await connect(), opp = await connect();
  await sleep(2000);
  ping(lead, lat, lon, 0);
  ping(opp, lat - 400 * M, lon, 180);   // heading south, hazard is north
  await sleep(2500);
  opp.frames.length = 0;
  hazard(lead, lat, lon);
  await sleep(3000);
  check('oncoming vehicle not alerted', got(opp, 'alert').length === 0,
        JSON.stringify(got(opp, 'alert')[0] || {}));
  lead.close(); opp.close();
}

async function tAlertDedup() {
  console.log('\n[3] repeat reports do not re-alert at the same distance');
  const lat = nextBand(), lon = 77.5;
  const lead = await connect(), follow = await connect();
  await sleep(2000);
  ping(lead, lat, lon); ping(follow, lat - 500 * M, lon);
  await sleep(2500);
  follow.frames.length = 0;
  hazard(lead, lat, lon); await sleep(2500);
  const first = got(follow, 'alert').length;
  hazard(lead, lat, lon); await sleep(2500);
  const second = got(follow, 'alert').length;
  check('first report alerts', first === 1, String(first));
  check('second report does not re-alert', second === first, `${first} -> ${second}`);
  lead.close(); follow.close();
}

async function tReporterTooFar() {
  console.log('\n[4] a vehicle cannot report a hazard far from itself');
  const lat = nextBand(), lon = 77.5;
  const lead = await connect();
  await sleep(2000);
  ping(lead, lat, lon);
  await sleep(2000);
  lead.frames.length = 0;
  hazard(lead, lat + 5000 * M, lon);     // 5 km away
  await sleep(2500);
  const ack = last(lead, 'hazardAck');
  check('rejected as reporter_too_far',
        ack && ack.accepted === false && ack.reason === 'reporter_too_far',
        JSON.stringify(ack));
  lead.close();
}

async function tNoPosition() {
  console.log('\n[5] hazard before any ping is rejected');
  const lat = nextBand();
  const ws = await connect();
  await sleep(2000);
  ws.frames.length = 0;
  hazard(ws, lat, 77.5);
  await sleep(2500);
  const e = last(ws, 'error');
  check('NO_POSITION error', e?.code === 'NO_POSITION', JSON.stringify(e));
  ws.close();
}

async function tManualNeedsConfirmation() {
  console.log('\n[6] a lone manual report warns nobody');
  const lat = nextBand(), lon = 77.5;
  const lead = await connect(), follow = await connect();
  await sleep(2000);
  ping(lead, lat, lon); ping(follow, lat - 400 * M, lon);
  await sleep(2500);
  follow.frames.length = 0; lead.frames.length = 0;
  hazard(lead, lat, lon, { kind: 'manual', manualKind: 'object' });
  await sleep(3000);
  const ack = last(lead, 'hazardAck');
  check('held awaiting confirmation',
        ack?.accepted === false && ack?.reason === 'manual_awaiting_confirmation',
        JSON.stringify(ack));
  check('nobody alerted', got(follow, 'alert').length === 0);
  lead.close(); follow.close();
}

async function tRateLimit() {
  console.log('\n[7] hazard rate limit bites');
  const lat = nextBand(), lon = 77.5;
  const ws = await connect();
  await sleep(2000);
  ping(ws, lat, lon);
  await sleep(2000);
  ws.frames.length = 0;
  for (let i = 0; i < 12; i++) hazard(ws, lat, lon);
  await sleep(4000);
  const limited = got(ws, 'error').filter(e => e.code === 'RATE_LIMITED');
  check('RATE_LIMITED returned', limited.length > 0, `${limited.length} of 12`);
  ws.close();
}

async function tBadPayloads() {
  console.log('\n[8] malformed input is rejected, socket survives');
  const ws = await connect();
  await sleep(2000);
  ws.frames.length = 0;
  ws.send('not json at all');                       await sleep(900);
  tx(ws, { type: 'nonsense' });                     await sleep(900);
  tx(ws, { type: 'ping', lat: 'x', lon: null });    await sleep(900);
  tx(ws, { type: 'hazard', kind: 'nope' });         await sleep(1200);
  const codes = got(ws, 'error').map(e => e.code);
  check('BAD_PAYLOAD for bad json', codes.includes('BAD_PAYLOAD'), codes.join(','));
  check('UNKNOWN_TYPE for bad type', codes.includes('UNKNOWN_TYPE'), codes.join(','));
  check('socket still open', ws.readyState === 1);
  ws.close();
}

async function tProtocolVersion() {
  console.log('\n[9] wrong protocol version is refused at connect');
  let refused = false;
  try { const ws = await connect('driver', uuid(), 'hi', '99'); ws.close(); }
  catch { refused = true; }
  check('pv=99 refused', refused);
}

async function tControlFeed() {
  console.log('\n[10] control room feed');
  const lat = nextBand(), lon = 77.5;
  const drv = await connect('driver'), ctl = await connect('control');
  await sleep(2000);
  ping(drv, lat, lon);
  await sleep(2500);
  ctl.frames.length = 0;
  tx(ctl, { type: 'subscribe', bbox: [lat - 0.1, lon - 0.1, lat + 0.1, lon + 0.1] });
  await sleep(3000);
  const f = last(ctl, 'fleet');
  check('fleet frame received', !!f, JSON.stringify(ctl.frames.map(x => x.type)));
  check('vehicle visible to control', f && f.counts.vehicles >= 1, JSON.stringify(f?.counts));
  check('no sid leaked', f ? !JSON.stringify(f.vehicles).includes('sid') : false);
  check('positions rounded to ~11 m',
        f ? f.vehicles.every(v => String(v.lat).split('.')[1]?.length <= 4) : false);

  ctl.frames.length = 0;
  tx(ctl, { type: 'subscribe', bbox: [0, 0, 80, 80] });
  await sleep(2500);
  check('oversized bbox refused', last(ctl, 'error')?.code === 'BBOX_TOO_LARGE',
        JSON.stringify(last(ctl, 'error')));

  ctl.frames.length = 0;
  ping(ctl, lat, lon);
  await sleep(2000);
  check('control cannot ping', last(ctl, 'error')?.code === 'WRONG_ROLE');
  drv.close(); ctl.close();
}

async function tSimulator() {
  console.log('\n[11] simulator fan-out and adoption');
  const lat = nextBand(), lon = 77.5;
  const sim = await connect('sim');
  await sleep(2000);
  const fleet = (adoption) => Array.from({ length: 30 }, (_, i) => ({
    vid: `c${i}`, lat: lat - i * 40 * M, lon, heading: 0, speed: 22.2,
    hasApp: i === 0 || (i / 30) < adoption
  }));
  sim.frames.length = 0;
  tx(sim, { type: 'simTick', runId: 'full', t: 0, vehicles: fleet(1.0),
            hazards: [{ vid: 'c0', kind: 'brake', gpsConfirmed: true }] });
  await sleep(2500);
  const full = last(sim, 'simAlerts');
  sim.frames.length = 0;
  tx(sim, { type: 'simTick', runId: 'partial', t: 0, vehicles: fleet(0.3),
            hazards: [{ vid: 'c0', kind: 'brake', gpsConfirmed: true }] });
  await sleep(2500);
  const partial = last(sim, 'simAlerts');
  check('100% adoption alerts many', full && full.alerts.length > 20, String(full?.alerts.length));
  check('30% adoption alerts fewer', partial && partial.alerts.length < full.alerts.length,
        `${partial?.alerts.length} vs ${full?.alerts.length}`);
  check('no self-alert in sim', full && !full.alerts.some(a => a.vid === 'c0'));
  check('server latency under 50 ms', full && full.serverLatencyMs < 50, String(full?.serverLatencyMs));
  sim.close();
}

async function tLatency() {
  console.log('\n[12] end-to-end alert latency');
  const lat = nextBand(), lon = 77.5;
  const lead = await connect(), follow = await connect();
  await sleep(2000);
  ping(lead, lat, lon); ping(follow, lat - 400 * M, lon);
  await sleep(2500);
  follow.frames.length = 0;
  const t0 = Date.now();
  let t1 = 0;
  follow.onmessage = e => {
    const m = JSON.parse(e.data);
    follow.frames.push(m);
    if (m.type === 'alert' && !t1) t1 = Date.now();
  };
  hazard(lead, lat, lon);
  await sleep(3000);
  check('alert arrived', t1 > 0);
  if (t1) console.log(`        report -> alert on the other phone: ${t1 - t0} ms`);
  lead.close(); follow.close();
}

async function tLanguage() {
  console.log('\n[13] per-listener language');
  const lat = nextBand(), lon = 77.5;
  const lead = await connect('driver', uuid(), 'hi');
  const hindi = await connect('driver', uuid(), 'hi');
  const eng   = await connect('driver', uuid(), 'en');
  const bogus = await connect('driver', uuid(), 'xx');
  await sleep(2200);
  check('hello reports chosen language', last(hindi, 'connected')?.lang === 'hi',
        JSON.stringify(last(hindi, 'connected')?.lang));
  check('unknown language falls back to en', last(bogus, 'connected')?.lang === 'en',
        JSON.stringify(last(bogus, 'connected')?.lang));
  check('language list offered', (last(hindi, 'connected')?.languages || []).length >= 2);

  ping(lead, lat, lon);
  ping(hindi, lat - 400 * M, lon);
  ping(eng,   lat - 410 * M, lon);
  ping(bogus, lat - 420 * M, lon);
  await sleep(2500);
  [hindi, eng, bogus].forEach(w => { w.frames.length = 0; });
  hazard(lead, lat, lon);
  await sleep(3000);

  const ah = last(hindi, 'alert'), ae = last(eng, 'alert'), ab = last(bogus, 'alert');
  check('hindi listener gets hi clip', ah?.lang === 'hi' && ah?.clipUrl?.includes('/hi/'),
        JSON.stringify([ah?.lang, ah?.clipUrl]));
  check('english listener gets en clip', ae?.lang === 'en' && ae?.clipUrl?.includes('/en/'),
        JSON.stringify([ae?.lang, ae?.clipUrl]));
  check('fallback listener gets en clip', ab?.lang === 'en', JSON.stringify(ab?.lang));
  check('same hazard, different audio per listener',
        ah && ae && ah.hazardId === ae.hazardId && ah.clipUrl !== ae.clipUrl);

  // switch language mid-drive
  hindi.frames.length = 0;
  tx(hindi, { type: 'setLang', lang: 'en' });
  await sleep(2000);
  check('setLang switches language', last(hindi, 'langChanged')?.lang === 'en',
        JSON.stringify(last(hindi, 'langChanged')));
  [lead, hindi, eng, bogus].forEach(w => w.close());
}

async function tReconnectSameSid() {
  console.log('\n[14] reconnecting with the same sid');
  // Every other test uses a fresh sid, which is exactly how a broken stale-
  // connection path stayed hidden: it only runs on the SECOND connection for
  // a session, which is what a real client does on every reconnect.
  const sid = uuid();
  const lat = nextBand(), lon = 77.5;

  const first = await connect('driver', sid);
  await sleep(2000);
  check('first connection handshakes', !!last(first, 'connected'));
  ping(first, lat, lon);
  await sleep(1800);

  const second = await connect('driver', sid);
  await sleep(2500);
  check('reconnect with the same sid handshakes', !!last(second, 'connected'),
        JSON.stringify(second.frames.map(f => f.type)));

  // The new socket must work, not just open.
  second.frames.length = 0;
  ping(second, lat, lon);
  await sleep(2000);
  check('reconnected socket accepts a ping',
        !second.frames.some(f => f.type === 'error' && f.code === 'INTERNAL'),
        JSON.stringify(second.frames.filter(f => f.type === 'error')));

  const third = await connect('driver', sid);
  await sleep(2200);
  check('a third connection on the same sid still works', !!last(third, 'connected'));
  [first, second, third].forEach(w => { try { w.close(); } catch {} });
}

async function tSimLangSwitchTakesEffect() {
  console.log('\n[16] setLang changes the audio, not just the caption');
  const lat = nextBand(), lon = 77.5;
  const sim = await connect('sim');
  await sleep(2000);
  const fleet = Array.from({ length: 4 }, (_, i) => ({
    vid: `l${i}`, lat: lat - i * 80 * M, lon, heading: 0, speed: 23.6, hasApp: true
  }));
  const tick = (runId) => tx(sim, { type: 'simTick', runId, t: 0, vehicles: fleet,
    hazards: [{ vid: 'l0', kind: 'brake', gpsConfirmed: true }] });

  sim.frames.length = 0;
  tick('lang-hi');
  await sleep(2500);
  const hi = last(sim, 'simAlerts');
  check('defaults to hindi clips',
        hi && hi.alerts.every(a => a.clipUrl?.startsWith('/voice/hi/')),
        JSON.stringify(hi?.alerts?.[0]?.clipUrl));

  // No pause: the container caches connection metadata, and this used to keep
  // resolving the old language until that cache expired.
  sim.frames.length = 0;
  tx(sim, { type: 'setLang', lang: 'en' });
  await sleep(600);
  tick('lang-en');
  await sleep(2500);
  const en = last(sim, 'simAlerts');
  check('switches to english immediately',
        en && en.alerts.length > 0 && en.alerts.every(a => a.clipUrl?.startsWith('/voice/en/')),
        JSON.stringify(en?.alerts?.[0]?.clipUrl));
  check('wording switches with the clip',
        en && en.alerts.every(a => !a.text || /[A-Za-z]/.test(a.text)),
        JSON.stringify(en?.alerts?.[0]?.text));
  sim.close();
}

async function tSimOnControlMap() {
  console.log('\n[15] simulated fleet on the control map');
  const lat = nextBand(), lon = 77.5;
  const sim = await connect('sim'), ctl = await connect('control');
  await sleep(2000);
  const bbox = [lat - 0.1, lon - 0.1, lat + 0.1, lon + 0.1];
  const fleet = Array.from({ length: 6 }, (_, i) => ({
    vid: `s${i}`, lat: lat - i * 60 * M, lon, heading: 0, speed: 22.2, hasApp: true
  }));
  tx(sim, { type: 'simTick', runId: 'onmap', t: 0, vehicles: fleet, hazards: [] });
  await sleep(2500);

  ctl.frames.length = 0;
  tx(ctl, { type: 'subscribe', bbox, includeSim: true });
  await sleep(3000);
  const withSim = last(ctl, 'fleet');
  check('sim fleet visible when includeSim', withSim && withSim.counts.simulated >= 5,
        JSON.stringify(withSim?.counts));
  check('sim vehicles tagged', withSim && withSim.vehicles.some(v => v.sim === true));

  ctl.frames.length = 0;
  tx(ctl, { type: 'subscribe', bbox, includeSim: false });
  await sleep(3000);
  const without = last(ctl, 'fleet');
  check('sim fleet hidden by default', without && !without.vehicles.some(v => v.sim === true),
        JSON.stringify(without?.counts));

  // A map re-subscribes on every pan and zoom. Several a second must survive.
  ctl.frames.length = 0;
  for (let i = 0; i < 5; i++) {
    tx(ctl, { type: 'subscribe', bbox: [bbox[0] - i * 0.001, bbox[1], bbox[2], bbox[3]],
              includeSim: true });
    await sleep(120);
  }
  await sleep(3000);
  check('panning the map is not rate limited',
        got(ctl, 'fleet').length >= 5 && !got(ctl, 'error').some(e => e.code === 'RATE_LIMITED'),
        `fleet=${got(ctl, 'fleet').length} errors=${got(ctl, 'error').map(e => e.code).join(',')}`);
  sim.close(); ctl.close();
}

async function tTwoTabsSameSid() {
  console.log('\n[17] two control tabs share a sid');
  const sid = uuid();
  const a = await connect('control', sid);
  await sleep(2000);
  const b = await connect('control', sid);
  await sleep(2000);

  a.frames.length = 0;
  const lat = nextBand(), lon = 77.5;
  tx(a, { type: 'subscribe', bbox: [lat - 0.1, lon - 0.1, lat + 0.1, lon + 0.1] });
  await sleep(3000);
  check('first tab still works after the second connects',
        !!last(a, 'fleet') && !got(a, 'error').some(e => e.code === 'INTERNAL'),
        JSON.stringify(a.frames.map(f => f.type + (f.code ? ':' + f.code : ''))));

  b.frames.length = 0;
  tx(b, { type: 'subscribe', bbox: [lat - 0.1, lon - 0.1, lat + 0.1, lon + 0.1] });
  await sleep(3000);
  check('second tab works too', !!last(b, 'fleet'),
        JSON.stringify(b.frames.map(f => f.type)));

  // A driver is the case the rule exists for: one vehicle, one socket.
  const dsid = uuid();
  const d1 = await connect('driver', dsid);
  await sleep(2000);
  const d2 = await connect('driver', dsid);
  await sleep(2500);
  d1.frames.length = 0;
  ping(d1, nextBand(), 77.5);
  await sleep(2500);
  check('a second driver socket still evicts the first',
        got(d1, 'error').some(e => e.code === 'INTERNAL'),
        JSON.stringify(d1.frames.map(f => f.type + (f.code ? ':' + f.code : ''))));
  check('the newest driver socket is the live one', d2.closeCode === undefined);

  [a, b, d1, d2].forEach(w => { try { w.close(); } catch {} });
}

// --------------------------------------------------------------------------
const main = async () => {
  console.log(`Dhundh Kavach backend tests\n${WS}`);
  for (const t of [tAlertAndNoSelfAlert, tOppositeCarriageway, tAlertDedup,
                   tReporterTooFar, tNoPosition, tManualNeedsConfirmation,
                   tRateLimit, tBadPayloads, tProtocolVersion, tControlFeed,
                   tSimulator, tLatency, tLanguage, tReconnectSameSid,
                   tSimOnControlMap, tSimLangSwitchTakesEffect,
                   tTwoTabsSameSid]) {
    try { await t(); } catch (e) { fail++; console.log(`  ERROR ${t.name}: ${e.message}`); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
};
main();
