// WebSocket routes for Dhundh Kavach.
// Critical path rule: alert first, persist after. The driver hears the warning
// while the database write is still in flight.

import { CONFIG, clientConfig } from './config.mjs';
import * as geo from './geo.mjs';
import * as store from './store.mjs';
import * as ddb from './ddb.mjs';
import * as hz from './hazard.mjs';
import { send, sendMany, err } from './send.mjs';
import { turnState } from './turn.mjs';
import * as stop from './stopping.mjs';
import { resolveLang, SUPPORTED, LANGUAGES } from './i18n.mjs';
import * as fog from './fog.mjs';

// Fixed-window rate limit. Returns true when the message may proceed.
async function allow(event, connId, bucket) {
  const spec = CONFIG.rateLimits[bucket];
  if (!spec) return true;
  const [limit, windowMs] = spec;
  const { allowed, ttlMs } = await store.rateLimit(connId, bucket, limit, windowMs);
  if (!allowed && bucket !== 'ping' && bucket !== 'ack') {
    // Tell the client when it may try again, so it can show a countdown
    // instead of a dead button.
    await send(event, connId, {
      ...err('RATE_LIMITED', `${bucket} limited to ${limit} per ${windowMs / 1000}s`, true),
      retryAfterMs: ttlMs ?? windowMs,
      limit, windowMs, bucket
    });
  }
  return allowed;
}

const ok = (statusCode = 200) => ({ statusCode });

export async function handler(event) {
  // Scheduled work. The warming ping keeps the container hot so a real alert
  // never pays a cold start, which is worth more than any network tuning.
  if (event?.source === 'aws.events' || event?.job) {
    if (event.job === 'fog') return runFogSweep(event);
    if (event.job === 'welcome') return sendWelcome(event);
    // Warm the container: open the Redis connection, and hold briefly so the
    // sibling warm calls cannot all be served by this same container. Without
    // the hold, five invocations reuse one container and the other four stay
    // cold - which is the case that bites during a demo.
    const t0 = Date.now();
    try { await store.redis().ping(); } catch (e) { console.error('warm ping', e.message); }
    const held = Date.now() - t0;
    if (held < CONFIG.warmHoldMs) await new Promise(r => setTimeout(r, CONFIG.warmHoldMs - held));
    return ok();
  }

  // HTTP API events carry no connectionId.
  if (event?.requestContext?.http) {
    const { httpHandler } = await import('./http.mjs');
    return httpHandler(event);
  }

  const rc = event.requestContext || {};
  const route = rc.routeKey;
  const connId = rc.connectionId;

  try {
    if (route === '$connect')    return await onConnect(event, connId);
    if (route === '$disconnect') return await onDisconnect(connId);
    return await onMessage(event, connId);
  } catch (e) {
    console.error('handler error', route, e.message, e.stack);
    if (route !== '$connect' && route !== '$disconnect') {
      await send(event, connId, err('INTERNAL', 'server error', true));
    }
    return ok(route === '$connect' ? 500 : 200);
  }
}

async function onConnect(event, connId) {
  const q = event.queryStringParameters || {};
  const { sid, role = 'driver', lang = 'hi', pv } = q;

  if (pv !== '1')  return { statusCode: 400, body: 'unsupported protocol version' };
  if (!sid || !/^[0-9a-fA-F-]{10,64}$/.test(sid)) return { statusCode: 400, body: 'bad sid' };
  if (!['driver', 'control', 'sim'].includes(role)) return { statusCode: 400, body: 'bad role' };
  // An unknown language falls back rather than failing: a driver who picked a
  // language we have no clips for still gets warned, just in English.
  const useLang = resolveLang(lang);

  await store.putConnection(connId, { sid, role, lang: useLang });

  // Newest connection per sid wins, so two tabs cannot split a phone's alerts.
  //
  // Drivers only. The rule exists because one vehicle must not appear twice,
  // and because alerts for it must not be split across two sockets. A control
  // room or a simulator reports no position and receives no alerts, and
  // opening the dashboard in a second tab is ordinary — evicting the first
  // left it receiving "unknown connection" on everything it sent afterwards.
  if (role === 'driver') {
    const stale = await store.claimSession(sid, connId);
    if (stale) {
      await Promise.allSettled([store.removePosition(stale), store.deleteConnection(stale)]);
    }
  }

  // API Gateway will not accept a PostToConnection until $connect has returned
  // 200, so the handshake is finished by a second, asynchronous invocation.
  // The contract says the server sends `connected` unprompted, and it should:
  // a client that waits for it, as the contract tells it to, would otherwise
  // wait for ever. The `hello` route still works for anything that asks.
  await scheduleWelcome(connId, { sid, role, lang: useLang });
  return ok();
}

