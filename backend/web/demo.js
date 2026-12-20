import { createVision, densify } from './vision.js?v=2';
// Live demo: real road, real map, real backend.
// Vehicles drive the actual Yamuna Expressway alignment from OpenStreetMap.
// The lead reports a hazard to AWS; the alert that comes back drives the
// following vehicle's phone screen and plays the real voice clip.

const WS = 'wss://ub0me3z3ib.execute-api.ap-southeast-2.amazonaws.com/v1';
const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// `at` is where along the road the hazard sits, as a fraction of its length.
// The sharp bend in this stretch is at 0.896, measured from the OSM geometry.
const SCENARIOS = {
  straight: { gapM: 500, cls: 'car', vis: 250, kind: 'brake', at: 0.45, zoom: 13.6, pitch: 50,
    cap: 'A vehicle brakes hard. Everything behind it on the same carriageway is warned.' },
  curve:    { gapM: 450, cls: 'car', vis: 220, kind: 'brake', at: 0.896, zoom: 14.7, pitch: 64,
    cap: 'The hazard sits round the bend. The red sight line leaves the road, so the driver cannot see it. The backend can.' },
  truck:    { gapM: 300, cls: 'truck', vis: 250, kind: 'brake', at: 0.45, zoom: 14.3, pitch: 50,
    cap: 'A loaded truck needs three times a car\u2019s stopping room. Watch the orange stopping bar reach past the hazard.' },
  fog:      { gapM: 500, cls: 'car', vis: 60, kind: 'brake', at: 0.45, zoom: 14.1, pitch: 50,
    cap: 'In 60 m of fog the driver sees almost nothing. The hazard is far outside the blue circle; the warning still arrives.' },
  crash:    { gapM: 400, cls: 'car', vis: 250, kind: 'crash', at: 0.45, zoom: 14.3, pitch: 50,
    cap: 'A brake becomes a crash. The same hazard is upgraded live and the warning changes.' }
};

// A circle of radiusM on the ground, as a polygon: circle-radius is in screen
// pixels, and what matters here is metres.
function circlePoly(lat, lon, radiusM, steps = 64) {
  const ring = [];
  const dLat = radiusM / 111320, dLon = radiusM / (111320 * Math.cos(rad(lat)));
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * 2 * Math.PI;
    ring.push([lon + dLon * Math.cos(a), lat + dLat * Math.sin(a)]);
  }
  return { type:'Feature', geometry:{ type:'Polygon', coordinates:[ring] } };
}

// Stopping distance for a vehicle, metres. Matches the backend's model closely
// enough to draw; the real number comes back on the alert.
const stoppingM = (cls, speedMs) => {
  const a = cls === 'truck' ? 3.3 : 5.4;
  return speedMs * 1.5 + (speedMs * speedMs) / (2 * a);
};

let road = null, map = null, lead = null, follow = null, running = false;
let vision = null, traffic = [], hazardAt = null;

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

