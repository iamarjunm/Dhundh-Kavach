// Position + baseline store, backed by Redis.
// Positions are ephemeral and high-write, which is what Redis is for.
// Hazards and connections live in DynamoDB (see ddb.mjs) because they must survive.

import Redis from 'ioredis';
import { CONFIG } from './config.mjs';
import * as veh from './vehicle.mjs';

let client = null;

export function redis() {
  if (client) return client;
  const host = process.env.REDIS_HOST;
  if (!host) throw new Error('REDIS_HOST not set');
  client = new Redis({
    host,
    port: Number(process.env.REDIS_PORT || 6379),
    lazyConnect: false,
    enableOfflineQueue: true,
    maxRetriesPerRequest: CONFIG.redisMaxRetriesPerRequest,
    connectTimeout: CONFIG.redisConnectTimeoutMs,
    // Lambda reuses the container; keep the socket alive between invocations.
    keepAlive: CONFIG.redisKeepAliveMs
  });
  client.on('error', e => console.error('redis error', e.message));
  return client;
}

const GEO_KEY = 'veh:geo';                      // GEO set of all live vehicles
const META = id => `veh:meta:${id}`;            // heading/speed/sid per connection
const BASE = (cell, q) => `cell:spd:${cell}:${q}`; // rolling speed, per cell AND direction

// A 1 km cell holds both carriageways. Averaging across them hides one-way
// congestion, so the baseline is kept per heading quadrant.
export function dirQuadrant(heading) {
  if (heading == null) return 'x';
  return String(Math.floor(((heading % 360) + 360) % 360 / 90)); // 0..3
}
const TRACK = sid => `veh:track:${sid}`;        // recent headings, for stable heading
const CASCADE = cell => `cell:haz:${cell}`;     // new-hazard counter per cell

// --- positions -------------------------------------------------------------

export async function upsertPosition(connId, { sid, lat, lon, heading, speed, cell, vehicleClass, radiusM, lang }) {
  const r = redis();
  const now = Date.now();
  const p = r.pipeline();
  p.geoadd(GEO_KEY, lon, lat, connId);
  p.hset(META(connId), {
    sid, lat, lon,
    heading: heading == null ? '' : heading,
    speed, cell, updatedAt: now,
    vehicleClass: vehicleClass || 'car',
    radiusM: Number.isFinite(radiusM) ? radiusM : '',
    lang: lang || 'en'
  });
  p.expire(META(connId), CONFIG.positionTtlSec);
  // Rolling speed sample for this cell's baseline.
  const q = dirQuadrant(heading);
  p.zadd(BASE(cell, q), now, `${now}:${connId}:${speed}`);
  p.zremrangebyscore(BASE(cell, q), 0, now - CONFIG.baselineWindowSec * 1000);
  p.expire(BASE(cell, q), CONFIG.baselineWindowSec);
  // Keep a short heading history so one bad fix cannot flip the direction test.
  if (heading != null) {
    p.lpush(TRACK(sid), `${heading}:${now}`);
    p.ltrim(TRACK(sid), 0, CONFIG.headingHistory - 1);
    p.expire(TRACK(sid), CONFIG.headingHistoryTtlSec);
  }
  await p.exec();
}

// Direct read of one vehicle's own last position. O(1) hash lookup - never use
// a radius search to find a vehicle you already have the id for.
export async function getPosition(connId) {
  const m = await redis().hgetall(META(connId));
  if (!m || !m.updatedAt) return null;
  return {
    connId,
    sid: m.sid,
    lat: Number(m.lat), lon: Number(m.lon),
    heading: m.heading === '' ? null : Number(m.heading),
    speed: Number(m.speed), cell: m.cell,
    vehicleClass: m.vehicleClass || 'car',
    radiusM: m.radiusM === '' || m.radiusM == null ? Infinity : Number(m.radiusM),
    lang: m.lang || 'en',
    updatedAt: Number(m.updatedAt)
  };
}

