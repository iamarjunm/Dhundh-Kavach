// Live demo: real road, real map, real backend.
// Vehicles drive the actual Yamuna Expressway alignment from OpenStreetMap.
// The lead reports a hazard to AWS; the alert that comes back drives the
// following vehicle's phone screen and plays the real voice clip.

const WS = 'wss://ub0me3z3ib.execute-api.ap-southeast-2.amazonaws.com/v1';
const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const SCENARIOS = {
  straight: { gapM: 500, cls: 'car', vis: null, kind: 'brake', bend: false,
    cap: 'A vehicle brakes hard. Everything behind it on the same carriageway is warned.' },
  curve:    { gapM: 450, cls: 'car', vis: null, kind: 'brake', bend: true,
    cap: 'The hazard is around the bend, where the driver cannot see it. The backend still knows it is ahead.' },
  truck:    { gapM: 300, cls: 'truck', vis: null, kind: 'brake', bend: false,
    cap: 'A loaded truck needs three times a car’s stopping room, so the same 300 m is far more urgent.' },
  fog:      { gapM: 500, cls: 'car', vis: 60, kind: 'brake', bend: false,
    cap: 'In 60 m of fog the driver sees nothing. The warning arrives anyway.' },
  crash:    { gapM: 400, cls: 'car', vis: null, kind: 'crash', bend: false,
    cap: 'A brake becomes a crash. The same hazard is upgraded and the warning changes.' }
};

let road = null, map = null, lead = null, follow = null, running = false;

const R = 6371000, rad = d => d * Math.PI / 180;
const distM = (a, b) => {
  const x = rad(b[1] - a[1]) * Math.cos(rad((a[0] + b[0]) / 2)), y = rad(b[0] - a[0]);
  return R * Math.hypot(x, y);
};
const bearing = (a, b) => {
  const y = Math.sin(rad(b[1] - a[1])) * Math.cos(rad(b[0]));
  const x = Math.cos(rad(a[0])) * Math.sin(rad(b[0])) -
            Math.sin(rad(a[0])) * Math.cos(rad(b[0])) * Math.cos(rad(b[1] - a[1]));
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
};

/** Cumulative distance along the road, so we can place a vehicle N metres in. */
function measure(pts) {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + distM(pts[i - 1], pts[i]));
  return cum;
}
function at(pts, cum, m) {
  const total = cum.at(-1);
  m = Math.max(0, Math.min(total, m));
  let i = cum.findIndex(c => c >= m); if (i < 1) i = 1;
  const seg = cum[i] - cum[i - 1], f = seg > 0 ? (m - cum[i - 1]) / seg : 0;
  const lat = pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * f;
  const lon = pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * f;
  return { lat, lon, heading: bearing(pts[i - 1], pts[i]) };
}

const feed = (html) => {
  const el = $('feed');
  if (el.textContent === 'waiting…') el.textContent = '';
  el.insertAdjacentHTML('beforeend', html + '<br>');
  el.scrollTop = el.scrollHeight;
};
const cap = (text) => { $('cap').textContent = text; $('cap').classList.add('on'); };
const capOff = () => $('cap').classList.remove('on');

function connect(label, lang, cls) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(`${WS}?sid=${crypto.randomUUID()}&role=driver&lang=${lang}&pv=1`);
    ws.label = label; ws.cls = cls;
    ws.onopen = () => { ws.send(JSON.stringify({ type: 'hello' })); res(ws); };
    ws.onerror = () => rej(new Error(label));
    setTimeout(() => rej(new Error('timeout ' + label)), 12000);
  });
}
const tx = (ws, o) => ws.readyState === 1 && ws.send(JSON.stringify(o));

// ---------- map ----------
async function boot() {
  road = await (await fetch('./road.json')).json();
  const pts = road.points;
  const mid = pts[Math.floor(pts.length / 2)];

  map = new maplibregl.Map({
    container: 'map',
    style: 'https://tiles.openfreemap.org/styles/positron',
    center: [mid[1], mid[0]], zoom: 13.4, pitch: 52, bearing: -18, attributionControl: false
  });
  map.addControl(new maplibregl.AttributionControl({
    customAttribution: '© OpenStreetMap contributors · tiles OpenFreeMap'
  }), 'bottom-right');

  await new Promise(r => map.on('load', r));

  map.addSource('road', { type:'geojson', data:{ type:'Feature', geometry:{
    type:'LineString', coordinates: pts.map(p => [p[1], p[0]]) } } });
  map.addLayer({ id:'road-glow', type:'line', source:'road',
    paint:{ 'line-color':'#4da3ff', 'line-width':14, 'line-opacity':0.16, 'line-blur':6 } });
  map.addLayer({ id:'road-line', type:'line', source:'road',
    paint:{ 'line-color':'#4da3ff', 'line-width':3, 'line-opacity':0.75 } });

  map.addSource('veh', { type:'geojson', data:{ type:'FeatureCollection', features:[] } });
  map.addLayer({ id:'veh-halo', type:'circle', source:'veh',
    paint:{ 'circle-radius':16, 'circle-color':['get','colour'], 'circle-opacity':0.18 } });
  map.addLayer({ id:'veh-dot', type:'circle', source:'veh',
    paint:{ 'circle-radius':8, 'circle-color':['get','colour'],
            'circle-stroke-width':2, 'circle-stroke-color':'#05080d' } });
  map.addLayer({ id:'veh-label', type:'symbol', source:'veh',
    layout:{ 'text-field':['get','label'], 'text-size':11, 'text-offset':[0,1.7],
             'text-font':['Noto Sans Regular'] },
    paint:{ 'text-color':'#e9eff7', 'text-halo-color':'#05080d', 'text-halo-width':1.6 } });

  $('status').textContent = `${road.name} · ${(road.lengthM/1000).toFixed(1)} km of real road`;
  setVehicles([]);
  $('run').disabled = false;
}

