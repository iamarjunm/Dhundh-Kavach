"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const path = require("node:path");
const { WebSocket } = require("ws");

const PORT = Number(process.env.TEST_WS_PORT || 18083);
const WS_BASE_URL = `ws://127.0.0.1:${PORT}`;
const SERVER_PATH = path.join(__dirname, "mock-ws-server.js");
const TEST_TIMEOUT_MS = Number(process.env.TEST_TIMEOUT_MS || 15000);
const FRAME_TIMEOUT_MS = 5000;

// Protocol v1.1 scenario constants (Phone 2 is ~400m north of Phone 1 along heading 184°)
const PHONE1_POS = { lat: 28.43217, lon: 77.51234, heading: 184.0, speed: 23.6, acc: 5.0 };
const PHONE2_POS = { lat: 28.43576, lon: 77.51262, heading: 184.0, speed: 23.6, acc: 5.0 };
const CONTROL_BBOX = [28.32, 77.38, 28.56, 77.66]; // [south, west, north, east]

const results = [];

function recordPass(name, detail) {
  results.push({ status: "PASS", name, detail });
}

function recordFail(name, detail) {
  results.push({ status: "FAIL", name, detail });
}

function check(name, fn) {
  try {
    const detail = fn();
    recordPass(name, detail == null ? "ok" : String(detail));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    recordFail(name, message);
    throw err;
  }
}

function printSummaryTable() {
  const numWidth = 2;
  const statusWidth = 6;
  const nameWidth = Math.max(
    9,
    ...results.map((r) => r.name.length)
  );
  const detailWidth = Math.max(
    6,
    ...results.map((r) => r.detail.length)
  );

  const line = `+${"-".repeat(numWidth + 2)}+${"-".repeat(statusWidth + 2)}+${"-".repeat(nameWidth + 2)}+${"-".repeat(detailWidth + 2)}+`;
  const row = (num, status, name, detail) =>
    `| ${String(num).padEnd(numWidth)} | ${status.padEnd(statusWidth)} | ${name.padEnd(nameWidth)} | ${detail.padEnd(detailWidth)} |`;

  console.log("");
  console.log("Dhundh Kavach — Two-Phone Sim + Control Room (Protocol v1.1)");
  console.log(line);
  console.log(row("#", "Status", "Assertion", "Detail"));
  console.log(line);
  results.forEach((r, idx) => {
    console.log(row(idx + 1, r.status, r.name, r.detail));
  });
  console.log(line);
  const passed = results.filter((r) => r.status === "PASS").length;
  const failed = results.length - passed;
  console.log(`Summary: ${passed} passed, ${failed} failed (total ${results.length})`);
  console.log("");
}

function buildWsUrl({ sid, role, lang }) {
  const query = new URLSearchParams({ sid, role, pv: "1" });
  if (role === "driver") {
    query.set("lang", lang || "hi");
  }
  return `${WS_BASE_URL}?${query.toString()}`;
}