// A longer-lived fallback, keyed by session rather than connection.
// Positions expire after 60 s, which is right for "who is nearby" but wrong for
// "may this vehicle report". A phone that loses signal in a tunnel and then
// detects a crash must still be able to report it: that is the single most
// important event the system will ever see.
const LASTPOS = sid => `sid:lastpos:${sid}`;

export async function rememberLastPosition(sid, pos) {
  const r = redis();
  const p = r.pipeline();
  p.hset(LASTPOS(sid), {
    lat: pos.lat, lon: pos.lon,
    heading: pos.heading == null ? '' : pos.heading,
    speed: pos.speed, cell: pos.cell,
    vehicleClass: pos.vehicleClass || 'car',
    lang: pos.lang || 'en',
    updatedAt: Date.now()
  });
  p.expire(LASTPOS(sid), CONFIG.lastPositionTtlSec);
  await p.exec();
}

export async function lastKnownPosition(sid) {
  const m = await redis().hgetall(LASTPOS(sid));
  if (!m || !m.updatedAt) return null;
  return {
    sid,
    lat: Number(m.lat), lon: Number(m.lon),
    heading: m.heading === '' ? null : Number(m.heading),
    speed: Number(m.speed), cell: m.cell,
    vehicleClass: m.vehicleClass || 'car',
    lang: m.lang || 'en',
    radiusM: Infinity,
    updatedAt: Number(m.updatedAt),
    stale: true
  };
}

export async function removePosition(connId) {
  const r = redis();
  await r.pipeline().zrem(GEO_KEY, connId).del(META(connId)).exec();
}

// Vehicles within radiusM of a point. Redis does the hard part.
export async function vehiclesNear(lat, lon, radiusM) {
  const r = redis();
  const ids = await r.geosearch(GEO_KEY, 'FROMLONLAT', lon, lat, 'BYRADIUS', radiusM, 'm', 'ASC');
  if (!ids.length) return [];
  const p = r.pipeline();
  for (const id of ids) p.hgetall(META(id));
  const res = await p.exec();
  const cutoff = Date.now() - CONFIG.positionTtlSec * 1000;
  const out = [];
  for (let i = 0; i < ids.length; i++) {
    const [err, m] = res[i];
    if (err || !m || !m.updatedAt) continue;
    // TTL in Redis is reliable, but filter on updatedAt anyway: a stale position
    // is worse than a missing one.
    if (Number(m.updatedAt) < cutoff) continue;
    out.push({
      connId: ids[i],
      sid: m.sid,
      lat: Number(m.lat),
      lon: Number(m.lon),
      heading: m.heading === '' ? null : Number(m.heading),
      speed: Number(m.speed),
      cell: m.cell,
      vehicleClass: m.vehicleClass || 'car',
      radiusM: m.radiusM === '' || m.radiusM == null ? Infinity : Number(m.radiusM),
      lang: m.lang || 'en',
      updatedAt: Number(m.updatedAt)
    });
  }
  return out;
}

