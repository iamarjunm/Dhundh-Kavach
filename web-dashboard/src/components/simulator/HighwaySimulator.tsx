"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertOctagon,
  CheckCircle2,
  Clock,
  CloudFog,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Volume2,
  Zap,
} from "lucide-react";
import {
  buildWsUrl,
  generateUuidV4,
  getClipCaption,
  isSimAlertsFrame,
  kmhToMs,
  msToKmh,
  type AlertUrgency,
  type ManualKind,
  type SimAlertEntry,
  type SimAlertsFrame,
  type SimHazardInput,
  type SimTickFrame,
  type SimVehicleState,
} from "@dhundh-kavach/shared";
import {
  playClipAudio,
  stopActiveAlertAudio,
  unlockBrowserAudio,
} from "./audioPlayer";
import {
  CORRIDOR_HEADING_DEG,
  DEFAULT_CONVOY_VEHICLES,
  DEFAULT_VISIBILITY_M,
  HIGHWAY_TRACK_LENGTH_M,
  MAX_VISIBILITY_M,
  MIN_VISIBILITY_M,
  positionMToLatLon,
  SIM_RUN_ID_CONVOY,
  SIM_TICK_INTERVAL_MS,
  WSS_URL,
} from "./config";
import styles from "./Simulator.module.css";
import type {
  AlertWaveState,
  HighwaySimulatorProps,
  SimLogEntry,
  SimVehicle,
  WsConnectionState,
} from "./types";

const WAVE_HOP_DELAY_MS = 180;
const CAR1_EMERGENCY_TARGET_MS = kmhToMs(10);

interface ActiveBannerState {
  clipKey: string;
  manualKind?: ManualKind;
  urgency: AlertUrgency;
  sourceVid: string;
  distanceM: number;
  timestamp: number;
  fromBackend: boolean;
}

function clampVisibility(value: number): number {
  return Math.min(MAX_VISIBILITY_M, Math.max(MIN_VISIBILITY_M, value));
}

function createInitialVehicles(): SimVehicle[] {
  return DEFAULT_CONVOY_VEHICLES.map((v) => {
    const coords = positionMToLatLon(v.positionM, CORRIDOR_HEADING_DEG);
    return {
      carNumber: v.carNumber,
      vid: v.vid,
      label: v.label,
      shortLabel: v.shortLabel,
      role: v.role,
      lane: v.lane,
      positionM: v.positionM,
      speedMs: v.speedMs,
      cruiseSpeedMs: v.speedMs,
      heading: CORRIDOR_HEADING_DEG,
      lat: coords.lat,
      lon: coords.lon,
      status: "CRUISING",
      brakeLightsOn: false,
      v2vShieldActive: false,
      waveAlertedAtMs: null,
    };
  });
}

function toSimVehicleStates(vehicles: SimVehicle[]): SimVehicleState[] {
  return vehicles.map((v) => ({
    vid: v.vid,
    lat: v.lat,
    lon: v.lon,
    heading: v.heading,
    speed: Number(Math.max(0, Math.min(60, v.speedMs)).toFixed(2)),
  }));
}

function createLogId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function pickPrimaryAlert(alerts: SimAlertEntry[]): SimAlertEntry | null {
  if (alerts.length === 0) return null;
  const rank = { critical: 3, warning: 2, advisory: 1 } as const;
  return [...alerts].sort((a, b) => {
    const diff = rank[b.urgency] - rank[a.urgency];
    if (diff !== 0) return diff;
    return a.distanceM - b.distanceM;
  })[0];
}

const LANE_TOP_PERCENT: Record<0 | 1 | 2, number> = {
  0: 20,
  1: 50,
  2: 80,
};

