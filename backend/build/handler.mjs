// WebSocket routes for Dhundh Kavach.
// Critical path rule: alert first, persist after. The driver hears the warning
// while the database write is still in flight.

import { CONFIG, clientConfig } from './config.mjs';
import * as geo from './geo.mjs';
import * as store from './store.mjs';
import * as ddb from './ddb.mjs';
import * as hz from './hazard.mjs';
import { send, sendMany, err } from './send.mjs';

const ok = (statusCode = 200) => ({ statusCode });

export async function handler(event) {
  // Warming ping from EventBridge: keeps the container hot so a real alert
  // never pays a cold start (worth far more than any network tuning).
  if (event?.source === 'aws.events') {
    try { await store.redis().ping(); } catch {}
    return ok();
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

  await ddb.putConnection(connId, { sid, role, lang });

  // Newest connection per sid wins, so two tabs cannot split a phone's alerts.
  const stale = await ddb.claimSession(sid, connId);
  if (stale) {
    await send(event, connId, { type: 'noop' }); // ensure endpoint is warm
    await Promise.allSettled([store.removePosition(stale), ddb.deleteConnection(stale)]);
  }

  await send(event, connId, {
    type: 'connected',
    sid,
    serverTime: Date.now(),
    config: clientConfig(CONFIG.fogMode)
  });
  return ok();
}

async function onDisconnect(connId) {
  await Promise.allSettled([store.removePosition(connId), ddb.deleteConnection(connId)]);
  return ok();
}

async function onMessage(event, connId) {
  let msg;
  try { msg = JSON.parse(event.body || '{}'); }
  catch { await send(event, connId, err('BAD_PAYLOAD', 'not json')); return ok(); }

  const conn = await ddb.getConnection(connId);
  if (!conn) { await send(event, connId, err('INTERNAL', 'unknown connection', true)); return ok(); }

  switch (msg.type) {
    case 'ping':     return onPing(event, connId, conn, msg);
    case 'hazard':   return onHazard(event, connId, conn, msg);
    case 'reaction': return onReaction(event, connId, conn, msg);
    case 'ack':      return onAck(conn, msg);
    case 'hb':       await send(event, connId, { type: 'pong', ts: Date.now() }); return ok();
    default:
      await send(event, connId, err('UNKNOWN_TYPE', `unknown type ${msg.type}`));
      return ok();
  }
}

// --- ping ------------------------------------------------------------------

async function onPing(event, connId, conn, m) {
  if (conn.role !== 'driver') { await send(event, connId, err('WRONG_ROLE', 'ping is for drivers')); return ok(); }
  if (!Number.isFinite(m.lat) || !Number.isFinite(m.lon) || !Number.isFinite(m.speed)) {
    await send(event, connId, err('BAD_PAYLOAD', 'lat, lon and speed required')); return ok();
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
  await store.upsertPosition(connId, {
    sid: conn.sid, lat: m.lat, lon: m.lon, heading, speed: m.speed, cell
  });

  // Snapshot on entering a new cell, plus the cell ahead: at 80 km/h the
  // hazard that matters is already in the next cell.
  if (cell !== conn.cell) {
    await ddb.putConnection(connId, { sid: conn.sid, role: conn.role, lang: conn.lang });
    const hazards = await ddb.activeHazardsInCells(geo.neighbourCells(m.lat, m.lon));
    const ahead = hazards.filter(h =>
      geo.sameDirection(h.heading, heading, CONFIG.headingToleranceDeg) &&
      geo.isAhead(m.lat, m.lon, heading, h.lat, h.lon, 50)
    );
    const near = await store.vehiclesNear(m.lat, m.lon, CONFIG.alertRadiusM);
    await send(event, connId, {
      type: 'hazards',
      vehiclesAhead: near.filter(v =>
        v.connId !== connId &&
        geo.sameDirection(v.heading, heading, CONFIG.headingToleranceDeg) &&
        geo.isAhead(m.lat, m.lon, heading, v.lat, v.lon, 50)).length,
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
  if (!['brake', 'crash', 'stopped', 'manual'].includes(m.kind)) {
    await send(event, connId, err('BAD_PAYLOAD', 'bad kind')); return ok();
  }
  if (m.kind === 'manual' && !['accident','stopped','object','fog'].includes(m.manualKind)) {
    await send(event, connId, err('BAD_PAYLOAD', 'manualKind required for manual')); return ok();
  }

  const reporter = await store.getPosition(connId);
  if (!reporter) { await send(event, connId, err('NO_POSITION', 'send a ping first', true)); return ok(); }

  // Idempotency. A resend with the same id is the GPS-confirmation stage, not
  // a second event, so it may proceed but must not create a second hazard.
  const seen = await ddb.seenEvent(m.clientEventId);

  // Use a heading averaged over recent fixes: one bad GPS sample must not flip
  // which carriageway we think this is.
  const heading = await store.stableHeading(conn.sid, m.heading ?? reporter.heading);

  const result = await hz.intake(
    { ...m, heading, sim: conn.role === 'sim' },
    { ...reporter, sid: conn.sid }
  );

  if (result.suppressed) {
    console.log(JSON.stringify({ evt: 'suppressed', reason: result.reason, kind: m.kind, seen }));
    await send(event, connId, { type: 'hazardAck', accepted: false, reason: result.reason });
    return ok();
  }

  const { hazard, recipients } = result;

  // ---- alert first ----
  const frames = recipients.map(r => ({ connId: r.connId, payload: hz.alertFrame(hazard, r) }));
  const delivered = await sendMany(event, frames);

  // ---- persist after ----
  await ddb.putHazard(hazard);
  await send(event, connId, {
    type: 'hazardAck', accepted: true, hazardId: hazard.hazardId, alerted: delivered
  });

  console.log(JSON.stringify({
    evt: 'hazard', hazardId: hazard.hazardId, kind: hazard.kind,
    merged: !!result.merged, candidates: recipients.length, delivered
  }));
  return ok();
}

// A brake that follows an alert is a reaction, not a new hazard. It raises
// confidence in the hazard we already warned about.
async function onReaction(event, connId, conn, m) {
  if (m.hazardId && m.cell) await ddb.addReport(m.cell, m.hazardId, 0.05);
  console.log(JSON.stringify({ evt: 'reaction', hazardId: m.hazardId }));
  return ok();
}

async function onAck(conn, m) {
  console.log(JSON.stringify({
    evt: 'ack', alertId: m.alertId, hazardId: m.hazardId,
    played: m.played !== false, latencyMs: m.playedAt ? Date.now() - m.playedAt : null
  }));
  return ok();
}