// Median heading over recent fixes. One bad GPS fix must not flip the
// carriageway test (edge case register, Road geometry).
export async function stableHeading(sid, fallback) {
  const r = redis();
  const vals = (await r.lrange(TRACK(sid), 0, CONFIG.headingHistory - 1))
    .map(v => Number(String(v).split(':')[0])).filter(Number.isFinite);
  if (vals.length < 3) return fallback;
  // Circular median via unit vectors.
  let x = 0, y = 0;
  for (const h of vals) { const a = h * Math.PI / 180; x += Math.cos(a); y += Math.sin(a); }
  if (x === 0 && y === 0) return fallback;
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

// --- baseline (toll plaza / congestion suppression) ------------------------

export async function cellBaselineKmh(cell, heading) {
  const r = redis();
  const now = Date.now();
  const q = dirQuadrant(heading);
  // Read the vehicle's own quadrant and the two adjacent ones, so a heading
  // sitting near a quadrant edge is not split across buckets.
  const qs = q === 'x' ? ['0','1','2','3','x']
                       : [q, String((Number(q)+1)%4), String((Number(q)+3)%4)];
  const lists = await Promise.all(
    qs.map(k => r.zrangebyscore(BASE(cell, k), now - CONFIG.baselineWindowSec * 1000, now))
  );
  const rows = lists.flat();
  if (rows.length < 5) return null; // not enough traffic to know
  const speeds = rows.map(v => Number(v.split(':')[2]) * 3.6).filter(Number.isFinite).sort((a, b) => a - b);
  if (!speeds.length) return null;
  return speeds[Math.floor(speeds.length / 2)];
}

// --- cascade cap -----------------------------------------------------------

export async function newHazardAllowed(cell) {
  const r = redis();
  const key = CASCADE(cell);
  const n = await r.incr(key);
  if (n === 1) await r.pexpire(key, CONFIG.cascadeWindowMs);
  return n <= CONFIG.maxNewHazardsPerCell;
}

export async function quit() {
  if (client) { try { await client.quit(); } catch {} client = null; }
}

// --- alert state (stops alert storms) --------------------------------------
// Contract: one alert per hazard per bucket crossing, urgency only ever rises.
// Without this, every report on a hazard re-alerts everyone behind it.

const ALERTED = connId => `veh:alerted:${connId}`;
const URGENCY_RANK = { advisory: 1, warning: 2, critical: 3 };

/**
 * Which of these recipients this alert is new information for.
 * One pipelined read and one pipelined write for the whole group: doing it per
 * recipient put two Redis round trips on the warning path per alerted vehicle.
 */
export async function filterFreshAlerts(recipients, hazardId) {
  if (!recipients.length) return [];
  const r = redis();
  const read = r.pipeline();
  for (const x of recipients) read.hget(ALERTED(x.connId), hazardId);
  const prev = await read.exec();

  const fresh = [];
  const write = r.pipeline();
  for (let i = 0; i < recipients.length; i++) {
    const x = recipients[i];
    const [err, val] = prev[i] || [];
    if (!err && val) {
      const [pBucket, pUrgency] = String(val).split(':');
      const closer = Number(x.bucket) < Number(pBucket);
      const moreUrgent = (URGENCY_RANK[x.urgency] ?? 0) > (URGENCY_RANK[pUrgency] ?? 0);
      if (!closer && !moreUrgent) continue;
    }
    fresh.push(x);
    write.hset(ALERTED(x.connId), hazardId, `${x.bucket}:${x.urgency}`);
    write.expire(ALERTED(x.connId), CONFIG.hazardTtlSec);
  }
  if (fresh.length) await write.exec();
  return fresh;
}

// Single-recipient form, kept for the simulator and for tests.
export async function shouldAlert(connId, hazardId, bucket, urgency) {
  const r = redis();
  const field = hazardId;
  const prev = await r.hget(ALERTED(connId), field);
  if (prev) {
    const [pBucket, pUrgency] = prev.split(':');
    const closer = Number(bucket) < Number(pBucket);
    const moreUrgent = (URGENCY_RANK[urgency] ?? 0) > (URGENCY_RANK[pUrgency] ?? 0);
    if (!closer && !moreUrgent) return false;
  }
  const p = r.pipeline();
  p.hset(ALERTED(connId), field, `${bucket}:${urgency}`);
  p.expire(ALERTED(connId), CONFIG.hazardTtlSec);
  await p.exec();
  return true;
}

export async function alertedHazards(connId) {
  try { return Object.keys(await redis().hgetall(ALERTED(connId))); }
  catch { return []; }
}

export async function forgetAlert(connId, hazardId) {
  try { await redis().hdel(ALERTED(connId), hazardId); } catch {}
}

// --- rate limiting ---------------------------------------------------------

const RL = (connId, bucket) => `rl:${connId}:${bucket}`;

/** Fixed-window counter. Returns {allowed, count}. */
export async function rateLimit(connId, bucket, limit, windowMs) {
  const r = redis();
  const key = RL(connId, bucket);
  const n = await r.incr(key);
  if (n === 1) { await r.pexpire(key, windowMs); return { allowed: true, count: n, ttlMs: windowMs }; }
  const ttlMs = await r.pttl(key);
  return { allowed: n <= limit, count: n, ttlMs: ttlMs > 0 ? ttlMs : windowMs };
}

// --- heading history, for U-turn and roundabout detection ------------------

export async function headingHistory(sid) {
  try {
    return (await redis().lrange(TRACK(sid), 0, CONFIG.headingHistory - 1))
      .map(v => Number(String(v).split(':')[0])).filter(Number.isFinite);
  } catch { return []; }
}

/** Heading samples with their timestamps, newest first. */
export async function headingSamples(sid) {
  try {
    return (await redis().lrange(TRACK(sid), 0, CONFIG.headingHistory - 1))
      .map(v => { const [h, t] = String(v).split(':'); return { heading: Number(h), t: Number(t) }; })
      .filter(x => Number.isFinite(x.heading) && Number.isFinite(x.t));
  } catch { return []; }
}

/**
 * Turn radius for this vehicle right now, from how fast its heading is
 * changing. Computed once per ping and cached on the position, so the alert
 * path gets it without another round trip.
 */
export async function estimateRadius(sid, speedMs) {
  const samples = await headingSamples(sid);
  if (samples.length < 2) return Infinity;
  return veh.radiusFromYaw(veh.yawRate(samples), speedMs);
}

// --- speed through a point, for the `passed` clear reason ------------------

const PASS = hazardId => `haz:pass:${hazardId}`;

export async function recordPassSpeed(hazardId, speedMs) {
  const r = redis();
  const p = r.pipeline();
  p.lpush(PASS(hazardId), speedMs);
  p.ltrim(PASS(hazardId), 0, CONFIG.passSamples - 1);
  p.expire(PASS(hazardId), CONFIG.hazardTtlSec);
  await p.exec();
}

/** True once enough vehicles have passed the point at near free-flow speed. */
export async function hasTrafficResumed(hazardId) {
  const vals = (await redis().lrange(PASS(hazardId), 0, -1)).map(Number).filter(Number.isFinite);
  if (vals.length < CONFIG.passSamples) return false;
  const sorted = [...vals].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] * 3.6;
  return median >= CONFIG.passResumedKmh;
}