function spawnMockServer() {
  return new Promise((resolve, reject) => {
    const stdoutLines = [];
    const stderrLines = [];
    const logWaiters = [];
    let settled = false;

    const child = spawn(process.execPath, [SERVER_PATH], {
      env: { ...process.env, MOCK_WS_PORT: String(PORT) },
      stdio: ["ignore", "pipe", "pipe"],
    });

    function onStdoutLine(line) {
      stdoutLines.push(line);
      if (!settled && line.includes("Listening on")) {
        settled = true;
        clearTimeout(startupTimer);
        resolve(serverHandle);
      }
      for (let i = logWaiters.length - 1; i >= 0; i -= 1) {
        const waiter = logWaiters[i];
        if (waiter.predicate(line)) {
          clearTimeout(waiter.timer);
          logWaiters.splice(i, 1);
          waiter.resolve(line);
        }
      }
    }

    let stdoutBuf = "";
    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString();
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || "";
      for (const line of lines) {
        if (line.length > 0) onStdoutLine(line);
      }
    });

    let stderrBuf = "";
    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString();
      const lines = stderrBuf.split(/\r?\n/);
      stderrBuf = lines.pop() || "";
      for (const line of lines) {
        if (line.length > 0) stderrLines.push(line);
      }
    });

    child.once("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(startupTimer);
        reject(new Error(`Failed to spawn mock server: ${err.message}`));
      }
    });

    child.once("exit", (code, signal) => {
      if (!settled) {
        settled = true;
        clearTimeout(startupTimer);
        reject(
          new Error(
            `Mock server exited before listening (code=${code}, signal=${signal}): ${stderrLines.join(" | ")}`
          )
        );
      }
    });

    const startupTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGKILL");
        reject(new Error(`Timed out waiting for mock server on port ${PORT}`));
      }
    }, FRAME_TIMEOUT_MS);

    const serverHandle = {
      child,
      stdoutLines,
      stderrLines,
      waitForLog(predicate, label, timeoutMs = FRAME_TIMEOUT_MS) {
        const existing = stdoutLines.find(predicate);
        if (existing) return Promise.resolve(existing);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            const idx = logWaiters.findIndex((w) => w.timer === timer);
            if (idx !== -1) logWaiters.splice(idx, 1);
            rej(new Error(`Timed out waiting for server log: ${label}`));
          }, timeoutMs);
          logWaiters.push({ predicate, resolve: res, timer });
        });
      },
      stop() {
        return new Promise((res) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            res();
            return;
          }
          const forceTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill("SIGKILL");
            }
          }, 2000);
          child.once("exit", () => {
            clearTimeout(forceTimer);
            res();
          });
          child.kill("SIGTERM");
        });
      },
    };
  });
}

