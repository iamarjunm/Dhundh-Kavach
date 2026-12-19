"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type BoundingBox,
  type DistanceBucket,
  type FleetFrame,
  type HazardFrame,
  type HazardKind,
  type ManualKind,
  type PingFrame,
  type SimAlertsFrame,
  type SimTickFrame,
  buildWsUrl,
  generateUuidV4,
  isConnectedFrame,
  isErrorFrame,
  isFleetFrame,
  isPongFrame,
  isSimAlertsFrame,
} from "@dhundh-kavach/shared";
import {
  CONTROL_HEARTBEAT_INTERVAL_MS,
  DEFAULT_CONTROL_BBOX,
  clampBboxToLimit,
} from "@/components/map/config";
import type {
  MapConnectionStatus,
  MapEventLogEntry,
} from "@/components/map/types";
import { playClipAudio } from "@/components/simulator/audioPlayer";
import type {
  SimLogEntry,
  WsConnectionState,
} from "@/components/simulator/types";

export const SHARED_WSS_URL: string =
  process.env.NEXT_PUBLIC_WSS_URL || process.env.WSS_URL || "ws://localhost:8080";

const CONTROL_SID_KEY = "dk_control_sid_v1";
const SIM_SID_KEY = "dk_sim_sid_v1";
const MAX_LOGS = 40;
const BASE_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 15000;
const RATE_LIMIT_BACKOFF_MS = 30000;

const CORRIDOR_DEFAULT_LAT = 28.43217;
const CORRIDOR_DEFAULT_LON = 77.51234;
const CORRIDOR_DEFAULT_HEADING = 184;
const DEMO_HANDSHAKE_TIMEOUT_MS = 5000;
const DEMO_HAZARD_DELAY_MS = 80;
const DEMO_CLOSE_DELAY_MS = 450;
const EARTH_RADIUS_M = 6_371_000;

function getOrCreatePersistedSid(storageKey: string): string {
  if (typeof window === "undefined") {
    return generateUuidV4();
  }
  try {
    const existing = window.localStorage.getItem(storageKey);
    if (existing && existing.length > 0) return existing;
    const fresh = generateUuidV4();
    window.localStorage.setItem(storageKey, fresh);
    return fresh;
  } catch {
    return generateUuidV4();
  }
}

function jitteredDelayMs(attempt: number): number {
  const exp = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, attempt));
  const jitter = exp * 0.3 * Math.random();
  return Math.round(exp + jitter);
}

function projectPointAhead(
  latDeg: number,
  lonDeg: number,
  bearingDeg: number,
  distanceM: number
): { lat: number; lon: number } {
  const angularDist = distanceM / EARTH_RADIUS_M;
  const brng = (bearingDeg * Math.PI) / 180;
  const lat1 = (latDeg * Math.PI) / 180;
  const lon1 = (lonDeg * Math.PI) / 180;

  const sinLat2 =
    Math.sin(lat1) * Math.cos(angularDist) +
    Math.cos(lat1) * Math.sin(angularDist) * Math.cos(brng);
  const lat2 = Math.asin(Math.max(-1, Math.min(1, sinLat2)));
  const y = Math.sin(brng) * Math.sin(angularDist) * Math.cos(lat1);
  const x = Math.cos(angularDist) - Math.sin(lat1) * Math.sin(lat2);
  const lon2 = lon1 + Math.atan2(y, x);

  return {
    lat: Number(((lat2 * 180) / Math.PI).toFixed(5)),
    lon: Number(((lon2 * 180) / Math.PI).toFixed(5)),
  };
}

function resolveDemoClipKey(
  kind: HazardKind,
  distanceM: DistanceBucket,
  manualKind?: ManualKind
): string {
  if (kind === "manual") {
    if (manualKind === "accident") return `hz_crash_${distanceM}`;
    if (manualKind === "stopped") return `hz_stopped_${distanceM}`;
    return `hz_manual_${distanceM}`;
  }
  return `hz_${kind}_${distanceM}`;
}