function setVehicles(list) {
  map.getSource('veh').setData({ type:'FeatureCollection', features: list.map(v => ({
    type:'Feature', geometry:{ type:'Point', coordinates:[v.lon, v.lat] },
    properties:{ colour: v.colour, label: v.label }
  })) });
}

function screen(el, state, inner) { el.className = 'screen ' + state; el.innerHTML = inner; }
const clearScreen = el => screen(el, 'clear', '<div class="ok">Road clear</div><div class="sub">no hazard ahead</div>');

// ---------- run ----------
async function run() {
  if (running) return;
  running = true; $('run').disabled = true;
  $('feed').textContent = ''; $('mA').textContent = '0'; $('mL').textContent = '–';

  const s = SCENARIOS[$('scenario').value];
  const pts = road.points, cum = measure(pts), total = cum.at(-1);
  $('whoB').textContent = s.cls === 'truck' ? 'Following truck' : 'Following vehicle';
  $('veil').style.opacity = s.vis ? '0.55' : '0';
  $('mV').textContent = s.vis ? s.vis + ' m' : 'clear';

  // Place the hazard on the bendiest part for the curve scenario.
  let leadM = s.bend ? total * 0.62 : total * 0.55;
  let followM = leadM - s.gapM;

  lead = await connect('lead', 'hi', 'car');
  follow = await connect('follow', 'hi', s.cls);
  $('status').textContent = 'connected to ap-southeast-2';
  clearScreen($('pA')); clearScreen($('pB'));

  let alerts = 0, alerted = false;
  follow.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.type !== 'alert') return;
    alerts++; alerted = true;
    $('mA').textContent = String(alerts);
    feed(`<b>${m.urgency}</b> ${m.distanceM} m · ${m.kind} · ${m.roadClass.toLowerCase()}` +
         (m.cornerLimited ? ' · corner limited' : '') + `<br>&nbsp;&nbsp;${m.clipUrl}`);
    const say = { advisory:'Slow down', warning:'Slow down', critical:'Slow down now' }[m.urgency];
    screen($('pB'), m.urgency,
      `<div class="big">${m.distanceM}<span class="unit"> m</span></div>
       <div class="what">${m.kind === 'crash' ? 'Accident ahead' : 'Hazard ahead'}</div>
       <div class="say">${say}</div>
       <div class="sub">safe ${m.safeSpeedKmh} km/h · ${m.safeSpeedBasis}</div>`);
    new Audio('..' + m.clipUrl).play().catch(()=>{});
  };

  const speed = 22.2;
  cap(s.cap);

  // Drive, pinging as a phone would.
  for (let step = 0; step < 26; step++) {
    const L = at(pts, cum, leadM), F = at(pts, cum, followM);
    tx(lead,   { type:'ping', seq:step+1, lat:L.lat, lon:L.lon, heading:L.heading, speed, acc:6, vehicleClass:'car' });
    tx(follow, { type:'ping', seq:step+1, lat:F.lat, lon:F.lon, heading:F.heading, speed, acc:6, vehicleClass:s.cls });

    setVehicles([
      { lat:L.lat, lon:L.lon, colour: step >= 6 ? '#f0483e' : '#3fb950', label:'lead' },
      { lat:F.lat, lon:F.lon, colour: alerted ? '#4da3ff' : '#3fb950', label: s.cls === 'truck' ? 'truck' : 'you' }
    ]);
    if (step === 0) map.easeTo({ center:[F.lon, F.lat], zoom:14.2, duration:1200 });
    if (step % 4 === 0) map.easeTo({ center:[F.lon, F.lat], duration:1400 });

    if (step === 6) {
      screen($('pA'), 'critical', '<div class="what">Hard braking detected</div><div class="sub">reporting to the network</div>');
      feed('lead vehicle reports a <b>' + s.kind + '</b>');
      tx(lead, { type:'hazard', clientEventId: crypto.randomUUID(), kind: s.kind,
        lat:L.lat, lon:L.lon, heading:L.heading, speed: speed*0.8,
        peak: s.kind === 'crash' ? 42 : 7.8, durationMs: s.kind === 'crash' ? 300 : 640, gpsConfirmed:true });
    }
    if (step === 11 && s.kind === 'crash') {
      feed('lead vehicle now reports a <b>crash</b>');
      tx(lead, { type:'hazard', clientEventId: crypto.randomUUID(), kind:'crash',
        lat:L.lat, lon:L.lon, heading:L.heading, speed:0, peak:42, durationMs:300, gpsConfirmed:true });
    }

    if (step >= 6) leadM += speed * 0.35; else leadM += speed * 1.0;
    followM += speed * 1.0;
    await sleep(900);
  }

  capOff();
  [lead, follow].forEach(w => { try { w.close(); } catch {} });
  running = false; $('run').disabled = false;
  if (!alerts) feed('<span style="color:#f0483e">no alert — check the backend is reachable</span>');
}

$('run').onclick = run;
$('reset').onclick = () => {
  [lead, follow].forEach(w => { try { w && w.close(); } catch {} });
  running = false; $('run').disabled = false;
  clearScreen($('pA')); clearScreen($('pB'));
  $('veil').style.opacity = '0'; $('feed').textContent = 'waiting…'; capOff();
  setVehicles([]);
};

$('run').disabled = true;
boot().catch(e => { $('status').textContent = 'map failed: ' + e.message; });