/** Ask ourselves, out of band, to greet a connection that is now established. */
async function scheduleWelcome(connId, meta) {
  try {
    // Provided by the Node runtime, so it is not bundled: shipping it would
    // take the package from 1.4 MB to 18 MB for one call.
    const { LambdaClient, InvokeCommand } = await import('@aws-sdk/client-lambda');
    const lambda = new LambdaClient({});
    await lambda.send(new InvokeCommand({
      FunctionName: process.env.AWS_LAMBDA_FUNCTION_NAME,
      InvocationType: 'Event',
      Payload: Buffer.from(JSON.stringify({ job: 'welcome', connId, ...meta }))
    }));
  } catch (e) {
    // Not fatal: a client that sends `hello` still gets its handshake.
    console.error('welcome invoke failed', e.message);
  }
}

async function sendWelcome(event) {
  const conn = await store.getConnection(event.connId);
  if (!conn) return ok();
  await send(event, event.connId, {
    type: 'connected',
    sid: conn.sid,
    serverTime: Date.now(),
    lang: conn.lang,
    languages: SUPPORTED.map(k => ({ code: k, name: LANGUAGES[k].name })),
    config: clientConfig(CONFIG.fogMode)
  });
  return ok();
}

async function onDisconnect(connId) {
  await Promise.allSettled([store.removePosition(connId), store.deleteConnection(connId)]);
  return ok();
}

async function onMessage(event, connId) {
  let msg;
  try { msg = JSON.parse(event.body || '{}'); }
  catch { await send(event, connId, err('BAD_PAYLOAD', 'not json')); return ok(); }

  // Global flood guard. Breaching this closes the socket, per the contract.
  const flood = await store.rateLimit(connId, 'any',
    CONFIG.rateLimits.any[0], CONFIG.rateLimits.any[1]);
  if (!flood.allowed) {
    await send(event, connId, err('RATE_LIMITED', 'too many frames', true));
    return { statusCode: 429 };
  }

  const conn = await store.getConnection(connId);
  if (!conn) { await send(event, connId, err('INTERNAL', 'unknown connection', true)); return ok(); }

  switch (msg.type) {
    case 'subscribe': return onSubscribe(event, connId, conn, msg);
    case 'ping':     return onPing(event, connId, conn, msg);
    case 'hazard':   return onHazard(event, connId, conn, msg);
    case 'reaction': return onReaction(event, connId, conn, msg);
    case 'ack':      return onAck(conn, msg);
    case 'simTick':  return onSimTick(event, connId, conn, msg);
    case 'getConfig':
      await send(event, connId, { type: 'config', config: clientConfig(CONFIG.fogMode) });
      return ok();
    case 'hello':
      await send(event, connId, {
        type: 'connected',
        sid: conn.sid,
        serverTime: Date.now(),
        lang: conn.lang,
        languages: SUPPORTED.map(k => ({ code: k, name: LANGUAGES[k].name })),
        config: clientConfig(CONFIG.fogMode)
      });
      return ok();
    case 'setLang': {
      const next = resolveLang(msg.lang);
      const updated = { sid: conn.sid, role: conn.role, lang: next };
      await store.putConnection(connId, updated);
      // The warm container caches connection metadata, and language is the one
      // field that changes. Without this the next clip is still resolved in the
      // old language for as long as the cache lives: the caption switched and
      // the audio did not.
      rememberConnection(connId, updated);
      await send(event, connId, { type: 'langChanged', lang: next });
      return ok();
    }
    case 'hb':       await send(event, connId, { type: 'pong', ts: Date.now() }); return ok();
    default:
      await send(event, connId, err('UNKNOWN_TYPE', `unknown type ${msg.type}`));
      return ok();
  }
}