// --- active cells and their weather -----------------------------------------

const ACTIVE = 'cells:active';
const FOG = cell => `cell:fog:${cell}`;

/** Cells that have carried traffic recently. Only these are worth polling. */
export async function markCellActive(cell) {
  const r = redis();
  const p = r.pipeline();
  p.zadd(ACTIVE, Date.now(), cell);
  p.zremrangebyscore(ACTIVE, 0, Date.now() - CONFIG.activeCellTtlSec * 1000);
  await p.exec();
}

export async function activeCells(limit = 60) {
  const r = redis();
  const cutoff = Date.now() - CONFIG.activeCellTtlSec * 1000;
  return (await r.zrevrangebyscore(ACTIVE, '+inf', cutoff, 'LIMIT', 0, limit)) || [];
}

export async function setCellFog(cell, data) {
  const r = redis();
  const p = r.pipeline();
  p.hset(FOG(cell), {
    visibilityM: data.visibilityM ?? '',
    category: data.category ?? 'clear',
    fog: data.fog ? '1' : '0',
    risk: data.risk ?? '',
    observedAt: data.observedAt ?? '',
    fetchedAt: Date.now()
  });
  p.expire(FOG(cell), CONFIG.fogTtlSec);
  await p.exec();
}

export async function getCellFog(cell) {
  const m = await redis().hgetall(FOG(cell));
  if (!m || !m.fetchedAt) return null;
  return {
    visibilityM: m.visibilityM === '' ? null : Number(m.visibilityM),
    category: m.category,
    fog: m.fog === '1',
    risk: m.risk === '' ? null : Number(m.risk),
    observedAt: m.observedAt || null,
    fetchedAt: Number(m.fetchedAt)
  };
}

