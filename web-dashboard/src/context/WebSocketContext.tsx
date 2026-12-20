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
  type DriverLanguage,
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
  isHazardAckFrame,
  isPongFrame,
  isSimAlertsFrame,
} from "@dhundh-kavach/shared";
import {
  CONTROL_SUBSCRIBE_INTERVAL_MS,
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

export const SHARED_WSS_URL: string = (
  process.env.NEXT_PUBLIC_WSS_URL || process.env.WSS_URL || ""
).trim();

const CONTROL_SID_KEY = "dk_control_sid_v1";
const SIM_SID_KEY = "dk_sim_sid_v1";
const MAX_LOGS = 40;
const BASE_BACKOFF_MS = 750;
const MAX_BACKOFF_MS = 10000;
const RATE_LIMIT_BACKOFF_MS = 30000;
const WS_HEARTBEAT_INTERVAL_MS = 45000;
const WS_PONG_TIMEOUT_MS = 10000;
const WS_HELLO_NUDGE_MS = 1500;

const CORRIDOR_DEFAULT_LAT = 28.43217;
const CORRIDOR_DEFAULT_LON = 77.51234;
const CORRIDOR_DEFAULT_HEADING = 184;
const DEMO_HANDSHAKE_TIMEOUT_MS = 5000;
const DEMO_HAZARD_DELAY_MS = 80;
const DEMO_ACK_WAIT_MS = 2500;
const DEMO_HELLO_NUDGE_MS = 1000;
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
  /** Language the backend resolves alert audio and wording in. */
  driverLang: DriverLanguage;
  setDriverLang: (next: DriverLanguage) => void;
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
  // Demo Phone Voice Alert (temporary Protocol v1.1 role=driver session)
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
  const [driverLang, setDriverLangState] = useState<DriverLanguage>("hi");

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
  const controlPongTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const controlSubTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const controlFatalRef = useRef<boolean>(false);
  const bboxRef = useRef<BoundingBox>(DEFAULT_CONTROL_BBOX);
  const includeSimRef = useRef<boolean>(false);
  const driverLangRef = useRef<DriverLanguage>("hi");

  // Refs for role=sim socket
  const simWsRef = useRef<WebSocket | null>(null);
  const simReadyRef = useRef<boolean>(false);
  const simAttemptRef = useRef<number>(0);
  const simTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const simHelloTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const simHbTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const simPongTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const simFatalRef = useRef<boolean>(false);
  const simAlertListenersRef = useRef<Set<SimAlertsListener>>(new Set());

  const unmountedRef = useRef<boolean>(false);

  const appendControlLog = useCallback((entry: MapEventLogEntry) => {
    setControlLogs((prev) => [entry, ...prev].slice(0, MAX_LOGS));
  }, []);

  const appendSimLog = useCallback((entry: SimLogEntry) => {
    setSimLogs((prev) => [entry, ...prev].slice(0, MAX_LOGS));
  }, []);

  const sendControlSubscribe = useCallback(
    (bbox: BoundingBox, logIt = true) => {
      const ws = controlWsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN || !controlReadyRef.current) {
        return;
      }
      const clamped = clampBboxToLimit(bbox, 0.95);
      ws.send(
        JSON.stringify({
          type: "subscribe",
          bbox: clamped,
          intervalMs: CONTROL_SUBSCRIBE_INTERVAL_MS,
          includeSim: false,
        })
      );
      if (logIt) {
        appendControlLog({
          id: `sub-${Date.now()}`,
          direction: "OUT",
          eventType: "subscribe",
          title: "Subscribed viewport",
          summary: `live fleet · [${clamped.map((n) => n.toFixed(2)).join(", ")}]`,
          timestamp: Date.now(),
        });
      }
    },
    [appendControlLog]
  );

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
    if (controlPongTimerRef.current) {
      clearTimeout(controlPongTimerRef.current);
      controlPongTimerRef.current = null;
    }
    if (controlSubTimerRef.current) {
      clearInterval(controlSubTimerRef.current);
      controlSubTimerRef.current = null;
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
    if (!SHARED_WSS_URL) {
      setControlStatus("ERROR");
      setControlError("NEXT_PUBLIC_WSS_URL is not configured.");
      appendControlLog({
        id: `ctl-cfg-${Date.now()}`,
        direction: "SYSTEM",
        eventType: "config",
        title: "WebSocket URL not configured",
        summary: "Set NEXT_PUBLIC_WSS_URL in web-dashboard/.env.local and restart.",
        timestamp: Date.now(),
      });
      return;
    }

    setControlStatus(
      controlAttemptRef.current > 0 ? "RECONNECTING" : "CONNECTING"
    );

    const sid = getOrCreatePersistedSid(CONTROL_SID_KEY);
    const url = buildWsUrl({ baseUrl: SHARED_WSS_URL, sid, role: "control" });
    const ws = new WebSocket(url);
    controlWsRef.current = ws;

    ws.onopen = () => {
      if (unmountedRef.current || controlWsRef.current !== ws) return;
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
          try {
            ws.send(JSON.stringify({ type: "hello" }));
          } catch {
            // ignore transient send error
          }
        }
      }, WS_HELLO_NUDGE_MS);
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
        sendControlSubscribe(bboxRef.current, true);

        controlSubTimerRef.current = setInterval(() => {
          sendControlSubscribe(bboxRef.current, false);
        }, CONTROL_SUBSCRIBE_INTERVAL_MS);

        controlHbTimerRef.current = setInterval(() => {
          if (ws.readyState !== WebSocket.OPEN) return;
          try {
            ws.send(JSON.stringify({ type: "hb" }));
          } catch {
            return;
          }
          if (controlPongTimerRef.current) {
            clearTimeout(controlPongTimerRef.current);
          }
          controlPongTimerRef.current = setTimeout(() => {
            controlPongTimerRef.current = null;
            if (controlWsRef.current === ws) {
              try {
                ws.close();
              } catch {
                // ignore zombie close error
              }
            }
          }, WS_PONG_TIMEOUT_MS);
        }, WS_HEARTBEAT_INTERVAL_MS);
        return;
      }

      if (isFleetFrame(parsed)) {
        setFleet(parsed);
        setLastFleetReceivedAt(Date.now());
        return;
      }

      if (isPongFrame(parsed)) {
        if (controlPongTimerRef.current) {
          clearTimeout(controlPongTimerRef.current);
          controlPongTimerRef.current = null;
        }
        return;
      }

      if (isErrorFrame(parsed)) {
        setControlError(`${parsed.code}: ${parsed.message}`);
        appendControlLog({
          id: `ctrl-err-${Date.now()}`,
          direction: "SYSTEM",
          eventType: "error",
          title: parsed.code,
          summary: parsed.message,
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
      if (controlPongTimerRef.current) {
        clearTimeout(controlPongTimerRef.current);
        controlPongTimerRef.current = null;
      }
      if (controlSubTimerRef.current) {
        clearInterval(controlSubTimerRef.current);
        controlSubTimerRef.current = null;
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
    if (simHbTimerRef.current) {
      clearInterval(simHbTimerRef.current);
      simHbTimerRef.current = null;
    }
    if (simPongTimerRef.current) {
      clearTimeout(simPongTimerRef.current);
      simPongTimerRef.current = null;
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
    if (!SHARED_WSS_URL) {
      setSimStatus("ERROR");
      setSimError("NEXT_PUBLIC_WSS_URL is not configured.");
      appendSimLog({
        id: `sim-cfg-${Date.now()}`,
        timestamp: Date.now(),
        title: "WebSocket URL not configured",
        summary: "Set NEXT_PUBLIC_WSS_URL in web-dashboard/.env.local and restart.",
      });
      return;
    }

    setSimStatus(simAttemptRef.current > 0 ? "RECONNECTING" : "CONNECTING");

    const sid = getOrCreatePersistedSid(SIM_SID_KEY);
    const url = buildWsUrl({ baseUrl: SHARED_WSS_URL, sid, role: "sim" });
    const ws = new WebSocket(url);
    simWsRef.current = ws;

    ws.onopen = () => {
      if (unmountedRef.current || simWsRef.current !== ws) return;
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
          try {
            ws.send(JSON.stringify({ type: "hello" }));
          } catch {
            // ignore transient send error
          }
        }
      }, WS_HELLO_NUDGE_MS);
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
        if (driverLangRef.current !== "hi") {
          // A reconnect starts at the default, so restate the choice.
          try {
            ws.send(JSON.stringify({ type: "setLang", lang: driverLangRef.current }));
          } catch {
            // Nothing to do; the UI still shows the chosen language.
          }
        }
        simAttemptRef.current = 0;
        setSimError(null);
        setSimStatus("CONNECTED");
        appendSimLog({
          id: `sim-conn-${parsed.serverTime}`,
          timestamp: parsed.serverTime,
          title: "Simulator connected",
          summary: `pv=1 · alertRadius=${parsed.config.alertRadiusM}m`,
        });

        simHbTimerRef.current = setInterval(() => {
          if (ws.readyState !== WebSocket.OPEN) return;
          try {
            ws.send(JSON.stringify({ type: "hb" }));
          } catch {
            return;
          }
          if (simPongTimerRef.current) {
            clearTimeout(simPongTimerRef.current);
          }
          simPongTimerRef.current = setTimeout(() => {
            simPongTimerRef.current = null;
            if (simWsRef.current === ws) {
              try {
                ws.close();
              } catch {
                // ignore zombie close error
              }
            }
          }, WS_PONG_TIMEOUT_MS);
        }, WS_HEARTBEAT_INTERVAL_MS);
        return;
      }

      if (isPongFrame(parsed)) {
        if (simPongTimerRef.current) {
          clearTimeout(simPongTimerRef.current);
          simPongTimerRef.current = null;
        }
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
        setSimError(`${parsed.code}: ${parsed.message}`);
        appendSimLog({
          id: `sim-err-${Date.now()}`,
          timestamp: Date.now(),
          title: parsed.code,
          summary: parsed.message,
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
      if (simHbTimerRef.current) {
        clearInterval(simHbTimerRef.current);
        simHbTimerRef.current = null;
      }
      if (simPongTimerRef.current) {
        clearTimeout(simPongTimerRef.current);
        simPongTimerRef.current = null;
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

    const ensureSocketsAlive = () => {
      if (unmountedRef.current) return;
      if (
        !controlFatalRef.current &&
        (!controlWsRef.current ||
          controlWsRef.current.readyState === WebSocket.CLOSED)
      ) {
        controlAttemptRef.current = 0;
        connectControl();
      }
      if (
        !simFatalRef.current &&
        (!simWsRef.current || simWsRef.current.readyState === WebSocket.CLOSED)
      ) {
        simAttemptRef.current = 0;
        connectSim();
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        ensureSocketsAlive();
      }
    };

    window.addEventListener("online", ensureSocketsAlive);
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      unmountedRef.current = true;
      window.removeEventListener("online", ensureSocketsAlive);
      document.removeEventListener("visibilitychange", handleVisibility);
      if (controlTimerRef.current) clearTimeout(controlTimerRef.current);
      if (controlHelloTimerRef.current) clearTimeout(controlHelloTimerRef.current);
      if (controlHbTimerRef.current) clearInterval(controlHbTimerRef.current);
      if (controlPongTimerRef.current) clearTimeout(controlPongTimerRef.current);
      if (controlSubTimerRef.current) clearInterval(controlSubTimerRef.current);
      if (simTimerRef.current) clearTimeout(simTimerRef.current);
      if (simHelloTimerRef.current) clearTimeout(simHelloTimerRef.current);
      if (simHbTimerRef.current) clearInterval(simHbTimerRef.current);
      if (simPongTimerRef.current) clearTimeout(simPongTimerRef.current);
      controlWsRef.current?.close(1000);
      simWsRef.current?.close(1000);
      controlWsRef.current = null;
      simWsRef.current = null;
    };
  }, [connectControl, connectSim]);

  const updateBbox = useCallback(
    (bbox: BoundingBox) => {
      bboxRef.current = bbox;
      sendControlSubscribe(bbox, false);
    },
    [sendControlSubscribe]
  );

  const setIncludeSim = useCallback(
    (next: boolean) => {
      void next;
      includeSimRef.current = false;
      setIncludeSimState(false);
    },
    []
  );

  // The backend holds the language per connection and resolves clipUrl and
  // wording from it, so switching is one frame rather than a reconnect.
  const setDriverLang = useCallback((next: DriverLanguage) => {
    driverLangRef.current = next;
    setDriverLangState(next);
    const ws = simWsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN && simReadyRef.current) {
      try {
        ws.send(JSON.stringify({ type: "setLang", lang: next }));
      } catch {
        // Socket closing; the next connect carries the language instead.
      }
    }
  }, []);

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
      const realVehicles = (fleetRef.current?.vehicles ?? []).filter(
        (v) => v.sim !== true && Number.isFinite(v.lat) && Number.isFinite(v.lon)
      );
      const firstVehicle = realVehicles[0];
      const hasLiveVehicle = Boolean(firstVehicle);
      const vehicleMissingHeading = Boolean(
        firstVehicle &&
          (firstVehicle.heading === null || !Number.isFinite(firstVehicle.heading))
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
      const anchorLabel =
        targetUsed === "live_phone"
          ? "live phone anchor"
          : "Yamuna Expressway default";

      const dispatchSingleDriverReport = (
        reportCoords: { lat: number; lon: number },
        waitForAck: boolean
      ): Promise<{ ok: boolean; alerted?: number; reason?: string; detail: string }> =>
        new Promise((resolve) => {
          let settled = false;
          let hazardSent = false;
          let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
          let helloTimer: ReturnType<typeof setTimeout> | null = null;
          let hazardTimer: ReturnType<typeof setTimeout> | null = null;
          let ackTimer: ReturnType<typeof setTimeout> | null = null;
          let tempWs: WebSocket | null = null;

          const clearTimers = () => {
            if (handshakeTimer) clearTimeout(handshakeTimer);
            if (helloTimer) clearTimeout(helloTimer);
            if (hazardTimer) clearTimeout(hazardTimer);
            if (ackTimer) clearTimeout(ackTimer);
            handshakeTimer = null;
            helloTimer = null;
            hazardTimer = null;
            ackTimer = null;
          };

          const finish = (
            ok: boolean,
            detail: string,
            extra?: { alerted?: number; reason?: string }
          ) => {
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
            resolve({ ok, detail, ...extra });
          };

          if (!SHARED_WSS_URL) {
            finish(false, "NEXT_PUBLIC_WSS_URL is not configured.");
            return;
          }

          const url = buildWsUrl({
            baseUrl: SHARED_WSS_URL,
            sid: generateUuidV4(),
            role: "driver",
            lang: driverLangRef.current,
          });

          try {
            tempWs = new WebSocket(url);
          } catch (err) {
            finish(
              false,
              err instanceof Error ? err.message : "Could not open WebSocket"
            );
            return;
          }

          tempWs.onopen = () => {
            helloTimer = setTimeout(() => {
              if (tempWs && tempWs.readyState === WebSocket.OPEN && !hazardSent) {
                try {
                  tempWs.send(JSON.stringify({ type: "hello" }));
                } catch {
                  // ignore
                }
              }
            }, DEMO_HELLO_NUDGE_MS);
          };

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

            if (isHazardAckFrame(parsed) && hazardSent) {
              const alerted = parsed.alerted ?? 0;
              if (alerted > 0) {
                finish(
                  true,
                  `Delivered to ${alerted} phone(s) (${clipKey} · ${params.distanceM}m ahead · ${anchorLabel})`,
                  { alerted, reason: parsed.reason }
                );
              } else {
                const headingHint =
                  parsed.reason === "none_behind" && vehicleMissingHeading
                    ? " — phone has no heading lock yet; tap Start Driving outdoors or move briefly so GPS/compass locks heading"
                    : "";
                finish(
                  true,
                  `0 phones alerted (${parsed.reason ?? "none_behind"})${headingHint}`,
                  { alerted: 0, reason: parsed.reason }
                );
              }
              return;
            }

            if (isConnectedFrame(parsed) && !hazardSent && tempWs) {
              if (handshakeTimer) {
                clearTimeout(handshakeTimer);
                handshakeTimer = null;
              }
              if (helloTimer) {
                clearTimeout(helloTimer);
                helloTimer = null;
              }

              const ws = tempWs;
              if (ws.readyState !== WebSocket.OPEN) {
                finish(false, "Connection closed before position ping could send.");
                return;
              }

              const pingFrame: PingFrame = {
                type: "ping",
                seq: 0,
                lat: reportCoords.lat,
                lon: reportCoords.lon,
                heading: anchorHeading,
                speed: 22.0,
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
                  lat: reportCoords.lat,
                  lon: reportCoords.lon,
                  heading: anchorHeading,
                  speed: params.kind === "brake" ? 14.0 : 0,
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

                ackTimer = setTimeout(() => {
                  finish(
                    true,
                    waitForAck
                      ? `Dispatched ${clipKey} ${params.distanceM}m ahead (${anchorLabel} · ${reportCoords.lat}, ${reportCoords.lon})`
                      : `First report sent (${clipKey})`
                  );
                }, waitForAck ? DEMO_ACK_WAIT_MS : 350);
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

      const outcome =
        params.kind === "manual"
          ? await (async () => {
              // Lone manual reports stay held until a 2nd independent driver agrees.
              await dispatchSingleDriverReport(hazardCoords, false);
              const confirmCoords = projectPointAhead(
                hazardCoords.lat,
                hazardCoords.lon,
                (anchorHeading + 180) % 360,
                30
              );
              return dispatchSingleDriverReport(confirmCoords, true);
            })()
          : await dispatchSingleDriverReport(hazardCoords, true);

      if (!unmountedRef.current) {
        appendControlLog({
          id: `demo-alert-${Date.now()}`,
          direction: outcome.ok ? "OUT" : "SYSTEM",
          eventType: "demo_alert",
          title: outcome.ok
            ? `Demo voice alert sent (${clipKey})`
            : `Demo voice alert failed (${clipKey})`,
          summary: outcome.detail,
          timestamp: Date.now(),
        });
      }

      return { ok: outcome.ok, detail: outcome.detail, targetUsed, clipKey };
    },
    [appendControlLog]
  );

  const playClip = useCallback((clipKey: string, clipUrl?: string) => {
    playClipAudio(clipKey, {
      muted: audioMutedRef.current,
      withSynthTone: true,
      // The backend resolved this for the chosen language; `lang` only covers
      // the fallback paths that never reach the server.
      clipUrl,
      lang: driverLangRef.current,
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
      driverLang,
      setDriverLang,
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
      driverLang,
      setDriverLang,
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