// Connection metadata is immutable apart from language, and a warm container
// handles many frames for the same socket. Caching it removes one DynamoDB
// read from every single message.
const connCache = new Map();
const CONN_CACHE_MAX = 500;

async function connectionOf(connId) {
  const hit = connCache.get(connId);
  if (hit && Date.now() - hit.at < CONFIG.connCacheMs) return hit.conn;
  const conn = await store.getConnection(connId);
  if (conn) {
    if (connCache.size >= CONN_CACHE_MAX) connCache.delete(connCache.keys().next().value);
    connCache.set(connId, { conn, at: Date.now() });
  }
  return conn;
}
function forgetConnection(connId) { connCache.delete(connId); }

/** Replace what the container believes about a connection, after a change. */
function rememberConnection(connId, conn) {
  if (connCache.size >= CONN_CACHE_MAX && !connCache.has(connId)) {
    connCache.delete(connCache.keys().next().value);
  }
  connCache.set(connId, { conn, at: Date.now() });
}

// --- ping ------------------------------------------------------------------

async function onPing(event, connId, conn, m) {
  if (conn.role !== 'driver') { await send(event, connId, err('WRONG_ROLE', 'ping is for drivers')); return ok(); }
  if (!(await allow(event, connId, 'ping'))) return ok();
  if (!Number.isFinite(m.lat) || !Number.isFinite(m.lon) || !Number.isFinite(m.speed)) {
    await send(event, connId, err('BAD_PAYLOAD', 'lat, lon and speed required')); return ok();
  }
  if (!geo.validCoords(m.lat, m.lon)) {
    await send(event, connId, err('BAD_PAYLOAD',
      `lat must be within +/-${geo.MAX_LAT} and lon within +/-180`)); return ok();
  }
  if (Number.isFinite(m.acc) && m.acc > CONFIG.maxAccuracyM) {
    await send(event, connId, err('STALE_POSITION', 'gps accuracy too poor', true)); return ok();
  }

  const prev = await store.getPosition(connId);
  if (prev) {
    // A vehicle cannot teleport. Reject implausible jumps.
    const dt = Math.max(0.5, (Date.now() - prev.updatedAt) / 1000);
    if (geo.distanceM(prev.lat, prev.lon, m.lat, m.lon) / dt > CONFIG.maxJumpMs) {
      await send(event, connId, err('STALE_POSITION', 'implausible movement', true)); return ok();
    }
  }

  const cell = geo.cellOf(m.lat, m.lon);
  const heading = m.heading ?? null;
  // Turn radius is computed once here, on the ping, and cached with the
  // position. The alert path then gets it for free.
  const radiusM = await store.estimateRadius(conn.sid, m.speed);
  await store.upsertPosition(connId, {
    sid: conn.sid, lat: m.lat, lon: m.lon, heading, speed: m.speed, cell,
    vehicleClass: ['car','truck','bus','motorcycle'].includes(m.vehicleClass) ? m.vehicleClass : 'car',
    radiusM,
    lang: conn.lang
  });
  await store.rememberLastPosition(conn.sid, {
    lat: m.lat, lon: m.lon, heading, speed: m.speed, cell,
    vehicleClass: m.vehicleClass, lang: conn.lang
  });

  // Anything we already warned this vehicle about that is now behind it, or
  // whose traffic has resumed, gets cleared. A driver must stop being warned
  // about a hazard they have driven past.
  // Synthetic vision feed: what is on the road ahead, whatever the driver can
  // see. Rounded to about 11 m, carrying no identifier of any kind, moving
  // vehicles only, same direction, ahead, inside the radius, live only. A
  // stopped vehicle is a person at a halt or at home, so it is never included.
  if (CONFIG.trafficEnabled && (m.seq ?? 0) % CONFIG.trafficEveryPings === 0) {
    await sendTraffic(event, connId, m, heading);
  }

  // The previous cell comes from the position record, which actually has one.
  // Comparing against the connection record was comparing against undefined,
  // so this branch fired on every ping: nine DynamoDB queries and a spurious
  // hazards frame, every three seconds, per vehicle.
  const prevCell = prev?.cell ?? null;
  const enteredNewCell = cell !== prevCell;

  await emitClears(event, connId, m, heading);
  if (enteredNewCell) {
    await store.markCellActive(cell);
    await pushFogConfig(event, connId, cell);
  }

  // Snapshot on entering a new cell, plus the cell ahead: at 80 km/h the
  // hazard that matters is already in the next cell.
  if (enteredNewCell) {
    const cached = await store.hazardsInCells(geo.neighbourCells(m.lat, m.lon));
    const hazards = cached.hit ? cached.hazards
      : await ddb.activeHazardsInCells(geo.neighbourCells(m.lat, m.lon));
    // Nine cells span about three kilometres, so the snapshot has to filter by
    // distance as well as direction. Without it a driver was told about
    // hazards two kilometres away, well outside the radius they can be
    // warned about.
    const weather = await store.getCellFog(cell);
    const radius = stop.alertRadiusForVisibility(weather?.visibilityM ?? null, CONFIG.alertRadiusM);
    const ahead = hazards.filter(h =>
      geo.sameDirection(h.heading, heading, CONFIG.headingToleranceDeg) &&
      geo.isAhead(m.lat, m.lon, heading, h.lat, h.lon, CONFIG.aheadToleranceDeg) &&
      geo.distanceM(m.lat, m.lon, h.lat, h.lon) <= radius
    );
    const near = await store.vehiclesNear(m.lat, m.lon, CONFIG.alertRadiusM);
    await send(event, connId, {
      type: 'hazards',
      vehiclesAhead: near.filter(v =>
        v.connId !== connId &&
        geo.sameDirection(v.heading, heading, CONFIG.headingToleranceDeg) &&
        geo.isAhead(m.lat, m.lon, heading, v.lat, v.lon, CONFIG.aheadToleranceDeg)).length,
      items: ahead.map(h => ({
        hazardId: h.hazardId, kind: h.kind, lat: h.lat, lon: h.lon, heading: h.heading,
        distanceM: Math.round(geo.distanceM(m.lat, m.lon, h.lat, h.lon)),
        confidence: h.confidence, reports: h.reports, expiresAt: (h.ttl || 0) * 1000
      }))
    });
  }
  return ok();
}

