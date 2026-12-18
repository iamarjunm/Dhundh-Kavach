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
  type FleetFrame,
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

type SimAlertsListener = (frame: SimAlertsFrame) => void;

export interface WebSocketContextValue {
  wssUrl: string;
  // Control room (role=control)
  controlStatus: MapConnectionStatus;
  controlError: string | null;
  fleet: FleetFrame | null;
  controlLogs: MapEventLogEntry[];
  includeSim: boolean;
  setIncludeSim: (next: boolean) => void;
  updateBbox: (bbox: BoundingBox) => void;
  reconnectControl: () => void;
  // Simulator (role=sim)
  simStatus: WsConnectionState;
  simError: string | null;
  lastServerLatencyMs: number | null;
  simLogs: SimLogEntry[];
  sendSimTick: (tick: SimTickFrame) => boolean;
  subscribeSimAlerts: (listener: SimAlertsListener) => () => void;
  reconnectSim: () => void;
  // Audio
  audioMuted: boolean;
  setAudioMuted: (muted: boolean) => void;
  playClip: (clipKey: string) => void;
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

  // Refs for role=control socket
  const controlWsRef = useRef<WebSocket | null>(null);
  const controlReadyRef = useRef<boolean>(false);
  const controlAttemptRef = useRef<number>(0);
  const controlTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const controlHbTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const controlFatalRef = useRef<boolean>(false);
  const bboxRef = useRef<BoundingBox>(DEFAULT_CONTROL_BBOX);
  const includeSimRef = useRef<boolean>(false);

  // Refs for role=sim socket
  const simWsRef = useRef<WebSocket | null>(null);
  const simReadyRef = useRef<boolean>(false);
  const simAttemptRef = useRef<number>(0);
  const simTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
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

    ws.onmessage = (event) => {
      if (unmountedRef.current || controlWsRef.current !== ws) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(event.data));
      } catch {
        return;
      }

      if (isConnectedFrame(parsed)) {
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

    ws.onmessage = (event) => {
      if (unmountedRef.current || simWsRef.current !== ws) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(event.data));
      } catch {
        return;
      }

      if (isConnectedFrame(parsed)) {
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
      if (controlHbTimerRef.current) clearInterval(controlHbTimerRef.current);
      if (simTimerRef.current) clearTimeout(simTimerRef.current);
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

  const playClip = useCallback((clipKey: string) => {
    playClipAudio(clipKey, {
      muted: audioMutedRef.current,
      withSynthTone: true,
    });
  }, []);

  const value = useMemo<WebSocketContextValue>(
    () => ({
      wssUrl: SHARED_WSS_URL,
      controlStatus,
      controlError,
      fleet,
      controlLogs,
      includeSim,
      setIncludeSim,
      updateBbox,
      reconnectControl,
      simStatus,
      simError,
      lastServerLatencyMs,
      simLogs,
      sendSimTick,
      subscribeSimAlerts,
      reconnectSim,
      audioMuted,
      setAudioMuted,
      playClip,
    }),
    [
      audioMuted,
      controlError,
      controlLogs,
      controlStatus,
      fleet,
      includeSim,
      lastServerLatencyMs,
      playClip,
      reconnectControl,
      reconnectSim,
      sendSimTick,
      setIncludeSim,
      simError,
      simLogs,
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