/** Centre of a grid cell, for a weather lookup. */
export function cellCentre(cell) {
  const [la, lo] = cell.split(':').map(Number);
  return { lat: (la + 0.5) / 100, lon: (lo + 0.5) / 100 };
}

// --- hazard read cache ------------------------------------------------------
// Hazards are read far more often than they are written: every ping that has
// been alerted reads them, and every report reads them to decide whether to
// merge. Reading nine DynamoDB cells each time put nine queries on paths that
// run constantly. DynamoDB stays the durable record; this is the read path.

const HAZ = cell => `haz:cell:${cell}`;

export async function cacheHazard(h) {
  const r = redis();
  const p = r.pipeline();
  p.hset(HAZ(h.cell), h.hazardId, JSON.stringify(h));
  p.expire(HAZ(h.cell), CONFIG.hazardTtlSec);
  await p.exec();
}

export async function uncacheHazard(cell, hazardId) {
  try { await redis().hdel(HAZ(cell), hazardId); } catch {}
}

/** Active hazards across several cells, in one pipelined read. */
export async function hazardsInCells(cells) {
  if (!cells.length) return { hit: false, hazards: [] };
  const r = redis();
  const p = r.pipeline();
  for (const c of cells) p.hgetall(HAZ(c));
  const res = await p.exec();

  const out = [];
  let anyKey = false;
  const now = Date.now();
  for (const [err, map] of res) {
    if (err || !map) continue;
    const vals = Object.values(map);
    if (vals.length) anyKey = true;
    for (const v of vals) {
      try {
        const h = JSON.parse(v);
        if (h.cleared) continue;
        if (h.createdAt && now - h.createdAt > CONFIG.hazardTtlSec * 1000) continue;
        out.push(h);
      } catch {}
    }
  }
  // A miss is indistinguishable from "no hazards here", so the caller decides
  // whether a DynamoDB read is worth it. For the ping path it is not: an empty
  // road is the normal case and must stay cheap.
  return { hit: anyKey, hazards: out };
}

// --- connections ------------------------------------------------------------
// Connections are as ephemeral as positions: they die with the socket, API
// Gateway caps them at two hours, and if Redis is gone the positions are gone
// too, so the system is down regardless. Keeping them in DynamoDB cost a read
// on every single message and three writes on every connect, for state that
// never needs to outlive the socket.

const CONN = id => `conn:${id}`;
const SID = sid => `sid:${sid}`;
const CONTROLS = 'conn:control';

export async function putConnection(connId, { sid, role, lang }) {
  const r = redis();
  const p = r.pipeline();
  p.hset(CONN(connId), { connId, sid, role, lang, connectedAt: Date.now() });
  p.expire(CONN(connId), CONFIG.connectionTtlSec);
  if (role === 'control') { p.sadd(CONTROLS, connId); p.expire(CONTROLS, CONFIG.connectionTtlSec); }
  await p.exec();
}

export async function getConnection(connId) {
  const m = await redis().hgetall(CONN(connId));
  return m && m.connId ? m : null;
}

export async function deleteConnection(connId) {
  const r = redis();
  await r.pipeline().del(CONN(connId)).srem(CONTROLS, connId).exec();
}

export async function controlConnections() {
  try { return await redis().smembers(CONTROLS); } catch { return []; }
}

/** Newest connection wins per session, so two tabs cannot split a phone's alerts. */
export async function claimSession(sid, connId) {
  const r = redis();
  const prev = await r.getset(SID(sid), connId);
  await r.expire(SID(sid), CONFIG.connectionTtlSec);
  return prev && prev !== connId ? prev : null;
}

// --- idempotency ------------------------------------------------------------
// One SET NX EX, instead of a conditional PutItem plus a TTL row that
// DynamoDB will not actually delete for up to two days.

export async function seenEvent(clientEventId) {
  const ok = await redis().set(`evt:${clientEventId}`, '1', 'EX', CONFIG.eventDedupTtlSec, 'NX');
  return ok === null;   // null means the key already existed
}