// --- hazard ----------------------------------------------------------------

async function onHazard(event, connId, conn, m) {
  if (conn.role === 'control') { await send(event, connId, err('WRONG_ROLE', 'control cannot report')); return ok(); }
  if (!m.clientEventId || !Number.isFinite(m.lat) || !Number.isFinite(m.lon)) {
    await send(event, connId, err('BAD_PAYLOAD', 'clientEventId, lat, lon required')); return ok();
  }
  if (!geo.validCoords(m.lat, m.lon)) {
    await send(event, connId, err('BAD_PAYLOAD',
      `lat must be within +/-${geo.MAX_LAT} and lon within +/-180`)); return ok();
  }
  if (!['brake', 'crash', 'stopped', 'manual'].includes(m.kind)) {
    await send(event, connId, err('BAD_PAYLOAD', 'bad kind')); return ok();
  }
  if (m.kind === 'manual' && !['accident','stopped','object','fog'].includes(m.manualKind)) {
    await send(event, connId, err('BAD_PAYLOAD', 'manualKind required for manual')); return ok();
  }
  // A crash is never rate limited. The limit exists to stop prank spam, and a
  // vehicle in stop-go traffic or a cascade can legitimately report six brakes
  // in a minute - and then actually crash. Dropping that is the worst thing
  // this system could do. A crash still passes idempotency, the plausibility
  // checks and the global flood guard; it simply is not counted against the
  // ordinary hazard budget.
  if (m.kind !== 'crash') {
    if (!(await allow(event, connId, 'hazard'))) return ok();
    if (m.kind === 'manual' && !(await allow(event, connId, 'manual'))) return ok();
  } else if (!(await allow(event, connId, 'crash'))) {
    return ok();
  }

  // A vehicle mid-turn cannot say what is "ahead", and one that has just turned
  // round would otherwise alert the carriageway it just left.
  const recent = await store.headingHistory(conn.sid);
  const turn = turnState(recent);
  if (!turn.ok && m.kind !== 'crash') {
    console.log(JSON.stringify({ evt: 'suppressed', reason: turn.reason, kind: m.kind }));
    await send(event, connId, { type: 'hazardAck', accepted: false, reason: turn.reason });
    return ok();
  }

  // The live position expires after 60 s. If it has, fall back to the last one
  // this session reported: a crash after a signal gap must still get through.
  // Only a session that has never pinged at all is rejected.
  let reporter = await store.getPosition(connId);
  let staleReport = false;
  if (!reporter) {
    reporter = await store.lastKnownPosition(conn.sid);
    if (!reporter) {
      await send(event, connId, err('NO_POSITION', 'send a ping first', true));
      return ok();
    }
    const age = Date.now() - reporter.updatedAt;
    if (age > CONFIG.staleReportMaxAgeMs && m.kind !== 'crash') {
      // Beyond this the vehicle could be anywhere, so only a crash - which
      // carries its own coordinates and is self-evidently serious - still counts.
      await send(event, connId, err('STALE_POSITION', 'position too old to report from', true));
      return ok();
    }
    staleReport = true;
    console.log(JSON.stringify({ evt: 'stale_report', kind: m.kind, ageMs: age }));
  }

  // Idempotency. A resend with the same id is the GPS-confirmation stage, not
  // a second event, so it may proceed but must not create a second hazard.
  // Idempotency. A resend with the same id is only legitimate as the GPS
  // confirmation stage; anything else is a duplicate or a replay and is dropped.
  const seen = await store.seenEvent(m.clientEventId);
  if (seen && m.gpsConfirmed !== true) {
    await send(event, connId, { type: 'hazardAck', accepted: false, reason: 'duplicate' });
    return ok();
  }

  // Use a heading averaged over recent fixes: one bad GPS sample must not flip
  // which carriageway we think this is.
  const heading = await store.stableHeading(conn.sid, m.heading ?? reporter.heading);

  const result = await hz.intake(
    { ...m, heading, sim: conn.role === 'sim', stale: staleReport },
    { ...reporter, sid: conn.sid }
  );

  if (result.suppressed) {
    console.log(JSON.stringify({ evt: 'suppressed', reason: result.reason, kind: m.kind, seen }));
    await send(event, connId, { type: 'hazardAck', accepted: false, reason: result.reason });
    return ok();
  }

  const { hazard, recipients } = result;

  // ---- alert first ----
  // One alert per hazard per bucket crossing, urgency only ever rising. Without
  // this every report on a hazard re-alerts everyone behind it.
  const fresh = await store.filterFreshAlerts(recipients, hazard.hazardId);
  // Language rides on the position record, which we already hold. Reading it
  // from DynamoDB per recipient put one database round trip per alerted
  // vehicle on the warning path.
  const frames = fresh.map(r => ({
    connId: r.connId, payload: hz.alertFrame(hazard, r, r.lang)
  }));
  const delivered = await sendMany(event, frames);

  // ---- persist after ----
  await ddb.putHazard(hazard);
  await send(event, connId, {
    type: 'hazardAck', accepted: true, hazardId: hazard.hazardId, alerted: delivered,
    // "accepted but nobody told" is the normal case on a quiet road or a
    // repeat report, and is indistinguishable from a failure without this.
    reason: delivered > 0 ? 'delivered'
      : recipients.length === 0 ? 'none_behind'
      : fresh.length === 0 ? 'already_warned'
      : 'delivery_failed',
    behind: recipients.length
  });

  console.log(JSON.stringify({
    evt: 'hazard', hazardId: hazard.hazardId, kind: hazard.kind,
    merged: !!result.merged, candidates: recipients.length,
    fresh: fresh.length, delivered
  }));
  return ok();
}

