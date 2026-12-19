"use strict";

const { randomBytes } = require("crypto");
const { WebSocketServer, WebSocket } = require("ws");

const PORT = Number(process.env.MOCK_WS_PORT || process.env.PORT || 8080);
const SIM_VISIBLE = process.env.SIM_VISIBLE === "true";

const serverConfig = {
  pingIntervalMs: 3000,
  pingDistanceM: 50,
  maxAccuracyM: 50,
  brakeThresholdMs2: 5.5,
  brakeMinDurationMs: 400,
  crashThresholdMs2: 39.0,
  stoppedSeconds: 20,
  alertRadiusM: 1000,
  headingToleranceDeg: 35,
  fogMode: false,
  visibilityM: null,
  voiceSet: "hi-v1",
};

const VALID_ROLES = new Set(["driver", "control", "sim"]);
const VALID_LANGS = new Set(["hi", "en"]);
const HAZARD_TTL_MS = 10 * 60 * 1000;

/** @type {Map<string, any>} */
const driverSessions = new Map();
/** @type {Map<string, any>} */
const activeHazards = new Map();
/** @type {Map<string, string>} clientEventId -> hazardId */
const eventToHazardId = new Map();
/** @type {Array<{ vid: string, lat: number, lon: number, heading: number, speed: number }>} */
let lastSimVehicles = [];
/** @type {Array<number>} timestamps of recent alert deliveries */
const recentAlertTimestamps = [];
/** @type {Set<any>} */
const clients = new Set();

function makeHexId(prefix) {
  return `${prefix}_${randomBytes(8).toString("hex")}`;
}

function sendJson(ws, frame) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(frame));
  }
}