function createClient({ name, role, lang }) {
  const sid = randomUUID();
  const url = buildWsUrl({ sid, role, lang });
  const ws = new WebSocket(url);

  const queue = [];
  const waiters = [];
  const errors = [];
  const alerts = [];

  function dispatch(frame) {
    if (frame.type === "error") {
      errors.push(frame);
    }
    if (frame.type === "alert") {
      alerts.push(frame);
    }
    for (let i = 0; i < waiters.length; i += 1) {
      const waiter = waiters[i];
      if (waiter.predicate(frame)) {
        clearTimeout(waiter.timer);
        waiters.splice(i, 1);
        waiter.resolve(frame);
        return;
      }
    }
    queue.push(frame);
  }

  ws.on("message", (raw) => {
    let parsed;
    try {
      parsed = JSON.parse(raw.toString());
    } catch (err) {
      errors.push({ type: "error", code: "BAD_JSON", message: String(err) });
      return;
    }
    dispatch(parsed);
  });

  ws.on("error", (err) => {
    errors.push({ type: "error", code: "WS_ERROR", message: err.message });
  });

  const openPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${name}: timed out opening WebSocket`));
    }, FRAME_TIMEOUT_MS);
    ws.once("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`${name}: WebSocket error: ${err.message}`));
    });
  });

  return {
    name,
    sid,
    role,
    ws,
    errors,
    alerts,
    async waitOpen() {
      await openPromise;
    },
    send(frame) {
      assert.equal(ws.readyState, WebSocket.OPEN, `${name} socket must be OPEN to send ${frame.type}`);
      ws.send(JSON.stringify(frame));
    },
    waitFor(predicate, label, timeoutMs = FRAME_TIMEOUT_MS) {
      const existingIdx = queue.findIndex(predicate);
      if (existingIdx !== -1) {
        const [frame] = queue.splice(existingIdx, 1);
        return Promise.resolve(frame);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.timer === timer);
          if (idx !== -1) waiters.splice(idx, 1);
          reject(new Error(`${name}: timed out waiting for ${label}`));
        }, timeoutMs);
        waiters.push({ predicate, resolve, timer });
      });
    },
    close(code = 1000, reason = "test complete") {
      return new Promise((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) {
          resolve(1000);
          return;
        }
        const closeTimer = setTimeout(() => {
          ws.terminate();
          resolve(-1);
        }, 2000);
        ws.once("close", (actualCode) => {
          clearTimeout(closeTimer);
          resolve(actualCode);
        });
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(code, reason);
        }
      });
    },
  };
}

async function run() {
  let server = null;
  const clients = [];
  let globalTimer = null;

  const timeoutPromise = new Promise((_, reject) => {
    globalTimer = setTimeout(() => {
      reject(new Error(`Global test timeout exceeded (${TEST_TIMEOUT_MS}ms)`));
    }, TEST_TIMEOUT_MS);
  });

  const scenarioPromise = (async () => {
    // 0. Spawn mock WebSocket server on ephemeral test port
    server = await spawnMockServer();
    recordPass("Mock WS server spawned", `ws://127.0.0.1:${PORT}`);

    // 1. Phone 1 (Lead) connects and sends ping
    const phone1 = createClient({ name: "Phone1(Lead)", role: "driver", lang: "hi" });
    clients.push(phone1);
    await phone1.waitOpen();
    const p1Connected = await phone1.waitFor((f) => f.type === "connected", "connected frame");
    check("Phone 1 connected frame", () => {
      assert.equal(p1Connected.sid, phone1.sid);
      assert.equal(typeof p1Connected.serverTime, "number");
      assert.equal(p1Connected.config.fogMode, false);
      return `sid=${phone1.sid.slice(0, 8)}... fogMode=${p1Connected.config.fogMode}`;
    });

    phone1.send({
      type: "ping",
      seq: 1,
      lat: PHONE1_POS.lat,
      lon: PHONE1_POS.lon,
      heading: PHONE1_POS.heading,
      speed: PHONE1_POS.speed,
      acc: PHONE1_POS.acc,
      vehicleClass: "car",
    });
    const p1Hazards = await phone1.waitFor((f) => f.type === "hazards", "hazards snapshot");
    check("Phone 1 initial ping snapshot", () => {
      assert.equal(typeof p1Hazards.vehiclesAhead, "number");
      assert.ok(Array.isArray(p1Hazards.items));
      return `(${PHONE1_POS.lat}, ${PHONE1_POS.lon}) hdg=${PHONE1_POS.heading} spd=${PHONE1_POS.speed}m/s`;
    });

    // 2. Phone 2 (Trailing — ~400m behind) connects and sends ping
    const phone2 = createClient({ name: "Phone2(Trail)", role: "driver", lang: "hi" });
    clients.push(phone2);
    await phone2.waitOpen();
    const p2Connected = await phone2.waitFor((f) => f.type === "connected", "connected frame");
    check("Phone 2 connected frame", () => {
      assert.equal(p2Connected.sid, phone2.sid);
      assert.equal(typeof p2Connected.serverTime, "number");
      return `sid=${phone2.sid.slice(0, 8)}...`;
    });

    phone2.send({
      type: "ping",
      seq: 1,
      lat: PHONE2_POS.lat,
      lon: PHONE2_POS.lon,
      heading: PHONE2_POS.heading,
      speed: PHONE2_POS.speed,
      acc: PHONE2_POS.acc,
      vehicleClass: "truck",
    });
    const p2Hazards = await phone2.waitFor((f) => f.type === "hazards", "hazards snapshot");
    check("Phone 2 initial ping snapshot", () => {
      assert.equal(p2Hazards.vehiclesAhead, 1);
      return `vehiclesAhead=${p2Hazards.vehiclesAhead} (${PHONE2_POS.lat}, ${PHONE2_POS.lon})`;
    });

    // 2b. Protocol v1.2: 2nd ping triggers anonymous moving `traffic` frame
    phone2.send({
      type: "ping",
      seq: 2,
      lat: PHONE2_POS.lat,
      lon: PHONE2_POS.lon,
      heading: PHONE2_POS.heading,
      speed: PHONE2_POS.speed,
      acc: PHONE2_POS.acc,
      vehicleClass: "truck",
    });
    const p2Traffic = await phone2.waitFor((f) => f.type === "traffic", "traffic frame");
    check("Phone 2 v1.2 traffic frame (anonymous moving)", () => {
      assert.equal(p2Traffic.vehicles.length, 1);
      const tv = p2Traffic.vehicles[0];
      assert.equal(Object.prototype.hasOwnProperty.call(tv, "sid"), false);
      assert.equal(tv.ahead, true);
      assert.equal(tv.cls, "car");
      assert.ok(tv.distanceM >= 380 && tv.distanceM <= 420);
      return `count=1 dist=${tv.distanceM}m ahead=${tv.ahead} cls=${tv.cls}`;
    });

    // 2c. Protocol v1.2: hello -> connected & setLang -> langChanged
    phone2.send({ type: "hello" });
    const p2Hello = await phone2.waitFor((f) => f.type === "connected", "hello connected");
    check("v1.2 hello handshake nudge", () => {
      assert.equal(p2Hello.sid, phone2.sid);
      return `reactionWindowMs=${p2Hello.config.reactionWindowMs} trafficRadiusM=${p2Hello.config.trafficRadiusM}`;
    });

    phone2.send({ type: "setLang", lang: "en" });
    const p2Lang = await phone2.waitFor((f) => f.type === "langChanged", "langChanged");
    check("v1.2 setLang mid-drive without reconnect", () => {
      assert.equal(p2Lang.lang, "en");
      return `lang=${p2Lang.lang} voiceSet=${p2Lang.voiceSet}`;
    });
    // Switch back to Hindi for remaining alert tests
    phone2.send({ type: "setLang", lang: "hi" });
    await phone2.waitFor((f) => f.type === "langChanged", "langChanged hi");

    // 3. Control Room connects, subscribes to bbox, checks 2 anonymous vehicles with no sid
    const control = createClient({ name: "ControlRoom", role: "control" });
    clients.push(control);
    await control.waitOpen();
    const ctrlConnected = await control.waitFor((f) => f.type === "connected", "connected frame");
    check("Control Room connected frame", () => {
      assert.equal(ctrlConnected.sid, control.sid);
      return `sid=${control.sid.slice(0, 8)}...`;
    });

    control.send({
      type: "subscribe",
      bbox: CONTROL_BBOX,
      intervalMs: 2000,
    });
    const fleet = await control.waitFor((f) => f.type === "fleet", "fleet frame");
    check("Control Room fleet: 2 anonymous vehicles", () => {
      assert.equal(fleet.vehicles.length, 2, `Expected 2 vehicles, got ${fleet.vehicles.length}`);
      assert.equal(fleet.counts.vehicles, 2);
      for (const v of fleet.vehicles) {
        assert.equal(Object.prototype.hasOwnProperty.call(v, "sid"), false, "Vehicle must not expose sid");
        assert.equal(typeof v.lat, "number");
        assert.equal(typeof v.lon, "number");
        assert.equal(typeof v.speed, "number");
        assert.equal(v.heading === null || typeof v.heading === "number", true);
      }
      const serialized = JSON.stringify(fleet.vehicles);
      assert.equal(serialized.includes(phone1.sid), false, "Fleet must not leak Phone 1 sid");
      assert.equal(serialized.includes(phone2.sid), false, "Fleet must not leak Phone 2 sid");
      return `vehicles=${fleet.vehicles.length}, no sid leaked`;
    });

    // 4. Two-stage hard brake on Phone 1
    const brakeEventId = randomUUID();

    // Stage 1: gpsConfirmed: false
    phone1.send({
      type: "hazard",
      clientEventId: brakeEventId,
      kind: "brake",
      lat: PHONE1_POS.lat,
      lon: PHONE1_POS.lon,
      heading: PHONE1_POS.heading,
      speed: PHONE1_POS.speed,
      peak: 7.4,
      durationMs: 520,
      gpsConfirmed: false,
      detectedAt: Date.now(),
    });
    const brakeStage1 = await phone2.waitFor(
      (f) => f.type === "alert" && f.kind === "brake",
      "stage 1 brake alert"
    );
    const p1HazardAck = await phone1.waitFor(
      (f) => f.type === "hazardAck" && f.clientEventId === brakeEventId,
      "stage 1 hazardAck"
    );
    check("Hard brake Stage 1 alert on Phone 2 (v1.2 bucket 400)", () => {
      assert.ok(
        brakeStage1.distanceM >= 380 && brakeStage1.distanceM <= 420,
        `Expected distanceM ~400m, got ${brakeStage1.distanceM}`
      );
      assert.equal(brakeStage1.distanceBucket, 400);
      assert.equal(brakeStage1.confidence, 0.5);
      assert.equal(brakeStage1.clipKey, "hz_brake_400");
      assert.equal(brakeStage1.clipUrl, "/voice/hi/hz_brake_400.mp3");
      assert.equal(typeof brakeStage1.advisedSpeedKmh, "number");
      assert.equal(brakeStage1.reports, 1);
      return `id=${brakeStage1.hazardId} dist=${brakeStage1.distanceM}m bucket=${brakeStage1.distanceBucket} advised=${brakeStage1.advisedSpeedKmh}km/h`;
    });
    check("v1.2 hazardAck returned to Phone 1", () => {
      assert.equal(p1HazardAck.hazardId, brakeStage1.hazardId);
      assert.equal(p1HazardAck.alerted, 1);
      return `alerted=${p1HazardAck.alerted}`;
    });

    // Stage 2: gpsConfirmed: true, same clientEventId
    phone1.send({
      type: "hazard",
      clientEventId: brakeEventId,
      kind: "brake",
      lat: PHONE1_POS.lat,
      lon: PHONE1_POS.lon,
      heading: PHONE1_POS.heading,
      speed: 14.2,
      peak: 7.8,
      durationMs: 900,
      gpsConfirmed: true,
      detectedAt: Date.now(),
    });
    const brakeStage2 = await phone2.waitFor(
      (f) => f.type === "alert" && f.hazardId === brakeStage1.hazardId,
      "stage 2 escalated brake alert"
    );
    check("Hard brake Stage 2 escalation on Phone 2", () => {
      assert.equal(brakeStage2.hazardId, brakeStage1.hazardId);
      assert.equal(brakeStage2.confidence, 0.75);
      assert.equal(brakeStage2.distanceBucket, 400);
      assert.equal(brakeStage2.reports, 2);
      return `id=${brakeStage2.hazardId} conf=${brakeStage2.confidence} reports=${brakeStage2.reports}`;
    });

    // v1.2 reaction frame from Phone 2
    phone2.send({
      type: "reaction",
      hazardId: brakeStage2.hazardId,
      cell: "2843:7751",
    });
    const reactionLog = await server.waitForLog(
      (line) => line.includes("reaction ") && line.includes(brakeStage2.hazardId),
      "server reaction log"
    );
    check("v1.2 reaction frame processed by server", () => {
      assert.ok(reactionLog.includes("reports=3"));
      return `hazardId=${brakeStage2.hazardId} reports=3`;
    });

    // Phone 2 sends ack (played: true)
    phone2.send({
      type: "ack",
      alertId: brakeStage2.alertId,
      hazardId: brakeStage2.hazardId,
      playedAt: Date.now(),
      played: true,
    });
    const ackLogLine = await server.waitForLog(
      (line) =>
        line.includes("ack ") &&
        line.includes(`alertId=${brakeStage2.alertId}`) &&
        line.includes(`hazardId=${brakeStage2.hazardId}`) &&
        line.includes("played=true"),
      "server ack log"
    );
    check("Phone 2 ack received by server", () => {
      assert.ok(ackLogLine.includes("played=true"));
      return `alertId=${brakeStage2.alertId} played=true`;
    });

    // 5. Thick Fog crowd signal on Phone 1 -> config update with fogMode: true on both phones
    phone1.send({
      type: "hazard",
      clientEventId: randomUUID(),
      kind: "manual",
      manualKind: "fog",
      lat: PHONE1_POS.lat,
      lon: PHONE1_POS.lon,
      heading: PHONE1_POS.heading,
      speed: PHONE1_POS.speed,
      gpsConfirmed: true,
      detectedAt: Date.now(),
    });
    const [p1Config, p2Config] = await Promise.all([
      phone1.waitFor((f) => f.type === "config", "Phone 1 fog config"),
      phone2.waitFor((f) => f.type === "config", "Phone 2 fog config"),
    ]);
    check("Fog crowd signal -> Phone 1 config fogMode=true", () => {
      assert.equal(p1Config.config.fogMode, true);
      return `fogMode=${p1Config.config.fogMode} radius=${p1Config.config.alertRadiusM}m brakeThr=${p1Config.config.brakeThresholdMs2}`;
    });
    check("Fog crowd signal -> Phone 2 config fogMode=true", () => {
      assert.equal(p2Config.config.fogMode, true);
      return `fogMode=${p2Config.config.fogMode} radius=${p2Config.config.alertRadiusM}m brakeThr=${p2Config.config.brakeThresholdMs2}`;
    });

    // 6. Stopped vehicle on Phone 1 -> Phone 2 receives stopped alert with hz_stopped_* clipKey
    phone1.send({
      type: "hazard",
      clientEventId: randomUUID(),
      kind: "stopped",
      lat: PHONE1_POS.lat,
      lon: PHONE1_POS.lon,
      heading: PHONE1_POS.heading,
      speed: 0,
      gpsConfirmed: true,
      detectedAt: Date.now(),
    });
    const stoppedAlert = await phone2.waitFor(
      (f) => f.type === "alert" && f.kind === "stopped",
      "stopped vehicle alert"
    );
    check("Stopped vehicle alert on Phone 2", () => {
      assert.equal(stoppedAlert.kind, "stopped");
      assert.ok(
        typeof stoppedAlert.clipKey === "string" && stoppedAlert.clipKey.startsWith("hz_stopped_"),
        `Expected clipKey starting with hz_stopped_, got ${stoppedAlert.clipKey}`
      );
      assert.equal(stoppedAlert.confidence, 0.8);
      return `id=${stoppedAlert.hazardId} clipKey=${stoppedAlert.clipKey} conf=${stoppedAlert.confidence}`;
    });

    // Sanity check: Phone 1 received no echoed hazard alerts & no client got error frames
    check("No echoed alerts to reporter (Phone 1)", () => {
      assert.equal(phone1.alerts.length, 0, `Expected 0 alerts on Phone 1, got ${phone1.alerts.length}`);
      return "phone1.alerts=0";
    });
    check("Zero protocol error frames across clients", () => {
      const allErrors = clients.flatMap((c) => c.errors.map((e) => `${c.name}:${e.code}`));
      assert.deepEqual(allErrors, []);
      return "errors=0";
    });
  })();

  // Prevent unhandled rejection if global timeout wins the race while scenario is still unwinding
  scenarioPromise.catch(() => {});

  let failed = false;
  try {
    await Promise.race([scenarioPromise, timeoutPromise]);
  } catch (err) {
    failed = true;
    const message = err instanceof Error ? err.message : String(err);
    if (!results.some((r) => r.status === "FAIL")) {
      recordFail("Scenario execution", message);
    }
    console.error(`\n[test-two-phone-sim] FAILED: ${message}`);
    if (server && server.stderrLines.length > 0) {
      console.error("[mock-ws-v1 stderr]", server.stderrLines.join("\n"));
    }
  } finally {
    if (globalTimer) clearTimeout(globalTimer);
    const closeCodes = await Promise.all(clients.map((c) => c.close(1000, "test complete")));
    if (clients.length > 0 && !failed) {
      try {
        check("Clean WebSocket close (code 1000)", () => {
          assert.ok(
            closeCodes.every((code) => code === 1000),
            `Expected all close codes 1000, got [${closeCodes.join(", ")}]`
          );
          return `codes=[${closeCodes.join(", ")}]`;
        });
      } catch (err) {
        failed = true;
        const message = err instanceof Error ? err.message : String(err);
        console.error(`\n[test-two-phone-sim] FAILED: ${message}`);
      }
    }
    if (server) {
      await server.stop();
    }
  }

  printSummaryTable();
  process.exit(failed ? 1 : 0);
}

run();