// A brake that follows an alert is a reaction, not a new hazard. It raises
// confidence in the hazard we already warned about.
async function onReaction(event, connId, conn, m) {
  if (m.hazardId && m.cell) await ddb.addReport(m.cell, m.hazardId, CONFIG.confidenceOnReaction);
  console.log(JSON.stringify({ evt: 'reaction', hazardId: m.hazardId }));
  return ok();
}

async function onAck(conn, m) {
  // deliberately unthrottled beyond the global guard: acks are small and
  // dropping them only costs us a latency sample.
  console.log(JSON.stringify({
    evt: 'ack', alertId: m.alertId, hazardId: m.hazardId,
    played: m.played !== false, latencyMs: m.playedAt ? Date.now() - m.playedAt : null
  }));
  return ok();
}

// --- simulator -------------------------------------------------------------
// The simulator drives many virtual vehicles over ONE connection. It sends the
// whole fleet each tick, so the backend keeps no state between ticks: no Redis
// write, no DynamoDB write, nothing to clean up, and no cost per virtual car.
async function onSimTick(event, connId, conn, m) {
  if (conn.role !== 'sim') {
    await send(event, connId, err('WRONG_ROLE', 'simTick requires role=sim'));
    return ok();
  }
  const t0 = Date.now();
  const vehicles = (m.vehicles || [])
    .filter(v => geo.validCoords(v.lat, v.lon))
    .map(v => ({
      connId: `sim:${v.vid}`, vid: v.vid, sid: `sim:${v.vid}`,
      lat: v.lat, lon: v.lon,
      heading: v.heading ?? null,
      speed: v.speed ?? 0,
      hasApp: v.hasApp !== false,
      vehicleClass: v.vehicleClass || 'car'
    }));

  // Mirror the fleet so the control room can see it. Separate store, so it
  // can never reach a real driver's alerts.
  if (vehicles.length) {
    // The cells a simulated run drives through are real places, so marking
    // them active makes the fog poller fetch genuine observations for the
    // corridor on screen instead of leaving the control room with nothing.
    const cells = new Set(vehicles.map(v => geo.cellOf(v.lat, v.lon)));
    await Promise.allSettled([
      store.mirrorSimFleet(m.runId || 'sim', vehicles),
      ...[...cells].slice(0, CONFIG.simFogCellsPerTick).map(c => store.markCellActive(c))
    ]).then(rs => rs.filter(r => r.status === 'rejected')
                    .forEach(r => console.error('simTick side effect', r.reason?.message)));
  }

  const byVid = new Map(vehicles.map(v => [v.vid, v]));
  const alerts = [];

  for (const h of (m.hazards || [])) {
    const src = byVid.get(h.vid);
    if (!src) continue;
    const base = CONFIG.baseConfidence[h.kind] ?? CONFIG.baseConfidence.manual;
    const hazard = {
      hazardId: `sim_${m.runId}_${h.vid}_${m.t}`,
      kind: h.kind,
      lat: src.lat, lon: src.lon, heading: src.heading,
      manualKind: h.manualKind,
      confidence: h.gpsConfirmed ? Math.min(1, base + CONFIG.confidenceGpsBonus) : base,
      reports: 1
    };
    for (const r of hz.recipientsFrom(vehicles, hazard, src)) {
      const { type, ...rest } = hz.alertFrame(hazard, r, conn.lang);
      alerts.push({ vid: r.vid, ...rest });
    }
  }

  // The simulator path had no logging at all, which made it impossible to tell
  // from the server whether a scenario ever arrived.
  if ((m.hazards || []).length) {
    console.log(JSON.stringify({
      evt: 'sim_hazard', runId: m.runId,
      kinds: (m.hazards || []).map(h => `${h.kind}${h.manualKind ? ':' + h.manualKind : ''}`),
      vehicles: vehicles.length,
      withApp: vehicles.filter(v => v.hasApp).length,
      alerts: alerts.length,
      ms: Date.now() - t0
    }));
  }

  // No reply for a quiet tick.
  if (alerts.length) {
    await send(event, connId, {
      type: 'simAlerts',
      runId: m.runId, t: m.t,
      serverLatencyMs: Date.now() - t0,
      alerts
    });
  }
  return ok();
}