function haversineM(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function bearingDeg(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const toDeg = (rad) => (rad * 180) / Math.PI;
  const y = Math.sin(toRad(lon2 - lon1)) * Math.cos(toRad(lat2));
  const x =
    Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
    Math.sin(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.cos(toRad(lon2 - lon1));
  return Number(((toDeg(Math.atan2(y, x)) + 360) % 360).toFixed(1));
}

function angularDiffDeg(a, b) {
  return Math.abs(((((a - b) % 360) + 540) % 360) - 180);
}

function getDistanceBucket(distanceM) {
  if (distanceM <= 200) return 150;
  if (distanceM <= 350) return 300;
  if (distanceM <= 550) return 500;
  if (distanceM <= 800) return 700;
  return 1000;
}

function getClipKey(kind, bucket, manualKind) {
  let family = kind;
  if (kind === "manual") {
    if (manualKind === "accident") family = "crash";
    else if (manualKind === "stopped") family = "stopped";
    else family = "manual";
  }
  return `hz_${family}_${bucket}`;
}

function getUrgency(distanceM, confidence, kind) {
  if (kind === "crash" || distanceM < 300) return "critical";
  if (confidence < 0.5 || distanceM > 700) return "advisory";
  return "warning";
}

function recordAlertMetric() {
  const now = Date.now();
  recentAlertTimestamps.push(now);
  while (recentAlertTimestamps.length > 0 && now - recentAlertTimestamps[0] > 60000) {
    recentAlertTimestamps.shift();
  }
}

function pruneExpiredHazards() {
  const now = Date.now();
  for (const [hazardId, hz] of activeHazards.entries()) {
    if (hz.expiresAt <= now) {
      activeHazards.delete(hazardId);
      for (const client of clients) {
        if (client.role === "driver") {
          sendJson(client.ws, {
            type: "clear",
            hazardId,
            reason: "expired",
          });
        }
      }
    }
  }
}

function buildHazardsSnapshotForSession(session) {
  const items = [];
  for (const hz of activeHazards.values()) {
    const dist = Math.round(
      haversineM(session.lat, session.lon, hz.lat, hz.lon)
    );
    if (dist <= Math.max(serverConfig.alertRadiusM, 2000)) {
      const item = {
        hazardId: hz.hazardId,
        kind: hz.kind,
        lat: hz.lat,
        lon: hz.lon,
        heading: hz.heading,
        distanceM: dist,
        confidence: hz.confidence,
        reports: hz.reports,
        expiresAt: hz.expiresAt,
      };
      if (hz.kind === "manual" && hz.manualKind) {
        item.manualKind = hz.manualKind;
      }
      items.push(item);
    }
  }

  let vehiclesAhead = 0;
  for (const other of driverSessions.values()) {
    if (other.sid === session.sid || other.lat === null) continue;
    const dist = haversineM(session.lat, session.lon, other.lat, other.lon);
    if (dist <= serverConfig.alertRadiusM) {
      vehiclesAhead += 1;
    }
  }

  return { type: "hazards", vehiclesAhead, items };
}

function buildFleetForControl(client) {
  const [south, west, north, east] = client.bbox;
  const vehicles = [];
  const hazards = [];

  for (const s of driverSessions.values()) {
    if (s.lat === null || s.lon === null) continue;
    if (s.lat >= south && s.lat <= north && s.lon >= west && s.lon <= east) {
      vehicles.push({
        lat: Number(s.lat.toFixed(4)),
        lon: Number(s.lon.toFixed(4)),
        heading: s.heading === null ? null : Math.round(s.heading),
        speed: Number(s.speed.toFixed(1)),
      });
    }
  }

  if (client.includeSim) {
    for (const v of lastSimVehicles) {
      if (v.lat >= south && v.lat <= north && v.lon >= west && v.lon <= east) {
        vehicles.push({
          lat: Number(v.lat.toFixed(4)),
          lon: Number(v.lon.toFixed(4)),
          heading: Math.round(v.heading),
          speed: Number(v.speed.toFixed(1)),
        });
      }
    }
  }

  for (const hz of activeHazards.values()) {
    if (hz.lat >= south && hz.lat <= north && hz.lon >= west && hz.lon <= east) {
      const entry = {
        hazardId: hz.hazardId,
        kind: hz.kind,
        lat: Number(hz.lat.toFixed(5)),
        lon: Number(hz.lon.toFixed(5)),
        confidence: hz.confidence,
        reports: hz.reports,
        expiresAt: hz.expiresAt,
      };
      if (hz.kind === "manual" && hz.manualKind) {
        entry.manualKind = hz.manualKind;
      }
      hazards.push(entry);
    }
  }

  const now = Date.now();
  while (recentAlertTimestamps.length > 0 && now - recentAlertTimestamps[0] > 60000) {
    recentAlertTimestamps.shift();
  }

  return {
    type: "fleet",
    ts: now,
    vehicles,
    hazards,
    counts: {
      vehicles: vehicles.length,
      hazards: hazards.length,
      alertsLast60s: recentAlertTimestamps.length,
    },
  };
}

function broadcastConfig(partial) {
  Object.assign(serverConfig, partial);
  const frame = { type: "config", config: partial };
  for (const client of clients) {
    if (client.role === "driver") {
      sendJson(client.ws, frame);
    }
  }
}

function pushHazardAlertsToDrivers(hz, reporterSid) {
  const driverClients = Array.from(clients).filter((c) => c.role === "driver");
  const hasOtherDrivers = driverClients.some((c) => c.sid !== reporterSid);

  for (const client of driverClients) {
    const session = driverSessions.get(client.sid);
    // In single-driver local dev, echo alert back to reporter so 1 phone can test end-to-end
    if (client.sid === reporterSid && hasOtherDrivers) continue;

    const rawDist =
      session && session.lat !== null && session.lon !== null
        ? Math.round(haversineM(session.lat, session.lon, hz.lat, hz.lon))
        : 412;
    const distanceM = rawDist > 10 ? Math.min(rawDist, 2000) : 412;
    const distanceBucket = getDistanceBucket(distanceM);
    const urgency = getUrgency(distanceM, hz.confidence, hz.kind);
    const clipKey = getClipKey(hz.kind, distanceBucket, hz.manualKind);
    const bearing =
      session && session.lat !== null && session.lon !== null && rawDist > 10
        ? bearingDeg(session.lat, session.lon, hz.lat, hz.lon)
        : hz.heading ?? 180;

    const alert = {
      type: "alert",
      alertId: makeHexId("al"),
      hazardId: hz.hazardId,
      kind: hz.kind,
      urgency,
      distanceM,
      distanceBucket,
      clipKey,
      bearingDeg: bearing,
      confidence: hz.confidence,
      reports: hz.reports,
      lat: hz.lat,
      lon: hz.lon,
      ts: Date.now(),
    };
    if (hz.kind === "manual" && hz.manualKind) {
      alert.manualKind = hz.manualKind;
    }

    recordAlertMetric();
    sendJson(client.ws, alert);
  }
}

const wss = new WebSocketServer({ port: PORT });

wss.on("listening", () => {
  console.log(
    `[mock-ws-v1] Listening on ws://localhost:${PORT} (pv=1, SIM_VISIBLE=${SIM_VISIBLE})`
  );
});

wss.on("connection", (ws, req) => {
  const reqUrl = new URL(req.url || "/", `http://localhost:${PORT}`);
  const sid = reqUrl.searchParams.get("sid");
  const role = reqUrl.searchParams.get("role");
  const lang = reqUrl.searchParams.get("lang") || "hi";
  const pv = reqUrl.searchParams.get("pv");

  if (!sid || !role || !VALID_ROLES.has(role) || pv !== "1") {
    console.warn(`[mock-ws-v1] Rejected handshake sid=${sid} role=${role} pv=${pv}`);
    ws.close(4400, "Bad or missing query parameter, wrong pv");
    return;
  }

  const client = {
    ws,
    sid,
    role,
    lang: VALID_LANGS.has(lang) ? lang : "hi",
    bbox: null,
    intervalMs: 2000,
    includeSim: false,
    fleetTimer: null,
  };
  clients.add(client);

  let session = driverSessions.get(sid);
  if (role === "driver") {
    if (!session) {
      session = {
        sid,
        lat: null,
        lon: null,
        heading: null,
        speed: 0,
        acc: 0,
        lastVehiclesAhead: -1,
      };
      driverSessions.set(sid, session);
    }
  }

  // Send authoritative connected frame before anything else
  sendJson(ws, {
    type: "connected",
    sid,
    serverTime: Date.now(),
    config: { ...serverConfig },
  });

  if (role === "driver" && session && session.lat !== null) {
    sendJson(ws, buildHazardsSnapshotForSession(session));
  }

  console.log(`[mock-ws-v1] Connected role=${role} sid=${sid.slice(0, 8)}...`);

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      sendJson(ws, {
        type: "error",
        code: "BAD_PAYLOAD",
        message: "Invalid JSON frame",
        retryable: false,
      });
      return;
    }

    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") {
      sendJson(ws, {
        type: "error",
        code: "BAD_PAYLOAD",
        message: "Missing type discriminator",
        retryable: false,
      });
      return;
    }

    pruneExpiredHazards();

    if (msg.type === "hb") {
      sendJson(ws, { type: "pong", ts: Date.now() });
      return;
    }

    if (msg.type === "config" && role === "driver") {
      if (msg.lang && VALID_LANGS.has(msg.lang)) {
        client.lang = msg.lang;
      }
      return;
    }

    if (msg.type === "ping") {
      if (role !== "driver") {
        sendJson(ws, {
          type: "error",
          code: "WRONG_ROLE",
          message: "ping is allowed only for driver role",
          retryable: false,
        });
        return;
      }
      if (
        typeof msg.lat !== "number" ||
        typeof msg.lon !== "number" ||
        typeof msg.speed !== "number" ||
        typeof msg.acc !== "number"
      ) {
        sendJson(ws, {
          type: "error",
          code: "BAD_PAYLOAD",
          message: "Malformed ping payload",
          retryable: false,
        });
        return;
      }
      if (msg.acc > serverConfig.maxAccuracyM) {
        sendJson(ws, {
          type: "error",
          code: "STALE_POSITION",
          message: "GPS accuracy exceeds maxAccuracyM",
          retryable: true,
        });
        return;
      }

      const s = driverSessions.get(sid);
      const isFirstPing = s.lat === null;
      s.lat = msg.lat;
      s.lon = msg.lon;
      if (typeof msg.heading === "number") {
        s.heading = msg.heading;
      }
      s.speed = msg.speed;
      s.acc = msg.acc;

      const snapshot = buildHazardsSnapshotForSession(s);
      if (isFirstPing || Math.abs(snapshot.vehiclesAhead - s.lastVehiclesAhead) > 2) {
        s.lastVehiclesAhead = snapshot.vehiclesAhead;
        sendJson(ws, snapshot);
      }
      return;
    }

    if (msg.type === "hazard") {
      if (role !== "driver") {
        sendJson(ws, {
          type: "error",
          code: "WRONG_ROLE",
          message: "hazard is allowed only for driver role",
          retryable: false,
        });
        return;
      }

      const s = driverSessions.get(sid);
      if (!s || s.lat === null) {
        sendJson(ws, {
          type: "error",
          code: "NO_POSITION",
          message: "Send a ping before reporting a hazard",
          retryable: true,
        });
        return;
      }

      if (msg.kind === "manual" && msg.manualKind === "fog") {
        console.log(`[mock-ws-v1] Fog signal from ${sid.slice(0, 8)}... -> fogMode=true`);
        broadcastConfig({
          fogMode: true,
          brakeThresholdMs2: 4.2,
          alertRadiusM: 1500,
          visibilityM: 45,
        });
        return;
      }

      const existingHazardId = eventToHazardId.get(msg.clientEventId);
      let hz;
      if (existingHazardId && activeHazards.has(existingHazardId)) {
        hz = activeHazards.get(existingHazardId);
        if (msg.gpsConfirmed && hz.confidence < 0.75) {
          hz.confidence = 0.75;
          hz.reports += 1;
        }
      } else {
        const hazardId = makeHexId("hz");
        const baseConfidence =
          msg.kind === "crash"
            ? 0.9
            : msg.kind === "stopped"
              ? 0.8
              : msg.kind === "manual"
                ? 0.6
                : msg.gpsConfirmed
                  ? 0.75
                  : 0.5;
        hz = {
          hazardId,
          kind: msg.kind,
          manualKind: msg.kind === "manual" ? msg.manualKind : undefined,
          lat: typeof msg.lat === "number" ? msg.lat : s.lat,
          lon: typeof msg.lon === "number" ? msg.lon : s.lon,
          heading: msg.heading !== null && typeof msg.heading === "number" ? msg.heading : s.heading,
          confidence: baseConfidence,
          reports: 1,
          expiresAt: Date.now() + HAZARD_TTL_MS,
        };
        activeHazards.set(hazardId, hz);
        if (typeof msg.clientEventId === "string") {
          eventToHazardId.set(msg.clientEventId, hazardId);
        }
      }

      console.log(
        `[mock-ws-v1] hazard kind=${hz.kind} id=${hz.hazardId} gpsConfirmed=${Boolean(msg.gpsConfirmed)} conf=${hz.confidence}`
      );
      pushHazardAlertsToDrivers(hz, sid);
      return;
    }

    if (msg.type === "ack") {
      console.log(
        `[mock-ws-v1] ack alertId=${msg.alertId} hazardId=${msg.hazardId} played=${msg.played !== false}`
      );
      return;
    }

    if (msg.type === "subscribe") {
      if (role !== "control") {
        sendJson(ws, {
          type: "error",
          code: "WRONG_ROLE",
          message: "subscribe is allowed only for control role",
          retryable: false,
        });
        return;
      }

      if (!Array.isArray(msg.bbox) || msg.bbox.length !== 4) {
        sendJson(ws, {
          type: "error",
          code: "BAD_PAYLOAD",
          message: "bbox must be [south, west, north, east]",
          retryable: false,
        });
        return;
      }

      const [south, west, north, east] = msg.bbox;
      if (north - south > 1.0 || east - west > 1.0) {
        sendJson(ws, {
          type: "error",
          code: "BBOX_TOO_LARGE",
          message: "Bounding box exceeds 1 degree limit",
          retryable: true,
        });
        return;
      }

      client.bbox = [south, west, north, east];
      client.intervalMs = Math.max(1000, Math.min(10000, Number(msg.intervalMs) || 2000));
      client.includeSim = Boolean(msg.includeSim);

      if (client.fleetTimer) {
        clearInterval(client.fleetTimer);
      }

      sendJson(ws, buildFleetForControl(client));
      client.fleetTimer = setInterval(() => {
        if (client.bbox) {
          sendJson(ws, buildFleetForControl(client));
        }
      }, client.intervalMs);
      return;
    }

    if (msg.type === "simTick") {
      if (role !== "sim") {
        sendJson(ws, {
          type: "error",
          code: "WRONG_ROLE",
          message: "simTick is allowed only for sim role",
          retryable: false,
        });
        return;
      }

      const startNs = process.hrtime.bigint();
      const vehicles = Array.isArray(msg.vehicles) ? msg.vehicles : [];
      lastSimVehicles = vehicles;
      const hazards = Array.isArray(msg.hazards) ? msg.hazards : [];
      if (hazards.length === 0) {
        return;
      }

      const byVid = new Map();
      for (const v of vehicles) {
        byVid.set(v.vid, v);
      }

      const alerts = [];
      for (const simHz of hazards) {
        const origin = byVid.get(simHz.vid);
        if (!origin) continue;
        const hazardId = makeHexId("hz");
        const confidence = simHz.kind === "crash" ? 0.9 : simHz.gpsConfirmed ? 0.75 : 0.5;

        if (SIM_VISIBLE) {
          const hzObj = {
            hazardId,
            kind: simHz.kind,
            manualKind: simHz.manualKind,
            lat: origin.lat,
            lon: origin.lon,
            heading: origin.heading,
            confidence,
            reports: 1,
            expiresAt: Date.now() + HAZARD_TTL_MS,
          };
          activeHazards.set(hazardId, hzObj);
          pushHazardAlertsToDrivers(hzObj, sid);
        }

        for (const v of vehicles) {
          if (v.vid === origin.vid) continue;
          const dist = Math.round(haversineM(v.lat, v.lon, origin.lat, origin.lon));
          if (
            typeof v.heading === "number" &&
            typeof origin.heading === "number" &&
            angularDiffDeg(v.heading, origin.heading) > serverConfig.headingToleranceDeg
          ) {
            continue;
          }
          const toOriginBearing = bearingDeg(v.lat, v.lon, origin.lat, origin.lon);
          if (
            dist > 2 &&
            typeof v.heading === "number" &&
            angularDiffDeg(v.heading, toOriginBearing) > 75
          ) {
            continue;
          }
          if (dist <= serverConfig.alertRadiusM) {
            const bucket = getDistanceBucket(dist);
            const entry = {
              vid: v.vid,
              alertId: makeHexId("al"),
              hazardId,
              kind: simHz.kind,
              urgency: getUrgency(dist, confidence, simHz.kind),
              distanceM: dist,
              distanceBucket: bucket,
              clipKey: getClipKey(simHz.kind, bucket, simHz.manualKind),
              confidence,
            };
            if (simHz.kind === "manual" && simHz.manualKind) {
              entry.manualKind = simHz.manualKind;
            }
            alerts.push(entry);
            recordAlertMetric();
          }
        }
      }

      if (alerts.length > 0) {
        const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
        sendJson(ws, {
          type: "simAlerts",
          runId: msg.runId,
          t: msg.t,
          serverLatencyMs: Math.max(1, Math.round(elapsedMs)),
          alerts,
        });
      }
      return;
    }

    sendJson(ws, {
      type: "error",
      code: "UNKNOWN_TYPE",
      message: `Unrecognised frame type: ${msg.type}`,
      retryable: false,
    });
  });

  ws.on("close", () => {
    if (client.fleetTimer) {
      clearInterval(client.fleetTimer);
      client.fleetTimer = null;
    }
    clients.delete(client);
    console.log(`[mock-ws-v1] Disconnected role=${role} sid=${sid.slice(0, 8)}...`);
  });
});

function shutdown(signal) {
  console.log(`[mock-ws-v1] Received ${signal}, shutting down...`);
  for (const client of clients) {
    if (client.fleetTimer) clearInterval(client.fleetTimer);
  }
  wss.close(() => process.exit(0));
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