// --- simulated vehicles, for the control room -------------------------------
// The simulator is stateless by design: each tick carries the whole fleet, so
// nothing needs storing and a virtual car costs no writes. But the control
// room cannot show what is not stored anywhere, so when a sim client is
// running its fleet is mirrored into a separate geo set with a short TTL.
// Separate, so simulated traffic can never leak into a real driver's alerts.

const SIM_GEO = 'sim:geo';
const SIM_META = vid => `sim:meta:${vid}`;

export async function mirrorSimFleet(runId, vehicles) {
  if (!vehicles.length) return;
  const r = redis();
  const now = Date.now();
  const p = r.pipeline();
  for (const v of vehicles) {
    const id = `${runId}:${v.vid}`;
    p.geoadd(SIM_GEO, v.lon, v.lat, id);
    p.hset(SIM_META(id), {
      vid: v.vid, runId, lat: v.lat, lon: v.lon,
      heading: v.heading == null ? '' : v.heading,
      speed: v.speed, cls: v.vehicleClass || 'car',
      hasApp: v.hasApp ? '1' : '0', updatedAt: now
    });
    p.expire(SIM_META(id), CONFIG.simMirrorTtlSec);
  }
  // The geo set itself expires too. Members outside every queried radius are
  // never looked at again, so without this a long demo would leave them behind
  // for good; a sim run is transient, and the whole set can go with it.
  p.expire(SIM_GEO, CONFIG.simMirrorTtlSec);
  await p.exec();
}

export async function simVehiclesNear(lat, lon, radiusM) {
  const r = redis();
  let ids = [];
  try {
    ids = await r.geosearch(SIM_GEO, 'FROMLONLAT', lon, lat, 'BYRADIUS', radiusM, 'm', 'ASC');
  } catch { return []; }
  if (!ids.length) return [];
  const p = r.pipeline();
  for (const id of ids) p.hgetall(SIM_META(id));
  const res = await p.exec();
  const cutoff = Date.now() - CONFIG.simMirrorTtlSec * 1000;
  const out = [];
  for (let i = 0; i < ids.length; i++) {
    const [err, m] = res[i];
    if (err || !m || !m.updatedAt) { await r.zrem(SIM_GEO, ids[i]).catch(() => {}); continue; }
    if (Number(m.updatedAt) < cutoff) continue;
    out.push({
      vid: m.vid, runId: m.runId,
      lat: Number(m.lat), lon: Number(m.lon),
      heading: m.heading === '' ? null : Number(m.heading),
      speed: Number(m.speed), vehicleClass: m.cls,
      hasApp: m.hasApp === '1', sim: true
    });
  }
  return out;
}

/**
 * Real fog readings for every active cell inside a viewport.
 * The control room draws these; nothing about them is invented. A cell only
 * appears once traffic (real or simulated) has been through it and the fog
 * poller has fetched an observation for it.
 */
export async function fogInBox(bbox, limit = 400) {
  const [s, w, n, e] = bbox;
  const cells = await activeCells(limit);
  const inBox = cells.filter(c => {
    const { lat, lon } = cellCentre(c);
    return Number.isFinite(lat) && Number.isFinite(lon)
      && lat >= s && lat <= n && lon >= w && lon <= e;
  });
  if (!inBox.length) return [];
  const p = redis().pipeline();
  for (const c of inBox) p.hgetall(FOG(c));
  const res = await p.exec();
  const out = [];
  for (let i = 0; i < inBox.length; i++) {
    const [err, m] = res[i];
    if (err || !m || !m.fetchedAt) continue;
    const { lat, lon } = cellCentre(inBox[i]);
    out.push({
      cell: inBox[i], lat, lon,
      visibilityM: m.visibilityM === '' ? null : Number(m.visibilityM),
      category: m.category || 'clear',
      fog: m.fog === '1',
      risk: m.risk === '' ? null : Number(m.risk),
      observedAt: m.observedAt || null,
      fetchedAt: Number(m.fetchedAt)
    });
  }
  return out;
}