// --- clearing --------------------------------------------------------------
// Three reasons a hazard stops applying to a vehicle: it is now behind them,
// traffic through it has resumed, or it expired. The first is per-vehicle, the
// other two are global to the hazard.
async function emitClears(event, connId, m, heading) {
  const alerted = await store.alertedHazards(connId);
  if (!alerted.length) return;

  // Ping path: Redis only. An empty road is the normal case and must stay
  // cheap; a cache miss here simply clears the alert, which is correct.
  const { hazards: active } = await store.hazardsInCells(geo.neighbourCells(m.lat, m.lon));
  const byId = new Map(active.map(h => [h.hazardId, h]));

  for (const hazardId of alerted) {
    const h = byId.get(hazardId);

    // Gone from the table, or TTL'd out.
    if (!h) {
      await store.forgetAlert(connId, hazardId);
      await send(event, connId, { type: 'clear', hazardId, reason: 'expired' });
      continue;
    }

    const dist = geo.distanceM(m.lat, m.lon, h.lat, h.lon);

    // Driven past it: record how fast, then stop warning this vehicle.
    if (!geo.isAhead(m.lat, m.lon, heading, h.lat, h.lon, CONFIG.aheadToleranceDeg)) {
      if (dist < CONFIG.alertRadiusM) await store.recordPassSpeed(hazardId, m.speed);
      await store.forgetAlert(connId, hazardId);
      await send(event, connId, { type: 'clear', hazardId, reason: 'passed' });
      continue;
    }

    // Enough vehicles have since driven through it at normal speed.
    if (await store.hasTrafficResumed(hazardId)) {
      await ddb.markCleared(h.cell, hazardId, 'passed');
      await store.forgetAlert(connId, hazardId);
      await send(event, connId, { type: 'clear', hazardId, reason: 'passed' });
    }
  }
}