function normalizeHeading(raw: number | null | undefined): number {
  if (raw === null || raw === undefined || !Number.isFinite(raw)) {
    return CORRIDOR_DEFAULT_HEADING;
  }
  return Number((((raw % 360) + 360) % 360).toFixed(1));
}

export interface DemoPhoneAlertParams {
  kind: HazardKind;
  manualKind?: ManualKind;
  distanceM: DistanceBucket;
}

export interface DemoPhoneAlertResult {
  ok: boolean;
  detail: string;
  targetUsed: "live_phone" | "corridor_default";
  clipKey: string;
}

type SimAlertsListener = (frame: SimAlertsFrame) => void;

export type TelemetryHealth = "live" | "stale" | "fallback" | "offline";

export interface WebSocketContextValue {
  wssUrl: string;
  // Control room (role=control)
  controlStatus: MapConnectionStatus;
  controlError: string | null;
  fleet: FleetFrame | null;
  lastFleetReceivedAt: number | null;
  fleetAgeSec: number | null;
  controlTelemetryHealth: TelemetryHealth;
  controlSignalBars: 0 | 1 | 2 | 3 | 4;
  controlLogs: MapEventLogEntry[];
  includeSim: boolean;
  setIncludeSim: (next: boolean) => void;
  updateBbox: (bbox: BoundingBox) => void;
  reconnectControl: () => void;
  // Simulator (role=sim)
  simStatus: WsConnectionState;
  simError: string | null;
  simSignalBars: 0 | 1 | 2 | 3 | 4;
  lastServerLatencyMs: number | null;
  simLogs: SimLogEntry[];
  sendSimTick: (tick: SimTickFrame) => boolean;
  subscribeSimAlerts: (listener: SimAlertsListener) => () => void;
  reconnectSim: () => void;
  // Demo Phone Voice Alert (temporary Protocol v1.2 role=driver session)
  sendDemoPhoneAlert: (
    params: DemoPhoneAlertParams
  ) => Promise<DemoPhoneAlertResult>;
  // Audio
  audioMuted: boolean;
  setAudioMuted: (muted: boolean) => void;
  playClip: (clipKey: string, clipUrl?: string) => void;
}

const WebSocketContext = createContext<WebSocketContextValue | null>(null);