export function HighwaySimulator({
  wssUrl,
  initialVisibilityM = DEFAULT_VISIBILITY_M,
  onSimAlertsReceived,
  externalStatus,
  lastServerLatencyMs,
  externalLogs,
  onSendSimTick,
  onSubscribeSimAlerts,
  onPlayClip,
  onReconnect,
  className,
}: HighwaySimulatorProps) {
  const endpoint = wssUrl || WSS_URL;
  const isExternallyManaged = externalStatus !== undefined;

  const [internalWsStatus, setInternalWsStatus] =
    useState<WsConnectionState>("CONNECTING");
  const wsStatus = externalStatus ?? internalWsStatus;

  const [visibilityM, setVisibilityM] = useState<number>(() =>
    clampVisibility(initialVisibilityM),
  );
  const [vehicles, setVehicles] = useState<SimVehicle[]>(createInitialVehicles);
  const [activeBanner, setActiveBanner] = useState<ActiveBannerState | null>(
    null,
  );
  const [waveState, setWaveState] = useState<AlertWaveState | null>(null);
  const [localLatencyMs, setLocalLatencyMs] = useState<number | null>(null);
  const [localLogs, setLocalLogs] = useState<SimLogEntry[]>([]);

  const displayedLatencyMs = localLatencyMs ?? lastServerLatencyMs ?? null;

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const waveTimersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  const unmountedRef = useRef<boolean>(false);
  const reconnectCountRef = useRef<number>(0);
  const vehiclesRef = useRef<SimVehicle[]>(vehicles);
  const pendingHazardsRef = useRef<SimHazardInput[]>([]);
  const onSimAlertsReceivedRef = useRef(onSimAlertsReceived);
  const onPlayClipRef = useRef(onPlayClip);
  const onSendSimTickRef = useRef(onSendSimTick);
  const lastPlayedKeyRef = useRef<string | null>(null);
  const wsStatusRef = useRef<WsConnectionState>(wsStatus);

  useEffect(() => {
    vehiclesRef.current = vehicles;
  }, [vehicles]);

  useEffect(() => {
    onSimAlertsReceivedRef.current = onSimAlertsReceived;
  }, [onSimAlertsReceived]);

  useEffect(() => {
    onPlayClipRef.current = onPlayClip;
  }, [onPlayClip]);

  useEffect(() => {
    onSendSimTickRef.current = onSendSimTick;
  }, [onSendSimTick]);

  useEffect(() => {
    wsStatusRef.current = wsStatus;
  }, [wsStatus]);

  const appendLog = useCallback((entry: SimLogEntry) => {
    setLocalLogs((prev) => [entry, ...prev].slice(0, 30));
  }, []);

  const clearWaveTimers = useCallback(() => {
    waveTimersRef.current.forEach((timerId) => clearTimeout(timerId));
    waveTimersRef.current = [];
  }, []);

  const triggerClipCue = useCallback((clipKey: string, dedupeKey?: string) => {
    if (dedupeKey && lastPlayedKeyRef.current === dedupeKey) {
      return;
    }
    if (dedupeKey) {
      lastPlayedKeyRef.current = dedupeKey;
    }
    playClipAudio(clipKey, {
      muted: false,
      withSynthTone: true,
      onPlayExternal: onPlayClipRef.current,
    });
  }, []);

  const dispatchSimTick = useCallback((): boolean => {
    const hazardsToSend = pendingHazardsRef.current;
    pendingHazardsRef.current = [];

    const tick: SimTickFrame = {
      type: "simTick",
      runId: SIM_RUN_ID_CONVOY,
      t: Date.now(),
      vehicles: toSimVehicleStates(vehiclesRef.current),
      ...(hazardsToSend.length > 0 ? { hazards: hazardsToSend } : {}),
    };

    if (onSendSimTickRef.current) {
      return onSendSimTickRef.current(tick);
    }
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(tick));
      return true;
    }
    return false;
  }, []);

  /**
   * Propagates visual warning wave across trailing vehicles (c02–c05).
   * Used both for live backend `simAlerts` and offline fallback preview.
   */
  const activateWaveHighlight = useCallback(
    (params: {
      sourceVid: string;
      clipKey: string;
      urgency: AlertUrgency;
      reachedVids: string[];
      manualKind?: ManualKind;
      distanceM: number;
      fromBackend: boolean;
      dedupeKey?: string;
      staggerFallback?: boolean;
    }) => {
      const nowMs = Date.now();
      const snapshot = vehiclesRef.current;
      const sourceCar =
        snapshot.find((v) => v.vid === params.sourceVid) ?? snapshot[0];

      setActiveBanner({
        clipKey: params.clipKey,
        manualKind: params.manualKind,
        urgency: params.urgency,
        sourceVid: params.sourceVid,
        distanceM: params.distanceM,
        timestamp: nowMs,
        fromBackend: params.fromBackend,
      });

      const waveId = `wave-${nowMs}`;
      setWaveState((prev) => ({
        id: prev ? prev.id : waveId,
        sourceVid: sourceCar.vid,
        originPositionM: sourceCar.positionM,
        originLane: sourceCar.lane,
        startedAtMs: prev ? prev.startedAtMs : nowMs,
        clipKey: params.clipKey,
        urgency: params.urgency,
        reachedVids: Array.from(
          new Set([
            ...(prev ? prev.reachedVids : [sourceCar.vid]),
            ...params.reachedVids,
          ]),
        ),
      }));

      triggerClipCue(params.clipKey, params.dedupeKey);

      if (params.staggerFallback) {
        clearWaveTimers();
        const orderedQueue = [...snapshot].sort((a, b) => {
          if (a.vid === sourceCar.vid) return -1;
          if (b.vid === sourceCar.vid) return 1;
          const distA =
            (sourceCar.positionM - a.positionM + HIGHWAY_TRACK_LENGTH_M) %
            HIGHWAY_TRACK_LENGTH_M;
          const distB =
            (sourceCar.positionM - b.positionM + HIGHWAY_TRACK_LENGTH_M) %
            HIGHWAY_TRACK_LENGTH_M;
          return distA - distB;
        });

        orderedQueue.slice(1).forEach((trailingCar, hopIndex) => {
          const timerId = setTimeout(() => {
            if (unmountedRef.current) return;
            const reachedAt = Date.now();
            setWaveState((prev) =>
              prev
                ? {
                    ...prev,
                    reachedVids: prev.reachedVids.includes(trailingCar.vid)
                      ? prev.reachedVids
                      : [...prev.reachedVids, trailingCar.vid],
                  }
                : prev,
            );
            setVehicles((prev) =>
              prev.map((v) =>
                v.vid === trailingCar.vid
                  ? {
                      ...v,
                      status: v.status === "STOPPED" ? "STOPPED" : "ALERTED",
                      brakeLightsOn: true,
                      v2vShieldActive: true,
                      waveAlertedAtMs: reachedAt,
                      lastUrgency: params.urgency,
                    }
                  : v,
              ),
            );
          }, (hopIndex + 1) * WAVE_HOP_DELAY_MS);
          waveTimersRef.current.push(timerId);
        });
        return;
      }

      // Live backend alert: highlight the exact vehicles reported in simAlerts
      const alertSet = new Set(params.reachedVids);
      setVehicles((prev) =>
        prev.map((v) => {
          if (!alertSet.has(v.vid)) return v;
          if (v.status === "STOPPED" || v.status === "BRAKING") {
            return {
              ...v,
              v2vShieldActive: true,
              waveAlertedAtMs: v.waveAlertedAtMs ?? nowMs,
              lastUrgency: params.urgency,
            };
          }
          return {
            ...v,
            status: "ALERTED",
            brakeLightsOn: true,
            v2vShieldActive: true,
            waveAlertedAtMs: v.waveAlertedAtMs ?? nowMs,
            lastUrgency: params.urgency,
          };
        }),
      );
    },
    [clearWaveTimers, triggerClipCue],
  );

  const handleSimAlertsFrame = useCallback(
    (frame: SimAlertsFrame) => {
      if (frame.runId !== SIM_RUN_ID_CONVOY) return;

      setLocalLatencyMs(frame.serverLatencyMs);
      onSimAlertsReceivedRef.current?.(frame);

      if (frame.alerts.length === 0) return;

      const primary = pickPrimaryAlert(frame.alerts);
      if (!primary) return;

      const reachedVids = frame.alerts.map((a) => a.vid);
      const isNewBatch = lastPlayedKeyRef.current !== primary.hazardId;

      activateWaveHighlight({
        sourceVid: "c01",
        clipKey: primary.clipKey,
        urgency: primary.urgency,
        reachedVids,
        manualKind: primary.manualKind,
        distanceM: primary.distanceM,
        fromBackend: true,
        dedupeKey: primary.hazardId,
        staggerFallback: false,
      });

      if (isNewBatch) {
        appendLog({
          id: createLogId("in"),
          timestamp: frame.t,
          title: `simAlerts (${frame.alerts.length})`,
          summary: `${primary.clipKey} • ${reachedVids.join(", ")} • ${frame.serverLatencyMs} ms`,
          urgency: primary.urgency,
        });
      }
    },
    [activateWaveHighlight, appendLog],
  );

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const connectSocket = useCallback(() => {
    if (isExternallyManaged) {
      onReconnect?.();
      return;
    }

    clearReconnectTimer();

    if (wsRef.current) {
      wsRef.current.onopen = null;
      wsRef.current.onmessage = null;
      wsRef.current.onerror = null;
      wsRef.current.onclose = null;
      wsRef.current.close();
      wsRef.current = null;
    }

    if (unmountedRef.current) return;
    setInternalWsStatus("CONNECTING");

    let ws: WebSocket;
    try {
      const url = buildWsUrl({
        baseUrl: endpoint,
        sid: generateUuidV4(),
        role: "sim",
      });
      ws = new WebSocket(url);
    } catch {
      setInternalWsStatus("ERROR");
      return;
    }

    wsRef.current = ws;

    ws.onopen = () => {
      if (unmountedRef.current) return;
      reconnectCountRef.current = 0;
      setInternalWsStatus("CONNECTED");
      appendLog({
        id: createLogId("sys"),
        timestamp: Date.now(),
        title: "Connected",
        summary: `role=sim stream ready (${SIM_RUN_ID_CONVOY})`,
      });
    };

    ws.onmessage = (event) => {
      if (unmountedRef.current) return;
      try {
        const parsed: unknown = JSON.parse(String(event.data));
        if (isSimAlertsFrame(parsed)) {
          handleSimAlertsFrame(parsed);
        }
      } catch {
        // Ignore unrecognized frames
      }
    };

    ws.onerror = () => {
      if (unmountedRef.current) return;
      setInternalWsStatus("ERROR");
    };

    ws.onclose = () => {
      if (unmountedRef.current) return;
      setInternalWsStatus("RECONNECTING");
      const nextAttempt = reconnectCountRef.current + 1;
      reconnectCountRef.current = nextAttempt;

      const delayMs = Math.min(
        8000,
        1500 * Math.pow(1.4, Math.min(nextAttempt - 1, 5)),
      );
      clearReconnectTimer();
      reconnectTimerRef.current = setTimeout(() => {
        if (!unmountedRef.current) {
          connectSocket();
        }
      }, delayMs);
    };
  }, [
    appendLog,
    clearReconnectTimer,
    endpoint,
    handleSimAlertsFrame,
    isExternallyManaged,
    onReconnect,
  ]);

  useEffect(() => {
    unmountedRef.current = false;
    if (!isExternallyManaged) {
      connectSocket();
    }

    return () => {
      unmountedRef.current = true;
      clearReconnectTimer();
      clearWaveTimers();
      stopActiveAlertAudio();
      if (wsRef.current) {
        wsRef.current.onopen = null;
        wsRef.current.onmessage = null;
        wsRef.current.onerror = null;
        wsRef.current.onclose = null;
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [
    clearReconnectTimer,
    clearWaveTimers,
    connectSocket,
    isExternallyManaged,
  ]);

  // Subscribe to parent `simAlerts` stream when provided
  useEffect(() => {
    if (!onSubscribeSimAlerts) return;
    return onSubscribeSimAlerts(handleSimAlertsFrame);
  }, [onSubscribeSimAlerts, handleSimAlertsFrame]);

  // 5 Hz (200ms) Protocol v1.1 `simTick` heartbeat loop
  useEffect(() => {
    const intervalId = setInterval(() => {
      dispatchSimTick();
    }, SIM_TICK_INTERVAL_MS);
    return () => clearInterval(intervalId);
  }, [dispatchSimTick]);

  // Physics loop for smooth 5-car convoy motion & collision-free deceleration
  useEffect(() => {
    let rafId = 0;
    let lastTime = performance.now();

    const step = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
      lastTime = now;

      setVehicles((prev) =>
        prev.map((v, idx) => {
          let nextSpeedMs = v.speedMs;
          let nextStatus = v.status;

          if (v.status === "BRAKING") {
            nextSpeedMs = Math.max(0, v.speedMs - 1.8 * dt);
            if (nextSpeedMs <= 0.12) {
              nextSpeedMs = 0;
              nextStatus = "STOPPED";
            }
          } else if (v.status === "ALERTED") {
            nextSpeedMs = Math.max(0, v.speedMs - 7.2 * dt);
            if (nextSpeedMs <= 0.15) {
              nextSpeedMs = 0;
              nextStatus = "STOPPED";
            }
          } else if (v.status === "STOPPED") {
            nextSpeedMs = 0;
          } else {
            nextSpeedMs = Math.min(v.cruiseSpeedMs, v.speedMs + 3.9 * dt);
          }

          // Maintain safe gap behind vehicle ahead when decelerating
          if (idx > 0 && (nextStatus === "ALERTED" || nextStatus === "BRAKING")) {
            const ahead = prev[idx - 1];
            const gapM =
              (ahead.positionM - v.positionM + HIGHWAY_TRACK_LENGTH_M) %
              HIGHWAY_TRACK_LENGTH_M;
            if (gapM < 18) {
              nextSpeedMs = Math.min(nextSpeedMs, ahead.speedMs);
            }
          }

          const rawNextPos = v.positionM + nextSpeedMs * dt * 0.6;
          const wrappedPos =
            rawNextPos > HIGHWAY_TRACK_LENGTH_M
              ? rawNextPos - HIGHWAY_TRACK_LENGTH_M
              : rawNextPos;

          const coords = positionMToLatLon(wrappedPos, v.heading);

          return {
            ...v,
            positionM: wrappedPos,
            speedMs: nextSpeedMs,
            lat: coords.lat,
            lon: coords.lon,
            status: nextStatus,
          };
        }),
      );

      rafId = requestAnimationFrame(step);
    };

    rafId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafId);
  }, []);

  /**
   * Drops c01 instantaneously from 85 km/h to 10 km/h and injects the
   * Protocol v1.1 brake SimHazardInput into the next 5 Hz simTick frame.
   */
  const handleTriggerSuddenSpeedDrop = useCallback(() => {
    unlockBrowserAudio();
    lastPlayedKeyRef.current = null;

    const brakeHazard: SimHazardInput = {
      vid: "c01",
      kind: "brake",
      peak: 7.9,
      durationMs: 640,
      gpsConfirmed: true,
    };

    const nextVehicles = vehiclesRef.current.map((v) =>
      v.vid === "c01"
        ? {
            ...v,
            speedMs: CAR1_EMERGENCY_TARGET_MS,
            status: "BRAKING" as const,
            brakeLightsOn: true,
            v2vShieldActive: true,
            waveAlertedAtMs: Date.now(),
          }
        : v,
    );
    vehiclesRef.current = nextVehicles;
    setVehicles(nextVehicles);

    pendingHazardsRef.current.push(brakeHazard);
    const emitted = dispatchSimTick();

    appendLog({
      id: createLogId("out-brake"),
      timestamp: Date.now(),
      title: "Speed drop (c01)",
      summary: emitted
        ? "85 → 10 km/h • sent brake hazard in simTick"
        : `85 → 10 km/h • local preview (WS ${wsStatusRef.current})`,
      urgency: "warning",
    });

    const fallbackClip = visibilityM <= 40 ? "hz_brake_150" : "hz_brake_300";
    if (!emitted) {
      activateWaveHighlight({
        sourceVid: "c01",
        clipKey: fallbackClip,
        urgency: "warning",
        reachedVids: ["c01"],
        distanceM: Math.max(50, Math.round(visibilityM * 3)),
        fromBackend: false,
        dedupeKey: `local-brake-${Date.now()}`,
        staggerFallback: true,
      });
    } else {
      setWaveState({
        id: `wave-${Date.now()}`,
        sourceVid: "c01",
        originPositionM: nextVehicles[0].positionM,
        originLane: nextVehicles[0].lane,
        startedAtMs: Date.now(),
        clipKey: fallbackClip,
        urgency: "warning",
        reachedVids: ["c01"],
      });
    }
  }, [activateWaveHighlight, appendLog, dispatchSimTick, visibilityM]);

  /**
   * Triggers a simulated Protocol v1.1 crash hazard on c01 (isolated to role=sim
   * unless backend explicitly enables SIM_VISIBLE=true).
   */
  const handleTriggerTestCrash = useCallback(() => {
    unlockBrowserAudio();
    lastPlayedKeyRef.current = null;

    const crashHazard: SimHazardInput = {
      vid: "c01",
      kind: "crash",
      peak: 42.0,
      gpsConfirmed: true,
    };

    const nextVehicles = vehiclesRef.current.map((v) =>
      v.vid === "c01"
        ? {
            ...v,
            speedMs: 0,
            status: "STOPPED" as const,
            brakeLightsOn: true,
            v2vShieldActive: true,
            waveAlertedAtMs: Date.now(),
          }
        : v,
    );
    vehiclesRef.current = nextVehicles;
    setVehicles(nextVehicles);

    pendingHazardsRef.current.push(crashHazard);
    const emitted = dispatchSimTick();

    appendLog({
      id: createLogId("out-crash"),
      timestamp: Date.now(),
      title: "Test crash (c01)",
      summary: emitted
        ? "42.0 m/s² • sent crash hazard in simTick (sim-isolated)"
        : `42.0 m/s² • local preview (WS ${wsStatusRef.current})`,
      urgency: "critical",
    });

    const fallbackClip = visibilityM <= 40 ? "hz_crash_150" : "hz_crash_300";
    if (!emitted) {
      activateWaveHighlight({
        sourceVid: "c01",
        clipKey: fallbackClip,
        urgency: "critical",
        reachedVids: ["c01"],
        manualKind: "accident",
        distanceM: Math.max(50, Math.round(visibilityM * 3)),
        fromBackend: false,
        dedupeKey: `local-crash-${Date.now()}`,
        staggerFallback: true,
      });
    } else {
      setWaveState({
        id: `wave-${Date.now()}`,
        sourceVid: "c01",
        originPositionM: nextVehicles[0].positionM,
        originLane: nextVehicles[0].lane,
        startedAtMs: Date.now(),
        clipKey: fallbackClip,
        urgency: "critical",
        reachedVids: ["c01"],
      });
    }
  }, [activateWaveHighlight, appendLog, dispatchSimTick, visibilityM]);

  const handleReset = useCallback(() => {
    clearWaveTimers();
    stopActiveAlertAudio();
    lastPlayedKeyRef.current = null;
    pendingHazardsRef.current = [];
    const fresh = createInitialVehicles();
    vehiclesRef.current = fresh;
    setVehicles(fresh);
    setActiveBanner(null);
    setWaveState(null);
    setLocalLatencyMs(null);
  }, [clearWaveTimers]);

  const recentEvents = useMemo(() => {
    if (!externalLogs || externalLogs.length === 0) {
      return localLogs.slice(0, 5);
    }
    const seen = new Set<string>();
    const merged: SimLogEntry[] = [];
    for (const item of [...externalLogs, ...localLogs]) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        merged.push(item);
      }
    }
    return merged.sort((a, b) => b.timestamp - a.timestamp).slice(0, 5);
  }, [externalLogs, localLogs]);

  const fogOpacity = useMemo(() => {
    const normalized =
      (MAX_VISIBILITY_M - visibilityM) / (MAX_VISIBILITY_M - MIN_VISIBILITY_M);
    return Number((0.14 + normalized * 0.72).toFixed(2));
  }, [visibilityM]);

  const fogBlurPx = useMemo(() => {
    const normalized =
      (MAX_VISIBILITY_M - visibilityM) / (MAX_VISIBILITY_M - MIN_VISIBILITY_M);
    return Number((normalized * 2.4).toFixed(2));
  }, [visibilityM]);

  const headlightLengthPx = useMemo(() => {
    return Math.round(28 + ((visibilityM - MIN_VISIBILITY_M) / 135) * 105);
  }, [visibilityM]);

  const waveOriginLeftPct = waveState
    ? (waveState.originPositionM / HIGHWAY_TRACK_LENGTH_M) * 90 + 5
    : 0;
  const waveOriginTopPct = waveState
    ? LANE_TOP_PERCENT[waveState.originLane]
    : 50;

  const activeCaption = useMemo(() => {
    if (!activeBanner) return null;
    return getClipCaption(activeBanner.clipKey, activeBanner.manualKind);
  }, [activeBanner]);

  const visibilityPct = useMemo(() => {
    const ratio =
      (visibilityM - MIN_VISIBILITY_M) / (MAX_VISIBILITY_M - MIN_VISIBILITY_M);
    return Math.round(Math.max(0, Math.min(1, ratio)) * 100);
  }, [visibilityM]);

  const fogAccentClass =
    visibilityM <= 40
      ? "bg-rose-500"
      : visibilityM <= 80
        ? "bg-amber-500"
        : "bg-emerald-500";

  const bannerTheme = useMemo(() => {
    if (!activeBanner) return null;
    if (activeBanner.urgency === "critical") {
      return {
        container:
          "border-rose-200/90 bg-rose-50/85 dark:border-rose-500/35 dark:bg-rose-950/40",
        header: "text-rose-800 dark:text-rose-300",
        chip:
          "border-rose-200/80 bg-white/80 text-rose-800 dark:border-rose-500/30 dark:bg-slate-900/70 dark:text-rose-200",
        icon: AlertOctagon,
        iconColor: "text-rose-600 dark:text-rose-400",
      };
    }
    if (activeBanner.urgency === "warning") {
      return {
        container:
          "border-amber-200/90 bg-amber-50/85 dark:border-amber-500/35 dark:bg-amber-950/40",
        header: "text-amber-900 dark:text-amber-300",
        chip:
          "border-amber-200/80 bg-white/80 text-amber-900 dark:border-amber-500/30 dark:bg-slate-900/70 dark:text-amber-200",
        icon: ShieldAlert,
        iconColor: "text-amber-600 dark:text-amber-400",
      };
    }
    return {
      container:
        "border-emerald-200/90 bg-emerald-50/85 dark:border-emerald-500/35 dark:bg-emerald-950/40",
      header: "text-emerald-800 dark:text-emerald-300",
      chip:
        "border-emerald-200/80 bg-white/80 text-emerald-800 dark:border-emerald-500/30 dark:bg-slate-900/70 dark:text-emerald-200",
      icon: ShieldCheck,
      iconColor: "text-emerald-600 dark:text-emerald-400",
    };
  }, [activeBanner]);

  const BannerIcon = bannerTheme?.icon ?? ShieldAlert;

  return (
    <section
      className={`flex flex-col gap-6 rounded-2xl border border-slate-200/90 bg-white p-6 text-slate-900 shadow-sm ring-1 ring-slate-950/[0.03] transition-colors dark:border-slate-800/90 dark:bg-slate-900/95 dark:text-slate-100 dark:shadow-none dark:ring-white/[0.04] sm:p-7 ${className ?? ""}`}
    >
      {/* Clean Header with 3 Controls */}
      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-200/80 pb-5 dark:border-slate-800 sm:items-center">
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-xl font-bold tracking-tight text-slate-900 dark:text-slate-50">
              5-Car Highway Simulator
            </h2>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 font-mono text-[11px] font-semibold tracking-wide text-slate-600 uppercase tabular-nums dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-300">
              <Activity
                className="h-3 w-3 text-emerald-600 dark:text-emerald-400"
                aria-hidden="true"
              />
              5 Hz Telemetry
            </span>
          </div>
          <p className="text-sm leading-relaxed text-slate-600 dark:text-slate-400">
            Yamuna Expressway convoy (
            <span className="font-mono text-xs font-semibold text-slate-800 dark:text-slate-200">
              c01–c05
            </span>
            ) streaming Protocol v1.1 telemetry at 5 Hz.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={handleTriggerSuddenSpeedDrop}
            className="inline-flex items-center gap-2 rounded-xl bg-rose-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm ring-1 ring-rose-700/20 transition hover:bg-rose-700 active:scale-[0.98] dark:bg-rose-600 dark:ring-rose-400/25 dark:hover:bg-rose-500"
          >
            <Zap className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>Trigger Sudden Speed Drop (Car 1)</span>
          </button>

          <button
            type="button"
            onClick={handleTriggerTestCrash}
            className="inline-flex items-center gap-2 rounded-xl bg-amber-500 px-4 py-2.5 text-sm font-semibold text-slate-950 shadow-sm ring-1 ring-amber-600/20 transition hover:bg-amber-400 active:scale-[0.98] dark:bg-amber-500 dark:text-slate-950 dark:ring-amber-300/30 dark:hover:bg-amber-400"
          >
            <AlertOctagon className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>Trigger Test Crash (c01)</span>
          </button>

          <button
            type="button"
            onClick={handleReset}
            className="inline-flex items-center gap-2 rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 shadow-xs transition hover:border-slate-400/80 hover:bg-slate-50 hover:text-slate-900 active:scale-[0.98] dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-200 dark:hover:border-slate-600 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            <RotateCcw className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>Reset</span>
          </button>
        </div>
      </header>

      {/* Spacious Animated 5-Car Highway Strip */}
      <div className="rounded-2xl border border-slate-200/90 bg-slate-50/80 p-5 transition-colors dark:border-slate-800 dark:bg-slate-950/55">
        {/* Strip Header with Inline Fog Visibility Slider */}
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="text-sm font-bold tracking-tight text-slate-900 dark:text-slate-100">
              Yamuna Expressway • c01–c05 Convoy
            </span>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold tabular-nums ${
                waveState
                  ? "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-500/35 dark:bg-amber-950/50 dark:text-amber-200"
                  : "border-slate-200 bg-white text-slate-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
              }`}
            >
              {waveState ? (
                <Activity
                  className="h-3.5 w-3.5 animate-pulse text-amber-600 dark:text-amber-400"
                  aria-hidden="true"
                />
              ) : (
                <ShieldCheck
                  className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400"
                  aria-hidden="true"
                />
              )}
              {waveState
                ? `V2V Wave Active (${waveState.reachedVids.length}/${vehicles.length})`
                : "V2V Shield Standby"}
            </span>
            {displayedLatencyMs !== null && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 font-mono text-xs font-semibold text-emerald-800 tabular-nums dark:border-emerald-500/30 dark:bg-emerald-950/45 dark:text-emerald-300">
                <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                Backend decision time: {displayedLatencyMs} ms
              </span>
            )}
          </div>

          <label className="flex items-center gap-3 rounded-xl border border-slate-200 bg-white px-3.5 py-2 shadow-xs transition-colors dark:border-slate-700 dark:bg-slate-900">
            <CloudFog
              className={`h-4 w-4 shrink-0 ${
                visibilityM <= 40
                  ? "text-rose-600 dark:text-rose-400"
                  : visibilityM <= 80
                    ? "text-amber-600 dark:text-amber-400"
                    : "text-emerald-600 dark:text-emerald-400"
              }`}
              aria-hidden="true"
            />
            <span className="text-xs font-semibold whitespace-nowrap text-slate-700 dark:text-slate-300">
              Fog Visibility
            </span>
            <div className="relative flex w-28 items-center sm:w-36">
              <div className="pointer-events-none absolute inset-x-0 h-1.5 rounded-full bg-slate-200 dark:bg-slate-700">
                <div
                  className={`h-full rounded-full transition-[width,background-color] duration-150 ${fogAccentClass}`}
                  style={{ width: `${visibilityPct}%` }}
                />
              </div>
              <input
                type="range"
                aria-label="Fog visibility in metres"
                min={MIN_VISIBILITY_M}
                max={MAX_VISIBILITY_M}
                step={5}
                value={visibilityM}
                onChange={(e) => setVisibilityM(Number(e.target.value))}
                className={`relative z-10 w-full cursor-pointer bg-transparent ${styles.fogSlider}`}
              />
            </div>
            <span
              className={`min-w-[44px] text-right font-mono text-xs font-bold tabular-nums ${
                visibilityM <= 40
                  ? "text-rose-700 dark:text-rose-400"
                  : visibilityM <= 80
                    ? "text-amber-700 dark:text-amber-400"
                    : "text-emerald-700 dark:text-emerald-400"
              }`}
            >
              {visibilityM}m
            </span>
          </label>
        </div>

        {/* Road Surface */}
        <div className="relative h-64 overflow-hidden rounded-xl border border-slate-300 bg-gradient-to-b from-slate-800 via-slate-700 to-slate-800 shadow-inner dark:border-slate-700">
          {/* Subtle Shoulder Lines */}
          <div className="pointer-events-none absolute inset-x-0 top-2 h-px bg-white/20" />
          <div className="pointer-events-none absolute inset-x-0 bottom-2 h-px bg-white/20" />

          {/* Lane Dividers */}
          <div
            className="pointer-events-none absolute inset-x-0 top-1/3 h-0.5"
            style={{
              backgroundImage:
                "repeating-linear-gradient(90deg, rgba(255,255,255,0.45) 0 28px, transparent 28px 56px)",
            }}
          />
          <div
            className="pointer-events-none absolute inset-x-0 top-2/3 h-0.5"
            style={{
              backgroundImage:
                "repeating-linear-gradient(90deg, rgba(255,255,255,0.45) 0 28px, transparent 28px 56px)",
            }}
          />

          <span className="pointer-events-none absolute top-3 left-3 z-[2] text-[10px] font-bold tracking-[0.08em] text-slate-300/75 uppercase">
            Lane 1
          </span>
          <span className="pointer-events-none absolute top-[41%] left-3 z-[2] text-[10px] font-bold tracking-[0.08em] text-slate-300/75 uppercase">
            Lane 2
          </span>
          <span className="pointer-events-none absolute bottom-3 left-3 z-[2] text-[10px] font-bold tracking-[0.08em] text-slate-300/75 uppercase">
            Lane 3
          </span>

          {/* Dynamic Fog Curtain */}
          <div
            className="pointer-events-none absolute inset-0 z-[4] transition-all duration-300"
            style={{
              background: `linear-gradient(90deg, rgba(241,245,249,${fogOpacity * 0.72}) 0%, rgba(255,255,255,${fogOpacity}) 50%, rgba(241,245,249,${fogOpacity * 0.85}) 100%)`,
              backdropFilter: `blur(${fogBlurPx}px)`,
            }}
          />
          <div
            className={`pointer-events-none absolute -inset-5 z-[4] ${styles.fogPlume}`}
            style={{ opacity: Math.min(0.95, fogOpacity + 0.1) }}
          />

          {/* Expanding Radar Wave from c01 */}
          {waveState && (
            <div
              key={waveState.id}
              className="pointer-events-none absolute inset-0 z-[5]"
            >
              <div
                className={`absolute h-36 w-36 rounded-full border-2 border-emerald-400/90 bg-emerald-400/10 shadow-[0_0_24px_rgba(16,185,129,0.45)] ${styles.radarWave}`}
                style={{
                  left: `${waveOriginLeftPct}%`,
                  top: `${waveOriginTopPct}%`,
                }}
              />
              <div
                className={`absolute h-36 w-36 rounded-full border-2 border-amber-400/85 ${styles.radarWaveDelayed}`}
                style={{
                  left: `${waveOriginLeftPct}%`,
                  top: `${waveOriginTopPct}%`,
                }}
              />
            </div>
          )}

          {/* 5 Vehicles */}
          {vehicles.map((vehicle) => {
            const leftPct = (vehicle.positionM / HIGHWAY_TRACK_LENGTH_M) * 90 + 5;
            const topPct = LANE_TOP_PERCENT[vehicle.lane];
            const isWaveReached =
              waveState?.reachedVids.includes(vehicle.vid) ?? false;

            const bodyTone =
              vehicle.status === "BRAKING"
                ? "bg-gradient-to-r from-red-900 via-red-600 to-rose-400 border-red-200 shadow-[0_0_16px_rgba(239,68,68,0.85)]"
                : vehicle.status === "STOPPED"
                  ? "bg-gradient-to-r from-red-950 to-red-800 border-red-300"
                  : vehicle.status === "ALERTED"
                    ? "bg-gradient-to-r from-amber-800 via-amber-600 to-amber-400 border-amber-200 shadow-[0_0_14px_rgba(245,158,11,0.75)]"
                    : vehicle.role === "LEAD"
                      ? "bg-gradient-to-r from-blue-800 via-blue-600 to-sky-400 border-blue-200"
                      : "bg-gradient-to-r from-slate-700 via-slate-500 to-slate-400 border-slate-200";

            const statusBadgeClass =
              vehicle.status === "BRAKING" || vehicle.status === "STOPPED"
                ? "border-rose-400/50 bg-rose-950/90 text-rose-100"
                : vehicle.status === "ALERTED"
                  ? "border-amber-400/50 bg-amber-950/90 text-amber-100"
                  : "border-slate-600/80 bg-slate-950/90 text-slate-100";

            return (
              <div
                key={vehicle.vid}
                className="absolute z-[6] flex -translate-x-1/2 -translate-y-1/2 flex-col items-center gap-1 transition-[top] duration-200"
                style={{ left: `${leftPct}%`, top: `${topPct}%` }}
                title={`${vehicle.label} (${vehicle.vid}) • ${msToKmh(vehicle.speedMs)} km/h`}
              >
                <span
                  className={`rounded border px-2 py-0.5 text-[10px] font-bold tracking-wide whitespace-nowrap shadow-xs ${
                    isWaveReached
                      ? "border-amber-400/80 bg-slate-950/95 text-amber-200"
                      : "border-slate-600/80 bg-slate-950/90 text-white"
                  }`}
                >
                  {vehicle.shortLabel}
                </span>

                <div
                  className={`relative flex h-6 w-12 items-center justify-center rounded-l-md rounded-r-lg border shadow-md ${bodyTone}`}
                >
                  {(vehicle.v2vShieldActive || isWaveReached) && (
                    <span
                      className={`pointer-events-none absolute -inset-2.5 rounded-full border-2 border-emerald-400/90 ${styles.v2vRing}`}
                    />
                  )}

                  {/* Headlight beam scaled by fog visibility */}
                  <div
                    className={`pointer-events-none absolute top-1/2 left-[47px] -z-10 h-9 -translate-y-1/2 ${styles.headlightCone}`}
                    style={{
                      width: `${headlightLengthPx}px`,
                      opacity: vehicle.status === "STOPPED" ? 0.3 : 0.9,
                    }}
                  />

                  {/* Tail brake lights */}
                  <div className="absolute top-1 bottom-1 -left-1 flex w-1 flex-col justify-between">
                    <span
                      className={`h-1.5 w-1 rounded-sm ${
                        vehicle.brakeLightsOn
                          ? "bg-red-500 shadow-[-4px_0_10px_2px_rgba(239,68,68,0.95)]"
                          : "bg-red-950"
                      }`}
                    />
                    <span
                      className={`h-1.5 w-1 rounded-sm ${
                        vehicle.brakeLightsOn
                          ? "bg-red-500 shadow-[-4px_0_10px_2px_rgba(239,68,68,0.95)]"
                          : "bg-red-950"
                      }`}
                    />
                  </div>

                  {/* Windshield */}
                  <div className="ml-2.5 h-3.5 w-3 rounded-sm bg-slate-950/80" />
                </div>

                <span
                  className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold whitespace-nowrap tabular-nums ${statusBadgeClass}`}
                >
                  {msToKmh(vehicle.speedMs)} km/h • {vehicle.status}
                </span>
              </div>
            );
          })}
        </div>

        {/* Distance Axis */}
        <div className="mt-2.5 flex justify-between px-1 font-mono text-[11px] font-medium text-slate-500 tabular-nums dark:text-slate-400">
          <span>0m</span>
          <span>80m</span>
          <span>160m</span>
          <span>240m</span>
          <span>{HIGHWAY_TRACK_LENGTH_M}m</span>
        </div>
      </div>

      {/* Calm Hindi + English Banner via getClipCaption */}
      {activeBanner && activeCaption && bannerTheme && (
        <div
          className={`flex flex-col gap-1.5 rounded-xl border px-5 py-4 text-slate-900 transition-colors dark:text-slate-100 ${bannerTheme.container}`}
          role="status"
          aria-live="polite"
        >
          <div
            className={`flex flex-wrap items-center justify-between gap-2 text-xs font-semibold ${bannerTheme.header}`}
          >
            <span className="inline-flex items-center gap-2">
              <BannerIcon
                className={`h-4 w-4 shrink-0 ${bannerTheme.iconColor}`}
                aria-hidden="true"
              />
              <Volume2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>
                Active Alert •{" "}
                <span className="font-mono">{activeBanner.clipKey}</span> (
                {activeBanner.urgency})
              </span>
            </span>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${bannerTheme.chip}`}
            >
              <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
              {activeBanner.sourceVid} • {activeBanner.distanceM}m •{" "}
              {displayedLatencyMs !== null
                ? `Backend decision time: ${displayedLatencyMs} ms`
                : activeBanner.fromBackend
                  ? "Backend simAlerts"
                  : "Offline preview"}
            </span>
          </div>
          <p className="text-base font-bold leading-snug text-slate-900 dark:text-slate-50">
            {activeCaption.hi}
          </p>
          <p className="text-sm text-slate-700 dark:text-slate-300">
            {activeCaption.en}
          </p>
        </div>
      )}

      {/* Slim 5-Item Recent Events Feed */}
      <div className="flex flex-col gap-2.5 rounded-xl border border-slate-200/90 bg-slate-50/80 p-4 transition-colors dark:border-slate-800 dark:bg-slate-950/55">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-[11px] font-bold tracking-[0.08em] text-slate-500 uppercase dark:text-slate-400">
            <Activity className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            Recent Events
          </span>
          <span className="font-mono text-[11px] font-medium text-slate-400 tabular-nums dark:text-slate-500">
            Latest {recentEvents.length} of 5
          </span>
        </div>

        {recentEvents.length === 0 ? (
          <div className="flex items-center gap-2.5 rounded-lg border border-dashed border-slate-200 bg-white/70 px-3.5 py-3 text-xs text-slate-500 dark:border-slate-800 dark:bg-slate-900/50 dark:text-slate-400">
            <CheckCircle2
              className="h-4 w-4 shrink-0 text-emerald-500/80"
              aria-hidden="true"
            />
            <span>
              No events yet. Trigger a speed drop or test crash on{" "}
              <span className="font-mono font-semibold text-slate-700 dark:text-slate-300">
                c01
              </span>{" "}
              to start.
            </span>
          </div>
        ) : (
          <ul className="flex flex-col divide-y divide-slate-200/80 rounded-xl border border-slate-200/90 bg-white dark:divide-slate-800/80 dark:border-slate-800 dark:bg-slate-900/90">
            {recentEvents.map((entry) => {
              const badgeStyle =
                entry.urgency === "critical"
                  ? "border-rose-200 bg-rose-50 text-rose-800 dark:border-rose-500/30 dark:bg-rose-950/55 dark:text-rose-300"
                  : entry.urgency === "warning"
                    ? "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-950/55 dark:text-amber-300"
                    : entry.title.toLowerCase() === "connected"
                      ? "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-950/50 dark:text-emerald-300"
                      : "border-slate-200 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300";

              return (
                <li
                  key={entry.id}
                  className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs transition-colors hover:bg-slate-50/70 dark:hover:bg-slate-800/40"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span
                      className={`shrink-0 rounded-md border px-2 py-0.5 text-[10px] font-bold tracking-wide uppercase ${badgeStyle}`}
                    >
                      {entry.title}
                    </span>
                    <span className="truncate font-medium text-slate-800 dark:text-slate-200">
                      {entry.summary}
                    </span>
                  </div>
                  <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                    <Clock
                      className="h-3 w-3 shrink-0 opacity-70"
                      aria-hidden="true"
                    />
                    {new Date(entry.timestamp).toLocaleTimeString()}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