// --- control room ----------------------------------------------------------
async function onSubscribe(event, connId, conn, m) {
  if (conn.role !== 'control') {
    await send(event, connId, err('WRONG_ROLE', 'subscribe requires role=control'));
    return ok();
  }
  if (!(await allow(event, connId, 'subscribe'))) return ok();

  const bbox = m.bbox;
  if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every(Number.isFinite)) {
    await send(event, connId, err('BAD_PAYLOAD', 'bbox must be [south, west, north, east]'));
    return ok();
  }
  const [s, w, n, e] = bbox;
  if (n <= s || e <= w) {
    await send(event, connId, err('BAD_PAYLOAD', 'bbox is inverted'));
    return ok();
  }
  if ((n - s) > CONFIG.controlBboxMaxDeg || (e - w) > CONFIG.controlBboxMaxDeg) {
    await send(event, connId, err('BBOX_TOO_LARGE',
      `bbox must be under ${CONFIG.controlBboxMaxDeg} degrees on each side`, true));
    return ok();
  }

  // One fleet frame per subscribe. The control client re-sends at whatever
  // interval it wants: EventBridge cannot push faster than once a minute, and
  // a live map needs seconds, so the client drives the cadence.
  await send(event, connId, await fleetFrame(bbox, m.includeSim === true));
  return ok();
}

async function fleetFrame(bbox, includeSim) {
  const [s, w, n, e] = bbox;
  const midLat = (s + n) / 2, midLon = (w + e) / 2;
  // Radius that covers the whole bbox from its centre.
  const radius = geo.distanceM(midLat, midLon, n, e);

  const [live, hazards, simulated, fogCells] = await Promise.all([
    store.vehiclesNear(midLat, midLon, radius),
    ddb.allActiveHazards(includeSim),
    includeSim ? store.simVehiclesNear(midLat, midLon, radius) : Promise.resolve([]),
    store.fogInBox(bbox).catch(e => { console.error('fogInBox', e.message); return []; })
  ]);
  const vehicles = [...live, ...simulated];

  const inBox = (lat, lon) => lat >= s && lat <= n && lon >= w && lon <= e;
  const p = CONFIG.fleetPositionPrecision;

  return {
    type: 'fleet',
    ts: Date.now(),
    // Rounded and stripped of any identifier: the control room sees traffic,
    // never a vehicle it can follow.
    vehicles: vehicles.filter(v => inBox(v.lat, v.lon)).map(v => ({
      lat: Number(v.lat.toFixed(p)),
      lon: Number(v.lon.toFixed(p)),
      heading: v.heading == null ? null : Math.round(v.heading),
      speed: Number(v.speed.toFixed(1)),
      sim: v.sim === true
    })),
    hazards: hazards.filter(h => inBox(h.lat, h.lon)).map(h => ({
      hazardId: h.hazardId, kind: h.kind, lat: h.lat, lon: h.lon,
      confidence: h.confidence, reports: h.reports,
      expiresAt: (h.ttl || 0) * 1000
    })),
    // Observed, not drawn: each entry is a real reading for a real cell.
    fog: fogCells,
    counts: {
      vehicles: vehicles.filter(v => inBox(v.lat, v.lon)).length,
      simulated: simulated.filter(v => inBox(v.lat, v.lon)).length,
      hazards: hazards.filter(h => inBox(h.lat, h.lon)).length,
      fogCells: fogCells.length
    }
  };
}