export function WebSocketProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  // Control room state
  const [controlStatus, setControlStatus] =
    useState<MapConnectionStatus>("CONNECTING");
  const [controlError, setControlError] = useState<string | null>(null);
  const [fleet, setFleet] = useState<FleetFrame | null>(null);
  const [lastFleetReceivedAt, setLastFleetReceivedAt] = useState<number | null>(
    null
  );
  const [nowMs, setNowMs] = useState<number>(0);
  const [controlLogs, setControlLogs] = useState<MapEventLogEntry[]>([]);
  const [includeSim, setIncludeSimState] = useState<boolean>(false);

  // Simulator state
  const [simStatus, setSimStatus] = useState<WsConnectionState>("CONNECTING");
  const [simError, setSimError] = useState<string | null>(null);
  const [lastServerLatencyMs, setLastServerLatencyMs] = useState<number | null>(
    null
  );
  const [simLogs, setSimLogs] = useState<SimLogEntry[]>([]);

  // Audio state
  const [audioMuted, setAudioMuted] = useState<boolean>(false);
  const audioMutedRef = useRef<boolean>(false);
  audioMutedRef.current = audioMuted;

  // Latest fleet ref for stable demo alert anchor lookup
  const fleetRef = useRef<FleetFrame | null>(null);
  fleetRef.current = fleet;

  // Refs for role=control socket
  const controlWsRef = useRef<WebSocket | null>(null);
  const controlReadyRef = useRef<boolean>(false);
  const controlAttemptRef = useRef<number>(0);
  const controlTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const controlHelloTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const controlHbTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const controlFatalRef = useRef<boolean>(false);
  const bboxRef = useRef<BoundingBox>(DEFAULT_CONTROL_BBOX);
  const includeSimRef = useRef<boolean>(false);

  // Refs for role=sim socket
  const simWsRef = useRef<WebSocket | null>(null);
  const simReadyRef = useRef<boolean>(false);
  const simAttemptRef = useRef<number>(0);
  const simTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const simHelloTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const simFatalRef = useRef<boolean>(false);
  const simAlertListenersRef = useRef<Set<SimAlertsListener>>(new Set());

  const unmountedRef = useRef<boolean>(false);

  const appendControlLog = useCallback((entry: MapEventLogEntry) => {
    setControlLogs((prev) => [entry, ...prev].slice(0, MAX_LOGS));
  }, []);

  const appendSimLog = useCallback((entry: SimLogEntry) => {
    setSimLogs((prev) => [entry, ...prev].slice(0, MAX_LOGS));
  }, []);

  const sendControlSubscribe = useCallback((bbox: BoundingBox, simFlag: boolean) => {
    const ws = controlWsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !controlReadyRef.current) {
      return;
    }
    const clamped = clampBboxToLimit(bbox, 0.95);
    ws.send(
      JSON.stringify({
        type: "subscribe",
        bbox: clamped,
        intervalMs: 2000,
        includeSim: simFlag,
      })
    );
    appendControlLog({
      id: `sub-${Date.now()}`,
      direction: "OUT",
      eventType: "subscribe",
      title: "Subscribed viewport",
      summary: `includeSim=${simFlag} · [${clamped.map((n) => n.toFixed(2)).join(", ")}]`,
      timestamp: Date.now(),
    });
  }, [appendControlLog]);

  const connectControl = useCallback(() => {
    if (unmountedRef.current || controlFatalRef.current) return;

    if (controlTimerRef.current) {
      clearTimeout(controlTimerRef.current);
      controlTimerRef.current = null;
    }
    if (controlHelloTimerRef.current) {
      clearTimeout(controlHelloTimerRef.current);
      controlHelloTimerRef.current = null;
    }
    if (controlHbTimerRef.current) {
      clearInterval(controlHbTimerRef.current);
      controlHbTimerRef.current = null;
    }
    if (controlWsRef.current) {
      const old = controlWsRef.current;
      controlWsRef.current = null;
      old.onopen = null;
      old.onmessage = null;
      old.onerror = null;
      old.onclose = null;
      old.close();
    }

    controlReadyRef.current = false;
    setControlStatus(
      controlAttemptRef.current > 0 ? "RECONNECTING" : "CONNECTING"
    );

    const sid = getOrCreatePersistedSid(CONTROL_SID_KEY);
    const url = buildWsUrl({ baseUrl: SHARED_WSS_URL, sid, role: "control" });
    const ws = new WebSocket(url);
    controlWsRef.current = ws;

    ws.onopen = () => {
      if (controlHelloTimerRef.current) {
        clearTimeout(controlHelloTimerRef.current);
      }
      controlHelloTimerRef.current = setTimeout(() => {
        controlHelloTimerRef.current = null;
        if (
          !unmountedRef.current &&
          controlWsRef.current === ws &&
          !controlReadyRef.current &&
          ws.readyState === WebSocket.OPEN
        ) {
          ws.send(JSON.stringify({ type: "hello" }));
        }
      }, 1500);
    };

    ws.onmessage = (event) => {
      if (unmountedRef.current || controlWsRef.current !== ws) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(event.data));
      } catch {
        return;
      }

      if (isConnectedFrame(parsed)) {
        if (controlHelloTimerRef.current) {
          clearTimeout(controlHelloTimerRef.current);
          controlHelloTimerRef.current = null;
        }
        controlReadyRef.current = true;
        controlAttemptRef.current = 0;
        setControlError(null);
        setControlStatus("CONNECTED");
        appendControlLog({
          id: `ctrl-conn-${parsed.serverTime}`,
          direction: "IN",
          eventType: "connected",
          title: "Control handshake complete",
          summary: `pv=1 · fogMode=${parsed.config.fogMode}`,
          timestamp: parsed.serverTime,
        });
        sendControlSubscribe(bboxRef.current, includeSimRef.current);

        controlHbTimerRef.current = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "hb" }));
          }
        }, CONTROL_HEARTBEAT_INTERVAL_MS);
        return;
      }

      if (isFleetFrame(parsed)) {
        setFleet(parsed);
        setLastFleetReceivedAt(Date.now());
        return;
      }

      if (isPongFrame(parsed)) {
        appendControlLog({
          id: `ctrl-pong-${parsed.ts}`,
          direction: "IN",
          eventType: "pong",
          title: "Heartbeat acknowledged",
          summary: "Keep-alive pong received",
          timestamp: parsed.ts,
        });
        return;
      }

      if (isErrorFrame(parsed)) {
        const retrySuffix =
          parsed.code === "RATE_LIMITED" &&
          typeof parsed.retryAfterMs === "number"
            ? ` (retry in ${Math.ceil(parsed.retryAfterMs / 1000)}s)`
            : "";
        setControlError(`${parsed.code}: ${parsed.message}${retrySuffix}`);
        appendControlLog({
          id: `ctrl-err-${Date.now()}`,
          direction: "SYSTEM",
          eventType: "error",
          title: parsed.code,
          summary: `${parsed.message}${retrySuffix}`,
          timestamp: Date.now(),
        });
      }
    };

    ws.onclose = (event) => {
      if (unmountedRef.current || controlWsRef.current !== ws) return;
      controlWsRef.current = null;
      controlReadyRef.current = false;
      if (controlHelloTimerRef.current) {
        clearTimeout(controlHelloTimerRef.current);
        controlHelloTimerRef.current = null;
      }
      if (controlHbTimerRef.current) {
        clearInterval(controlHbTimerRef.current);
        controlHbTimerRef.current = null;
      }

      if (event.code === 4400) {
        controlFatalRef.current = true;
        setControlStatus("ERROR");
        setControlError("Protocol mismatch (4400) — check pv=1 and role");
        return;
      }
      if (event.code === 1000) {
        setControlStatus("OFFLINE");
        return;
      }

      setControlStatus("RECONNECTING");
      const delay =
        event.code === 4429
          ? RATE_LIMIT_BACKOFF_MS
          : jitteredDelayMs(controlAttemptRef.current);
      controlAttemptRef.current += 1;
      controlTimerRef.current = setTimeout(() => {
        controlTimerRef.current = null;
        connectControl();
      }, delay);
    };
  }, [appendControlLog, sendControlSubscribe]);

  const connectSim = useCallback(() => {
    if (unmountedRef.current || simFatalRef.current) return;

    if (simTimerRef.current) {
      clearTimeout(simTimerRef.current);
      simTimerRef.current = null;
    }
    if (simHelloTimerRef.current) {
      clearTimeout(simHelloTimerRef.current);
      simHelloTimerRef.current = null;
    }
    if (simWsRef.current) {
      const old = simWsRef.current;
      simWsRef.current = null;
      old.onopen = null;
      old.onmessage = null;
      old.onerror = null;
      old.onclose = null;
      old.close();
    }

    simReadyRef.current = false;
    setSimStatus(simAttemptRef.current > 0 ? "RECONNECTING" : "CONNECTING");

    const sid = getOrCreatePersistedSid(SIM_SID_KEY);
    const url = buildWsUrl({ baseUrl: SHARED_WSS_URL, sid, role: "sim" });
    const ws = new WebSocket(url);
    simWsRef.current = ws;

    ws.onopen = () => {
      if (simHelloTimerRef.current) {
        clearTimeout(simHelloTimerRef.current);
      }
      simHelloTimerRef.current = setTimeout(() => {
        simHelloTimerRef.current = null;
        if (
          !unmountedRef.current &&
          simWsRef.current === ws &&
          !simReadyRef.current &&
          ws.readyState === WebSocket.OPEN
        ) {
          ws.send(JSON.stringify({ type: "hello" }));
        }
      }, 1500);
    };

    ws.onmessage = (event) => {
      if (unmountedRef.current || simWsRef.current !== ws) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(event.data));
      } catch {
        return;
      }

      if (isConnectedFrame(parsed)) {
        if (simHelloTimerRef.current) {
          clearTimeout(simHelloTimerRef.current);
          simHelloTimerRef.current = null;
        }
        simReadyRef.current = true;
        simAttemptRef.current = 0;
        setSimError(null);
        setSimStatus("CONNECTED");
        appendSimLog({
          id: `sim-conn-${parsed.serverTime}`,
          timestamp: parsed.serverTime,
          title: "Simulator connected",
          summary: `pv=1 · alertRadius=${parsed.config.alertRadiusM}m`,
        });
        return;
      }

      if (isSimAlertsFrame(parsed)) {
        setLastServerLatencyMs(parsed.serverLatencyMs);
        appendSimLog({
          id: `sim-alerts-${parsed.runId}-${parsed.t}-${Date.now()}`,
          timestamp: Date.now(),
          title: `simAlerts (${parsed.alerts.length})`,
          summary: `${parsed.runId} · ${parsed.serverLatencyMs} ms backend decision`,
          urgency: parsed.alerts[0]?.urgency,
        });
        for (const listener of simAlertListenersRef.current) {
          listener(parsed);
        }
        return;
      }

      if (isErrorFrame(parsed)) {
        const retrySuffix =
          parsed.code === "RATE_LIMITED" &&
          typeof parsed.retryAfterMs === "number"
            ? ` (retry in ${Math.ceil(parsed.retryAfterMs / 1000)}s)`
            : "";
        setSimError(`${parsed.code}: ${parsed.message}${retrySuffix}`);
        appendSimLog({
          id: `sim-err-${Date.now()}`,
          timestamp: Date.now(),
          title: parsed.code,
          summary: `${parsed.message}${retrySuffix}`,
          urgency: "warning",
        });
      }
    };

    ws.onclose = (event) => {
      if (unmountedRef.current || simWsRef.current !== ws) return;
      simWsRef.current = null;
      simReadyRef.current = false;
      if (simHelloTimerRef.current) {
        clearTimeout(simHelloTimerRef.current);
        simHelloTimerRef.current = null;
      }

      if (event.code === 4400) {
        simFatalRef.current = true;
        setSimStatus("ERROR");
        setSimError("Protocol mismatch (4400) — check pv=1 and role");
        return;
      }
      if (event.code === 1000) {
        setSimStatus("OFFLINE");
        return;
      }

      setSimStatus("RECONNECTING");
      const delay =
        event.code === 4429
          ? RATE_LIMIT_BACKOFF_MS
          : jitteredDelayMs(simAttemptRef.current);
      simAttemptRef.current += 1;
      simTimerRef.current = setTimeout(() => {
        simTimerRef.current = null;
        connectSim();
      }, delay);
    };
  }, [appendSimLog]);

  useEffect(() => {
    unmountedRef.current = false;
    connectControl();
    connectSim();

    return () => {
      unmountedRef.current = true;
      if (controlTimerRef.current) clearTimeout(controlTimerRef.current);
      if (controlHelloTimerRef.current) clearTimeout(controlHelloTimerRef.current);
      if (controlHbTimerRef.current) clearInterval(controlHbTimerRef.current);
      if (simTimerRef.current) clearTimeout(simTimerRef.current);
      if (simHelloTimerRef.current) clearTimeout(simHelloTimerRef.current);
      controlWsRef.current?.close(1000);
      simWsRef.current?.close(1000);
      controlWsRef.current = null;
      simWsRef.current = null;
    };
  }, [connectControl, connectSim]);

  const updateBbox = useCallback(
    (bbox: BoundingBox) => {
      bboxRef.current = bbox;
      sendControlSubscribe(bbox, includeSimRef.current);
    },
    [sendControlSubscribe]
  );

  const setIncludeSim = useCallback(
    (next: boolean) => {
      includeSimRef.current = next;
      setIncludeSimState(next);
      sendControlSubscribe(bboxRef.current, next);
    },
    [sendControlSubscribe]
  );

  const reconnectControl = useCallback(() => {
    controlFatalRef.current = false;
    controlAttemptRef.current = 0;
    setControlError(null);
    connectControl();
  }, [connectControl]);

  const reconnectSim = useCallback(() => {
    simFatalRef.current = false;
    simAttemptRef.current = 0;
    setSimError(null);
    connectSim();
  }, [connectSim]);

  const sendSimTick = useCallback((tick: SimTickFrame): boolean => {
    const ws = simWsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !simReadyRef.current) {
      return false;
    }
    ws.send(JSON.stringify(tick));
    return true;
  }, []);

  const subscribeSimAlerts = useCallback((listener: SimAlertsListener) => {
    simAlertListenersRef.current.add(listener);
    return () => {
      simAlertListenersRef.current.delete(listener);
    };
  }, []);

  const sendDemoPhoneAlert = useCallback(
    async (params: DemoPhoneAlertParams): Promise<DemoPhoneAlertResult> => {
      const clipKey = resolveDemoClipKey(
        params.kind,
        params.distanceM,
        params.manualKind
      );
      const firstVehicle = fleetRef.current?.vehicles?.[0];
      const hasLiveVehicle = Boolean(
        firstVehicle &&
          Number.isFinite(firstVehicle.lat) &&
          Number.isFinite(firstVehicle.lon)
      );

      const targetUsed: "live_phone" | "corridor_default" = hasLiveVehicle
        ? "live_phone"
        : "corridor_default";
      const anchorLat =
        hasLiveVehicle && firstVehicle
          ? firstVehicle.lat
          : CORRIDOR_DEFAULT_LAT;
      const anchorLon =
        hasLiveVehicle && firstVehicle
          ? firstVehicle.lon
          : CORRIDOR_DEFAULT_LON;
      const anchorHeading =
        hasLiveVehicle && firstVehicle
          ? normalizeHeading(firstVehicle.heading)
          : CORRIDOR_DEFAULT_HEADING;

      const hazardCoords = projectPointAhead(
        anchorLat,
        anchorLon,
        anchorHeading,
        params.distanceM
      );

      return new Promise<DemoPhoneAlertResult>((resolve) => {
        let settled = false;
        let hazardSent = false;
        let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
        let hazardTimer: ReturnType<typeof setTimeout> | null = null;
        let closeTimer: ReturnType<typeof setTimeout> | null = null;
        let tempWs: WebSocket | null = null;

        const clearTimers = () => {
          if (handshakeTimer) {
            clearTimeout(handshakeTimer);
            handshakeTimer = null;
          }
          if (hazardTimer) {
            clearTimeout(hazardTimer);
            hazardTimer = null;
          }
          if (closeTimer) {
            clearTimeout(closeTimer);
            closeTimer = null;
          }
        };

        const finish = (ok: boolean, detail: string) => {
          if (settled) return;
          settled = true;
          clearTimers();

          if (tempWs) {
            const wsToClose = tempWs;
            tempWs = null;
            wsToClose.onopen = null;
            wsToClose.onmessage = null;
            wsToClose.onerror = null;
            wsToClose.onclose = null;
            if (
              wsToClose.readyState === WebSocket.OPEN ||
              wsToClose.readyState === WebSocket.CONNECTING
            ) {
              try {
                wsToClose.close(1000);
              } catch {
                // Ignore close race errors
              }
            }
          }

          if (!unmountedRef.current) {
            appendControlLog({
              id: `demo-alert-${Date.now()}`,
              direction: ok ? "OUT" : "SYSTEM",
              eventType: "demo_alert",
              title: ok
                ? `Demo voice alert sent (${clipKey})`
                : `Demo voice alert failed (${clipKey})`,
              summary: detail,
              timestamp: Date.now(),
            });
          }

          resolve({ ok, detail, targetUsed, clipKey });
        };

        const url = buildWsUrl({
          baseUrl: SHARED_WSS_URL,
          sid: generateUuidV4(),
          role: "driver",
          lang: "hi",
        });

        try {
          tempWs = new WebSocket(url);
        } catch (err) {
          const message =
            err instanceof Error ? err.message : "Could not open WebSocket";
          finish(false, message);
          return;
        }

        handshakeTimer = setTimeout(() => {
          finish(
            false,
            `Handshake timed out after ${DEMO_HANDSHAKE_TIMEOUT_MS / 1000}s — verify WebSocket server is reachable.`
          );
        }, DEMO_HANDSHAKE_TIMEOUT_MS);

        tempWs.onmessage = (event) => {
          if (settled) return;
          let parsed: unknown;
          try {
            parsed = JSON.parse(String(event.data));
          } catch {
            return;
          }

          if (isErrorFrame(parsed)) {
            finish(false, `${parsed.code}: ${parsed.message}`);
            return;
          }

          if (isConnectedFrame(parsed) && !hazardSent && tempWs) {
            if (handshakeTimer) {
              clearTimeout(handshakeTimer);
              handshakeTimer = null;
            }

            const ws = tempWs;
            if (ws.readyState !== WebSocket.OPEN) {
              finish(false, "Connection closed before position ping could send.");
              return;
            }

            const pingFrame: PingFrame = {
              type: "ping",
              seq: 0,
              lat: hazardCoords.lat,
              lon: hazardCoords.lon,
              heading: anchorHeading,
              speed: 0,
              acc: 5.0,
            };

            try {
              ws.send(JSON.stringify(pingFrame));
            } catch (err) {
              finish(
                false,
                err instanceof Error ? err.message : "Failed to send ping frame"
              );
              return;
            }

            hazardTimer = setTimeout(() => {
              if (settled) return;
              if (!tempWs || tempWs.readyState !== WebSocket.OPEN) {
                finish(
                  false,
                  "Connection closed before hazard frame could send."
                );
                return;
              }

              const hazardFrame: HazardFrame = {
                type: "hazard",
                clientEventId: generateUuidV4(),
                kind: params.kind,
                lat: hazardCoords.lat,
                lon: hazardCoords.lon,
                heading: anchorHeading,
                speed: 0,
                gpsConfirmed: params.kind !== "manual",
                ...(params.kind === "brake"
                  ? { peak: 7.4, durationMs: 650 }
                  : params.kind === "crash"
                    ? { peak: 42.0, durationMs: 500 }
                    : {}),
                ...(params.kind === "manual" && params.manualKind
                  ? { manualKind: params.manualKind }
                  : {}),
                detectedAt: Date.now(),
              };

              try {
                tempWs.send(JSON.stringify(hazardFrame));
                hazardSent = true;
              } catch (err) {
                finish(
                  false,
                  err instanceof Error
                    ? err.message
                    : "Failed to send hazard frame"
                );
                return;
              }

              const anchorLabel =
                targetUsed === "live_phone"
                  ? "live phone anchor"
                  : "Yamuna Expressway default";
              closeTimer = setTimeout(() => {
                finish(
                  true,
                  `Dispatched ${clipKey} ${params.distanceM}m ahead (${anchorLabel} · ${hazardCoords.lat}, ${hazardCoords.lon})`
                );
              }, DEMO_CLOSE_DELAY_MS);
            }, DEMO_HAZARD_DELAY_MS);
          }
        };

        tempWs.onerror = () => {
          if (!hazardSent) {
            finish(
              false,
              "Unable to reach WebSocket server for demo alert dispatch."
            );
          }
        };

        tempWs.onclose = (event) => {
          if (settled) return;
          if (event.code === 4400) {
            finish(false, "Protocol mismatch (4400) on driver handshake.");
            return;
          }
          if (!hazardSent) {
            finish(
              false,
              `Socket closed unexpectedly (${event.code}) before alert dispatch.`
            );
          }
        };
      });
    },
    [appendControlLog]
  );

  const playClip = useCallback((clipKey: string, clipUrl?: string) => {
    playClipAudio(clipKey, {
      muted: audioMutedRef.current,
      withSynthTone: true,
      clipUrl,
    });
  }, []);

  useEffect(() => {
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 2000);
    return () => clearInterval(id);
  }, []);

  const fleetAgeSec = useMemo<number | null>(
    () =>
      nowMs > 0 && lastFleetReceivedAt !== null
        ? Math.max(0, Math.floor((nowMs - lastFleetReceivedAt) / 1000))
        : null,
    [lastFleetReceivedAt, nowMs]
  );

  const controlTelemetryHealth = useMemo<TelemetryHealth>(() => {
    if (controlStatus === "OFFLINE" || controlStatus === "ERROR") {
      return "offline";
    }
    if (controlStatus === "CONNECTING" || controlStatus === "RECONNECTING") {
      return "fallback";
    }
    if (fleetAgeSec !== null && fleetAgeSec > 10) {
      return "stale";
    }
    return "live";
  }, [controlStatus, fleetAgeSec]);

  const controlSignalBars = useMemo<0 | 1 | 2 | 3 | 4>(() => {
    if (controlStatus === "OFFLINE" || controlStatus === "ERROR") return 0;
    if (controlStatus === "CONNECTING" || controlStatus === "RECONNECTING") {
      return 1;
    }
    if (fleetAgeSec !== null && fleetAgeSec > 10) return 2;
    if (fleetAgeSec !== null && fleetAgeSec <= 4) return 4;
    return 3;
  }, [controlStatus, fleetAgeSec]);

  const simSignalBars = useMemo<0 | 1 | 2 | 3 | 4>(() => {
    if (simStatus === "OFFLINE" || simStatus === "ERROR") return 0;
    if (simStatus === "CONNECTING" || simStatus === "RECONNECTING") return 1;
    if (lastServerLatencyMs !== null && lastServerLatencyMs >= 250) return 2;
    if (lastServerLatencyMs !== null && lastServerLatencyMs < 100) return 4;
    return 3;
  }, [lastServerLatencyMs, simStatus]);

  const value = useMemo<WebSocketContextValue>(
    () => ({
      wssUrl: SHARED_WSS_URL,
      controlStatus,
      controlError,
      fleet,
      lastFleetReceivedAt,
      fleetAgeSec,
      controlTelemetryHealth,
      controlSignalBars,
      controlLogs,
      includeSim,
      setIncludeSim,
      updateBbox,
      reconnectControl,
      simStatus,
      simError,
      simSignalBars,
      lastServerLatencyMs,
      simLogs,
      sendSimTick,
      subscribeSimAlerts,
      reconnectSim,
      sendDemoPhoneAlert,
      audioMuted,
      setAudioMuted,
      playClip,
    }),
    [
      audioMuted,
      controlError,
      controlLogs,
      controlSignalBars,
      controlStatus,
      controlTelemetryHealth,
      fleet,
      fleetAgeSec,
      includeSim,
      lastFleetReceivedAt,
      lastServerLatencyMs,
      playClip,
      reconnectControl,
      reconnectSim,
      sendDemoPhoneAlert,
      sendSimTick,
      setIncludeSim,
      simError,
      simLogs,
      simSignalBars,
      simStatus,
      subscribeSimAlerts,
      updateBbox,
    ]
  );

  return (
    <WebSocketContext.Provider value={value}>
      {children}
    </WebSocketContext.Provider>
  );
}

export function useWebSocket(): WebSocketContextValue {
  const ctx = useContext(WebSocketContext);
  if (!ctx) {
    throw new Error("useWebSocket must be used inside WebSocketProvider");
  }
  return ctx;
}