let logPaused = false;
function frameLog(dir, who, obj) {
  if (logPaused) return;
  const el = document.getElementById('frames');
  if (!el) return;
  const t = new Date().toLocaleTimeString('en-GB', { hour12: false });
  const cls = dir === 'tx' ? 'tx' : (obj && obj.type === 'error') ? 'er' : 'rx';
  const arrow = dir === 'tx' ? '\u2192' : '\u2190';
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  el.insertAdjacentHTML('beforeend',
    `<span class="t">${t}</span> <span class="${cls}">${arrow} <span class="nb">${who}</span> ${body}</span>\n`);
  // Keep it bounded: a long run would otherwise grow without limit.
  while (el.childNodes.length > 600) el.removeChild(el.firstChild);
  el.scrollTop = el.scrollHeight;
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
const tx = (ws, o) => {
  if (ws.readyState !== 1) return;
  ws.send(JSON.stringify(o));
  frameLog('tx', ws.label, o);
};

// ---------- map ----------
async function boot() {
  road = await (await fetch('./road.json')).json();
  const pts = road.points;
  const mid = pts[Math.floor(pts.length / 2)];

  map = new maplibregl.Map({
    container: 'map',
    // Amazon Location Service, proxied by our own API so no credential
    // reaches the browser.
    style: 'https://u13a972thb.execute-api.ap-southeast-2.amazonaws.com/map/style',
    center: [mid[1], mid[0]], zoom: 13.4, pitch: 52, bearing: -18, attributionControl: false
  });
  map.addControl(new maplibregl.AttributionControl({
    customAttribution: '© OpenStreetMap contributors · Amazon Location Service'
  }), 'bottom-right');

  await new Promise(r => map.on('load', r));

  map.addSource('road', { type:'geojson', data:{ type:'Feature', geometry:{
    type:'LineString', coordinates: pts.map(p => [p[1], p[0]]) } } });
  map.addLayer({ id:'road-glow', type:'line', source:'road',
    paint:{ 'line-color':'#4da3ff', 'line-width':14, 'line-opacity':0.16, 'line-blur':6 } });
  map.addLayer({ id:'road-line', type:'line', source:'road',
    paint:{ 'line-color':'#4da3ff', 'line-width':3, 'line-opacity':0.75 } });

  // What the driver can actually see.
  map.addSource('vis', { type:'geojson', data:{ type:'FeatureCollection', features:[] } });
  map.addLayer({ id:'vis-fill', type:'fill', source:'vis',
    paint:{ 'fill-color':'#9fd4ff', 'fill-opacity':0.13 } });
  map.addLayer({ id:'vis-edge', type:'line', source:'vis',
    paint:{ 'line-color':'#9fd4ff', 'line-width':1.6, 'line-opacity':0.5, 'line-dasharray':[2,2] } });

  // How much road this vehicle needs to stop.
  map.addSource('stop', { type:'geojson', data:{ type:'FeatureCollection', features:[] } });
  map.addLayer({ id:'stop-line', type:'line', source:'stop',
    paint:{ 'line-color':'#ffa02e', 'line-width':7, 'line-opacity':0.75 } });

  // Straight line from the driver to the hazard: on a bend it leaves the road.
  map.addSource('los', { type:'geojson', data:{ type:'FeatureCollection', features:[] } });
  map.addLayer({ id:'los-line', type:'line', source:'los',
    paint:{ 'line-color':'#ff5f52', 'line-width':2, 'line-dasharray':[1.5,1.5], 'line-opacity':0.85 } });

  map.addSource('haz', { type:'geojson', data:{ type:'FeatureCollection', features:[] } });
  map.addLayer({ id:'haz-ring', type:'circle', source:'haz',
    paint:{ 'circle-radius':26, 'circle-color':'#f0483e', 'circle-opacity':0.2 } });
  map.addLayer({ id:'haz-dot', type:'circle', source:'haz',
    paint:{ 'circle-radius':11, 'circle-color':'#f0483e',
            'circle-stroke-width':3, 'circle-stroke-color':'#2a0705' } });

  map.addSource('veh', { type:'geojson', data:{ type:'FeatureCollection', features:[] } });
  map.addLayer({ id:'veh-halo', type:'circle', source:'veh',
    paint:{ 'circle-radius':['get','halo'], 'circle-color':['get','colour'], 'circle-opacity':0.18 } });
  map.addLayer({ id:'veh-dot', type:'circle', source:'veh',
    paint:{ 'circle-radius':['get','size'], 'circle-color':['get','colour'],
            'circle-stroke-width':2.5, 'circle-stroke-color':'#05080d' } });
  map.addLayer({ id:'veh-label', type:'symbol', source:'veh',
    layout:{ 'text-field':['get','label'], 'text-size':11, 'text-offset':[0,1.7],
             'text-font':['Noto Sans Regular'] },
    paint:{ 'text-color':'#e9eff7', 'text-halo-color':'#05080d', 'text-halo-width':1.6 } });

  vision = createVision($('vcanvas'));
  $('status').textContent = `${road.name} · ${(road.lengthM/1000).toFixed(1)} km of real road`;
  setVehicles([]);
  $('run').disabled = false;
}

function setVehicles(list) {
  map.getSource('veh').setData({ type:'FeatureCollection', features: list.map(v => ({
    type:'Feature', geometry:{ type:'Point', coordinates:[v.lon, v.lat] },
    properties:{ colour: v.colour, label: v.label,
                 size: v.big ? 13 : 8, halo: v.big ? 24 : 16 }
  })) });
}
const setSrc = (id, features) =>
  map.getSource(id).setData({ type:'FeatureCollection', features });

function screen(el, state, inner) { el.className = 'screen ' + state; el.innerHTML = inner; }
const clearScreen = el => screen(el, 'clear', '<div class="ok">Road clear</div><div class="sub">no hazard ahead</div>');

// ---------- run ----------
async function run() {
  if (running) return;
  running = true; $('run').disabled = true;
  $('feed').textContent = ''; $('mA').textContent = '0'; $('mL').textContent = '–';
  traffic = []; hazardAt = null;
  document.getElementById('frames').textContent = '';

  const s = SCENARIOS[$('scenario').value];
  // Shift the whole run sideways by a few hundred metres each time. Hazards
  // live for ten minutes, so without this a second run merges into the first
  // and inherits its kind - a brake scenario announcing a crash.
  // Nine cells reach about three kilometres, so runs must be further apart
  // than that or a new run inherits the previous one's hazards and traffic.
  const jitter = (Math.random() - 0.5) * 0.12;
  const pts = road.points.map(([la, lo]) => [la + jitter, lo + jitter]);
  const cum = measure(pts), total = cum.at(-1);
  // OSM spacing is far too coarse to draw a road from inside the car.
  const densePts = densify(pts, 8);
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

  let alerts = 0, alerted = false, hazLat = null, hazLon = null, lastNeedM = null;
  lead.onmessage = e => frameLog('rx', 'lead', JSON.parse(e.data));

  follow.onmessage = e => {
    const m = JSON.parse(e.data);
    frameLog('rx', 'follow', m);
    if (m.type === 'traffic') { traffic = m.vehicles || []; return; }
    if (m.type !== 'alert') return;
    hazardAt = { lat: m.lat, lon: m.lon };
    alerts++; alerted = true;
    $('mA').textContent = String(alerts);
    // The backend tells us the real stopping distance: distance / margin.
    if (m.marginRatio > 0) lastNeedM = Math.round(m.distanceM / m.marginRatio);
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
  // Redraw the road where this run actually is.
  map.getSource('road').setData({ type:'Feature', geometry:{
    type:'LineString', coordinates: pts.map(p => [p[1], p[0]]) } });
  cap(s.cap);

  // Drive, pinging as a phone would.
  for (let step = 0; step < 26; step++) {
    const L = at(pts, cum, leadM), F = at(pts, cum, followM);
    tx(lead,   { type:'ping', seq:step+1, lat:L.lat, lon:L.lon, heading:L.heading, speed, acc:6, vehicleClass:'car' });
    tx(follow, { type:'ping', seq:step+1, lat:F.lat, lon:F.lon, heading:F.heading, speed, acc:6, vehicleClass:s.cls });

    setVehicles([
      { lat:L.lat, lon:L.lon, colour: step >= 6 ? '#f0483e' : '#3fb950', label:'lead' },
      { lat:F.lat, lon:F.lon, colour: alerted ? '#4da3ff' : '#3fb950',
        label: s.cls === 'truck' ? 'truck' : 'you', big: s.cls === 'truck' }
    ]);

    // What the driver can see. Tiny in fog, wide on a clear day: this is the
    // circle the hazard sits outside of.
    setSrc('vis', [circlePoly(F.lat, F.lon, s.vis)]);

    // How much road this vehicle needs to stop, laid along the carriageway.
    // A truck's bar is visibly longer than a car's at the same speed.
    const needM = lastNeedM ?? stoppingM(s.cls, speed);
    const stopPts = [];
    for (let m = 0; m <= needM; m += 20) {
      const q = at(pts, cum, followM + m);
      stopPts.push([q.lon, q.lat]);
    }
    if (stopPts.length > 1) setSrc('stop', [{ type:'Feature',
      geometry:{ type:'LineString', coordinates: stopPts } }]);

    // Straight line from the driver to the hazard. On a bend it leaves the
    // road, which is exactly why the driver cannot see what is there.
    if (step >= 6) {
      setSrc('haz', [{ type:'Feature', geometry:{ type:'Point', coordinates:[hazLon, hazLat] } }]);
      setSrc('los', [{ type:'Feature', geometry:{ type:'LineString',
        coordinates:[[F.lon, F.lat], [hazLon, hazLat]] } }]);
    } else {
      setSrc('haz', []); setSrc('los', []);
    }
    vision.draw(densePts, { lat:F.lat, lon:F.lon, heading:F.heading },
      traffic.length ? traffic : [{ lat:L.lat, lon:L.lon, cls:'car' }],
      step >= 6 ? { lat: hazardAt?.lat ?? L.lat, lon: hazardAt?.lon ?? L.lon } : null,
      s.vis);

    if (step === 0) map.easeTo({ center:[F.lon, F.lat], zoom:s.zoom, pitch:s.pitch, duration:1200 });
    if (step % 4 === 0) map.easeTo({ center:[F.lon, F.lat], duration:1400 });

    if (step === 6) {
      screen($('pA'), 'critical', '<div class="what">Hard braking detected</div><div class="sub">reporting to the network</div>');
      hazLat = L.lat; hazLon = L.lon;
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
  traffic = []; hazardAt = null;
  setVehicles([]);
  ['vis','stop','los','haz'].forEach(k => setSrc(k, []));
};

$('run').disabled = true;
boot().catch(e => { $('status').textContent = 'map failed: ' + e.message; });

document.getElementById('pause').onclick = (e) => {
  logPaused = !logPaused;
  e.target.textContent = logPaused ? 'Resume' : 'Pause';
};
document.getElementById('wipe').onclick = () =>
  document.getElementById('frames').textContent = '';