// --- weather ---------------------------------------------------------------

async function pushFogConfig(event, connId, cell) {
  const w = await store.getCellFog(cell);
  if (!w) return;
  await send(event, connId, {
    type: 'config',
    config: {
      ...clientConfig(w.fog),
      visibilityM: w.visibilityM,
      fogCategory: w.category,
      fogRisk: w.risk,
      observedAt: w.observedAt
    }
  });
}

/**
 * Scheduled sweep: read visibility for every cell carrying traffic, store it,
 * and tell the vehicles in each cell whose conditions changed.
 * One batched request covers all of them.
 */
async function runFogSweep(event) {
  const cells = await store.activeCells(CONFIG.fogPollCells);
  if (!cells.length) { console.log(JSON.stringify({ evt: 'fog_sweep', cells: 0 })); return ok(); }

  const points = cells.map(cell => ({ cell, ...store.cellCentre(cell) }));
  let rows;
  try {
    rows = await fog.fetchConditions(points);
  } catch (e) {
    // Weather being unavailable must never take the warning path down.
    console.error('fog sweep failed', e.message);
    return ok();
  }

  let foggy = 0, notified = 0;
  for (const row of rows) {
    const before = await store.getCellFog(row.cell);
    await store.setCellFog(row.cell, row);
    if (row.fog) foggy++;

    const changed = !before || before.fog !== row.fog
      || Math.abs((before.visibilityM ?? 1e6) - (row.visibilityM ?? 1e6)) > 200;
    if (!changed) continue;

    // Tell the vehicles actually in that cell.
    const centre = store.cellCentre(row.cell);
    const near = await store.vehiclesNear(centre.lat, centre.lon, 900);
    const payload = {
      type: 'config',
      config: {
        ...clientConfig(row.fog),
        visibilityM: row.visibilityM,
        fogCategory: row.category,
        fogRisk: row.risk,
        observedAt: row.observedAt
      }
    };
    notified += await sendMany(event, near.map(v => ({ connId: v.connId, payload })));
  }

  console.log(JSON.stringify({
    evt: 'fog_sweep', cells: cells.length, foggy, notified,
    worst: rows.reduce((m, r) => Math.min(m, r.visibilityM ?? 1e6), 1e6)
  }));
  return ok();
}

async function sendTraffic(event, connId, m, heading) {
  const near = await store.vehiclesNear(m.lat, m.lon, CONFIG.trafficRadiusM);
  const p = CONFIG.trafficPrecision;
  const ahead = [];
  for (const v of near) {
    if (v.connId === connId) continue;
    if (v.speed < CONFIG.trafficMinSpeedMs) continue;            // not a person at a halt
    if (!geo.sameDirection(v.heading, heading, CONFIG.headingToleranceDeg)) continue;
    const d = geo.distanceM(m.lat, m.lon, v.lat, v.lon);
    if (d > CONFIG.trafficRadiusM) continue;
    const inFront = geo.isAhead(m.lat, m.lon, heading, v.lat, v.lon, CONFIG.aheadToleranceDeg);
    ahead.push({
      lat: Number(v.lat.toFixed(p)),
      lon: Number(v.lon.toFixed(p)),
      heading: v.heading == null ? null : Math.round(v.heading / 5) * 5,
      speed: Math.round(v.speed),
      distanceM: Math.round(d),
      ahead: inFront,
      cls: v.vehicleClass || 'car'
    });
    if (ahead.length >= CONFIG.trafficMaxVehicles) break;
  }
  ahead.sort((a, b) => a.distanceM - b.distanceM);
  await send(event, connId, { type: 'traffic', ts: Date.now(), vehicles: ahead });
}
