"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertOctagon,
  CheckCircle2,
  Clock,
  CloudFog,
  Play,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Volume2,
} from "lucide-react";
import {
  buildWsUrl,
  generateUuidV4,
  getClipCaption,
  isSimAlertsFrame,
  kmhToMs,
  msToKmh,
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
  DEFAULT_COMPARISON_VISIBILITY_M,
  positionMToLatLon,
  SIM_RUN_ID_NO_APP,
  SIM_RUN_ID_WITH_APP,
  SIM_TICK_INTERVAL_MS,
  VEHICLE_LENGTH_M,
  WSS_URL,
} from "./config";
import styles from "./Simulator.module.css";
import type {
  ComparisonActiveCue,
  ComparisonLaneState,
  ComparisonPhase,
  ComparisonVehicleState,
  ComparisonViewProps,
  WsConnectionState,
} from "./types";

const COMPARISON_TRACK_M = 240;
const LEAD_BRAKE_START_S = 0.4;
const LOCAL_FALLBACK_LATENCY_S = 0.14;
const OFFLINE_GRACE_S = 0.75;
const LEAD_DECEL_MPS2 = 9.2;
const BASELINE_HUMAN_REACTION_S = 1.15;
const BASELINE_BRAKE_DECEL_MPS2 = 7.6;
const KAVACH_AUDIO_REACTION_S = 0.42;
const KAVACH_BRAKE_DECEL_MPS2 = 8.3;
const INITIAL_SPEED_MS = kmhToMs(90);

interface SimRuntime {
  simTimeS: number;
  baseline: ComparisonVehicleState[];
  kavach: ComparisonVehicleState[];
  baselineSeenAt: Record<string, number | null>;
  kavachAlertedAt: Record<string, number | null>;
  hazardSentBaseline: boolean;
  hazardSentKavach: boolean;
  completedEmitted: boolean;
}

function createInitialLaneVehicles(): ComparisonVehicleState[] {
  const specs = [
    { carNumber: 1, vid: "c01", label: "c01 • Car 1", positionM: 170 },
    { carNumber: 2, vid: "c02", label: "c02 • Car 2", positionM: 138 },
    { carNumber: 3, vid: "c03", label: "c03 • Car 3", positionM: 106 },
    { carNumber: 4, vid: "c04", label: "c04 • Car 4", positionM: 74 },
    { carNumber: 5, vid: "c05", label: "c05 • Car 5", positionM: 42 },
  ];

  return specs.map((spec, index) => {
    const coords = positionMToLatLon(spec.positionM, CORRIDOR_HEADING_DEG);
    return {
      carNumber: spec.carNumber,
      vid: spec.vid,
      label: spec.label,
      positionM: spec.positionM,
      speedMs: INITIAL_SPEED_MS,
      initialSpeedMs: INITIAL_SPEED_MS,
      heading: CORRIDOR_HEADING_DEG,
      lat: coords.lat,
      lon: coords.lon,
      status: "CRUISING",
      brakingStartedAtS: null,
      stoppedAtS: null,
      collidedWithVid: null,
      alertReceivedAtS: null,
      gapAheadM:
        index === 0
          ? null
          : Number(
              (
                specs[index - 1].positionM -
                spec.positionM -
                VEHICLE_LENGTH_M
              ).toFixed(1),
            ),
    };
  });
}

function createInitialRuntime(): SimRuntime {
  return {
    simTimeS: 0,
    baseline: createInitialLaneVehicles(),
    kavach: createInitialLaneVehicles(),
    baselineSeenAt: {},
    kavachAlertedAt: {},
    hazardSentBaseline: false,
    hazardSentKavach: false,
    completedEmitted: false,
  };
}

function toSimVehicleStates(
  vehicles: ComparisonVehicleState[],
): SimVehicleState[] {
  return vehicles.map((v) => ({
    vid: v.vid,
    lat: v.lat,
    lon: v.lon,
    heading: v.heading,
    speed: Number(Math.max(0, Math.min(60, v.speedMs)).toFixed(2)),
  }));
}

function computeLaneMetrics(vehicles: ComparisonVehicleState[]) {
  const collisions = vehicles.filter((v) => v.status === "COLLIDED").length;
  const gaps = vehicles
    .map((v) => v.gapAheadM)
    .filter((g): g is number => g !== null);
  const minGapM = gaps.length > 0 ? Math.max(0, Math.min(...gaps)) : 0;

  const reactionTimes = vehicles
    .slice(1)
    .map((v) =>
      v.brakingStartedAtS !== null
        ? Math.max(0, v.brakingStartedAtS - LEAD_BRAKE_START_S)
        : null,
    )
    .filter((t): t is number => t !== null);

  const avgReactionTimeS =
    reactionTimes.length > 0
      ? reactionTimes.reduce((acc, cur) => acc + cur, 0) / reactionTimes.length
      : null;

  const stoppedCount = vehicles.filter(
    (v) => v.status === "STOPPED" || v.status === "COLLIDED",
  ).length;

  return {
    collisions,
    minGapM: Number(minGapM.toFixed(1)),
    avgReactionTimeS:
      avgReactionTimeS !== null ? Number(avgReactionTimeS.toFixed(2)) : null,
    stoppedCount,
  };
}

function computeStoppingDistanceSavedM(
  baseline: ComparisonVehicleState[],
  kavach: ComparisonVehicleState[],
  simTimeS: number,
): number {
  const perCarSaved: number[] = [];

  for (let i = 1; i < kavach.length; i += 1) {
    const kCar = kavach[i];
    const bCar = baseline[i];
    if (kCar.brakingStartedAtS === null) continue;

    const baselineDecisionS =
      bCar.brakingStartedAtS ??
      (bCar.status === "COLLIDED" && bCar.stoppedAtS !== null
        ? bCar.stoppedAtS
        : simTimeS);

    const deltaS = Math.max(0, baselineDecisionS - kCar.brakingStartedAtS);
    perCarSaved.push(deltaS * INITIAL_SPEED_MS);
  }

  if (perCarSaved.length === 0) return 0;
  const avgSaved =
    perCarSaved.reduce((sum, val) => sum + val, 0) / perCarSaved.length;
  return Number(avgSaved.toFixed(1));
}

function pickPrimaryAlert(alerts: SimAlertEntry[]): SimAlertEntry | null {
  if (alerts.length === 0) return null;
  const urgencyRank = { critical: 3, warning: 2, advisory: 1 } as const;
  return [...alerts].sort((a, b) => {
    const rankDiff = urgencyRank[b.urgency] - urgencyRank[a.urgency];
    if (rankDiff !== 0) return rankDiff;
    return a.distanceM - b.distanceM;
  })[0];
}

function stepPhysicsLane(
  vehicles: ComparisonVehicleState[],
  simTimeS: number,
  dt: number,
  mode: "BASELINE_VISUAL" | "DHUNDH_KAVACH_V2V",
  visibilityM: number,
  seenAtMap: Record<string, number | null>,
  kavachAlertedAt: Record<string, number | null>,
  allowOfflineFallback: boolean,
): ComparisonVehicleState[] {
  const next = vehicles.map((v) => ({ ...v }));

  for (let i = 0; i < next.length; i += 1) {
    const car = next[i];
    if (car.status === "COLLIDED" || car.status === "STOPPED") {
      car.speedMs = 0;
      continue;
    }

    // Lead vehicle (c01) initiates sudden braking at LEAD_BRAKE_START_S
    if (i === 0) {
      if (simTimeS >= LEAD_BRAKE_START_S) {
        if (car.brakingStartedAtS === null) {
          car.brakingStartedAtS = simTimeS;
        }
        car.status = "BRAKING";
        const speedMs = Math.max(0, car.speedMs - LEAD_DECEL_MPS2 * dt);
        car.speedMs = speedMs;
        car.positionM += speedMs * dt;
        if (speedMs <= 0.05) {
          car.speedMs = 0;
          car.status = "STOPPED";
          car.stoppedAtS = simTimeS;
        }
      } else {
        car.positionM += car.speedMs * dt;
      }
      const coords = positionMToLatLon(car.positionM, car.heading);
      car.lat = coords.lat;
      car.lon = coords.lon;
      continue;
    }

    const ahead = next[i - 1];
    const currentGapM = ahead.positionM - car.positionM - VEHICLE_LENGTH_M;

    if (mode === "BASELINE_VISUAL") {
      // Visual-only driver sees brake lights only within dense fog visibility
      const aheadHazardVisible =
        (ahead.status === "BRAKING" ||
          ahead.status === "STOPPED" ||
          ahead.status === "COLLIDED") &&
        currentGapM <= visibilityM;

      if (aheadHazardVisible && seenAtMap[car.vid] == null) {
        seenAtMap[car.vid] = simTimeS;
      }

      const seenAt = seenAtMap[car.vid];
      const shouldBrake =
        seenAt != null && simTimeS >= seenAt + BASELINE_HUMAN_REACTION_S;

      if (shouldBrake) {
        if (car.brakingStartedAtS === null) {
          car.brakingStartedAtS = simTimeS;
        }
        car.status = "BRAKING";
        const speedMs = Math.max(
          0,
          car.speedMs - BASELINE_BRAKE_DECEL_MPS2 * dt,
        );
        car.speedMs = speedMs;
        car.positionM += speedMs * dt;
        if (speedMs <= 0.05) {
          car.speedMs = 0;
          car.status = "STOPPED";
          car.stoppedAtS = simTimeS;
        }
      } else {
        car.positionM += car.speedMs * dt;
      }
    } else {
      // Dhundh Kavach: react directly to backend simAlerts for this vid
      let alertTimeS = kavachAlertedAt[car.vid] ?? null;

      // Offline/grace fallback only when WS is offline or silent past grace window
      if (alertTimeS === null && allowOfflineFallback) {
        const fallbackAtS = LEAD_BRAKE_START_S + LOCAL_FALLBACK_LATENCY_S;
        if (simTimeS >= fallbackAtS) {
          alertTimeS = simTimeS;
          kavachAlertedAt[car.vid] = alertTimeS;
        }
      }

      if (alertTimeS !== null && car.alertReceivedAtS === null) {
        car.alertReceivedAtS = alertTimeS;
        car.status = "ALERTED";
      }

      const staggerDelayS = (i - 1) * 0.04;
      const shouldBrake =
        alertTimeS !== null &&
        simTimeS >= alertTimeS + KAVACH_AUDIO_REACTION_S + staggerDelayS;

      if (shouldBrake) {
        if (car.brakingStartedAtS === null) {
          car.brakingStartedAtS = simTimeS;
        }
        car.status = "BRAKING";
        const speedMs = Math.max(0, car.speedMs - KAVACH_BRAKE_DECEL_MPS2 * dt);
        car.speedMs = speedMs;
        car.positionM += speedMs * dt;
        if (speedMs <= 0.05) {
          car.speedMs = 0;
          car.status = "STOPPED";
          car.stoppedAtS = simTimeS;
        }
      } else {
        car.positionM += car.speedMs * dt;
      }
    }

    const postGapM = ahead.positionM - car.positionM - VEHICLE_LENGTH_M;
    if (postGapM <= 0) {
      car.positionM = ahead.positionM - VEHICLE_LENGTH_M;
      car.speedMs = 0;
      car.status = "COLLIDED";
      car.collidedWithVid = ahead.vid;
      car.stoppedAtS = simTimeS;
      car.gapAheadM = 0;
    } else {
      car.gapAheadM = Number(postGapM.toFixed(1));
    }

    const coords = positionMToLatLon(car.positionM, car.heading);
    car.lat = coords.lat;
    car.lon = coords.lon;
  }

  return next;
}

export function ComparisonView({
  wssUrl,
  initialVisibilityM = DEFAULT_COMPARISON_VISIBILITY_M,
  onSimulationComplete,
  externalStatus,
  lastServerLatencyMs,
  onSendSimTick,
  onSubscribeSimAlerts,
  onPlayClip,
  onReconnect,
  className,
}: ComparisonViewProps) {
  const endpoint = wssUrl || WSS_URL;
  const isExternallyManaged = externalStatus !== undefined;
  const visibilityM = initialVisibilityM;

  const [internalStatus, setInternalStatus] =
    useState<WsConnectionState>("CONNECTING");
  const wsStatus = externalStatus ?? internalStatus;

  const [phase, setPhase] = useState<ComparisonPhase>("IDLE");
  const [simTimeS, setSimTimeS] = useState<number>(0);
  const [activeCue, setActiveCue] = useState<ComparisonActiveCue | null>(null);
  const [localLatencyMs, setLocalLatencyMs] = useState<number | null>(null);

  const displayedLatencyMs = localLatencyMs ?? lastServerLatencyMs ?? null;

  const [lanes, setLanes] = useState<{
    baseline: ComparisonLaneState;
    kavach: ComparisonLaneState;
  }>(() => {
    const initial = createInitialRuntime();
    return {
      baseline: {
        runId: SIM_RUN_ID_NO_APP,
        mode: "BASELINE_VISUAL",
        vehicles: initial.baseline,
        metrics: computeLaneMetrics(initial.baseline),
      },
      kavach: {
        runId: SIM_RUN_ID_WITH_APP,
        mode: "DHUNDH_KAVACH_V2V",
        vehicles: initial.kavach,
        metrics: computeLaneMetrics(initial.kavach),
      },
    };
  });

  const runtimeRef = useRef<SimRuntime>(createInitialRuntime());
  const phaseRef = useRef<ComparisonPhase>(phase);
  const visibilityRef = useRef<number>(visibilityM);
  const wsStatusRef = useRef<WsConnectionState>(wsStatus);
  const onCompleteRef = useRef(onSimulationComplete);
  const onPlayClipRef = useRef(onPlayClip);
  const onSendSimTickRef = useRef(onSendSimTick);
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unmountedRef = useRef<boolean>(false);
  const audioTriggeredForRunRef = useRef<boolean>(false);
  const localLatencyRef = useRef<number | null>(null);

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  useEffect(() => {
    visibilityRef.current = visibilityM;
  }, [visibilityM]);

  useEffect(() => {
    wsStatusRef.current = wsStatus;
  }, [wsStatus]);

  useEffect(() => {
    onCompleteRef.current = onSimulationComplete;
  }, [onSimulationComplete]);

  useEffect(() => {
    onPlayClipRef.current = onPlayClip;
  }, [onPlayClip]);

  useEffect(() => {
    onSendSimTickRef.current = onSendSimTick;
  }, [onSendSimTick]);

  useEffect(() => {
    localLatencyRef.current = localLatencyMs;
  }, [localLatencyMs]);

  const syncStateFromRuntime = useCallback(() => {
    const rt = runtimeRef.current;
    setSimTimeS(Number(rt.simTimeS.toFixed(2)));
    setLanes({
      baseline: {
        runId: SIM_RUN_ID_NO_APP,
        mode: "BASELINE_VISUAL",
        vehicles: rt.baseline,
        metrics: computeLaneMetrics(rt.baseline),
      },
      kavach: {
        runId: SIM_RUN_ID_WITH_APP,
        mode: "DHUNDH_KAVACH_V2V",
        vehicles: rt.kavach,
        metrics: computeLaneMetrics(rt.kavach),
      },
    });
  }, []);

  const dispatchSimTick = useCallback((tick: SimTickFrame): boolean => {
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

  const emitBothSimTicks = useCallback(
    (forceBrakeHazard = false) => {
      const rt = runtimeRef.current;
      const nowMs = Date.now();
      const leadBraking = rt.simTimeS >= LEAD_BRAKE_START_S;

      const baselineHazards: SimHazardInput[] = [];
      if ((forceBrakeHazard || leadBraking) && !rt.hazardSentBaseline) {
        rt.hazardSentBaseline = true;
        baselineHazards.push({
          vid: "c01",
          kind: "brake",
          peak: 7.9,
          durationMs: 640,
          gpsConfirmed: true,
        });
      }

      const kavachHazards: SimHazardInput[] = [];
      if ((forceBrakeHazard || leadBraking) && !rt.hazardSentKavach) {
        rt.hazardSentKavach = true;
        kavachHazards.push({
          vid: "c01",
          kind: "brake",
          peak: 7.9,
          durationMs: 640,
          gpsConfirmed: true,
        });
      }

      const baselineFrame: SimTickFrame = {
        type: "simTick",
        runId: SIM_RUN_ID_NO_APP,
        t: nowMs,
        vehicles: toSimVehicleStates(rt.baseline),
        ...(baselineHazards.length > 0 ? { hazards: baselineHazards } : {}),
      };

      const kavachFrame: SimTickFrame = {
        type: "simTick",
        runId: SIM_RUN_ID_WITH_APP,
        t: nowMs,
        vehicles: toSimVehicleStates(rt.kavach),
        ...(kavachHazards.length > 0 ? { hazards: kavachHazards } : {}),
      };

      dispatchSimTick(baselineFrame);
      dispatchSimTick(kavachFrame);
    },
    [dispatchSimTick],
  );

  const playCueOnce = useCallback((clipKey: string) => {
    if (audioTriggeredForRunRef.current) return;
    audioTriggeredForRunRef.current = true;
    playClipAudio(clipKey, {
      muted: false,
      withSynthTone: true,
      onPlayExternal: onPlayClipRef.current,
    });
  }, []);

  /**
   * Handles incoming Protocol v1.1 `simAlerts` frames.
   * Intentionally ignores `run_no_app_01` and feeds `run_with_app_01` directly
   * into the braking reaction model.
   */
  const handleSimAlertsFrame = useCallback(
    (frame: SimAlertsFrame) => {
      if (phaseRef.current !== "RUNNING") return;
      if (frame.runId !== SIM_RUN_ID_WITH_APP) {
        // Left panel ("Without Dhundh Kavach") deliberately ignores simAlerts.
        return;
      }

      setLocalLatencyMs(frame.serverLatencyMs);
      localLatencyRef.current = frame.serverLatencyMs;

      if (frame.alerts.length === 0) return;

      const rt = runtimeRef.current;
      for (const alert of frame.alerts) {
        if (rt.kavachAlertedAt[alert.vid] == null) {
          rt.kavachAlertedAt[alert.vid] = rt.simTimeS;
        }
      }

      const primary = pickPrimaryAlert(frame.alerts);
      if (primary) {
        setActiveCue({
          clipKey: primary.clipKey,
          manualKind: primary.manualKind,
          urgency: primary.urgency,
          sourceVid: "c01",
          distanceM: primary.distanceM,
          triggeredAtS: rt.simTimeS,
          fromBackend: true,
        });
        playCueOnce(primary.clipKey);
      }
    },
    [playCueOnce],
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
    if (!endpoint.trim()) {
      setInternalStatus("ERROR");
      return;
    }

    setInternalStatus("CONNECTING");

    let ws: WebSocket;
    try {
      const url = buildWsUrl({
        baseUrl: endpoint,
        sid: generateUuidV4(),
        role: "sim",
      });
      ws = new WebSocket(url);
    } catch {
      setInternalStatus("ERROR");
      return;
    }
    wsRef.current = ws;

    ws.onopen = () => {
      if (unmountedRef.current) return;
      setInternalStatus("CONNECTED");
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
      setInternalStatus("ERROR");
    };

    ws.onclose = () => {
      if (unmountedRef.current) return;
      setInternalStatus("RECONNECTING");
      clearReconnectTimer();
      reconnectTimerRef.current = setTimeout(() => {
        if (!unmountedRef.current) {
          connectSocket();
        }
      }, 3000);
    };
  }, [
    clearReconnectTimer,
    endpoint,
    handleSimAlertsFrame,
    isExternallyManaged,
    onReconnect,
  ]);

  // Manage standalone role=sim WebSocket when not externally managed
  useEffect(() => {
    unmountedRef.current = false;
    if (!isExternallyManaged) {
      connectSocket();
    }
    return () => {
      unmountedRef.current = true;
      clearReconnectTimer();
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
  }, [clearReconnectTimer, connectSocket, isExternallyManaged]);

  // Subscribe to parent `simAlerts` stream when provided
  useEffect(() => {
    if (!onSubscribeSimAlerts) return;
    return onSubscribeSimAlerts(handleSimAlertsFrame);
  }, [onSubscribeSimAlerts, handleSimAlertsFrame]);

  // 5 Hz (200ms) Protocol v1.1 `simTick` publisher while running
  useEffect(() => {
    if (phase !== "RUNNING") return;
    emitBothSimTicks(false);
    const intervalId = setInterval(() => {
      if (phaseRef.current !== "RUNNING") return;
      emitBothSimTicks(false);
    }, SIM_TICK_INTERVAL_MS);
    return () => clearInterval(intervalId);
  }, [phase, emitBothSimTicks]);

  const resetComparison = useCallback(() => {
    stopActiveAlertAudio();
    audioTriggeredForRunRef.current = false;
    runtimeRef.current = createInitialRuntime();
    setPhase("IDLE");
    setActiveCue(null);
    setLocalLatencyMs(null);
    syncStateFromRuntime();
  }, [syncStateFromRuntime]);

  const startComparison = useCallback(() => {
    // Unlock mobile/browser audio inside user gesture handler
    unlockBrowserAudio();
    stopActiveAlertAudio();
    audioTriggeredForRunRef.current = false;
    runtimeRef.current = createInitialRuntime();
    setLocalLatencyMs(null);
    localLatencyRef.current = null;
    setActiveCue(null);
    setPhase("RUNNING");
    syncStateFromRuntime();
  }, [syncStateFromRuntime]);

  // Synchronized split-screen physics animation loop
  useEffect(() => {
    if (phase !== "RUNNING") return;

    let rafId = 0;
    let lastTs = performance.now();

    const tick = (now: number) => {
      if (phaseRef.current !== "RUNNING") return;
      const dt = Math.min(0.035, Math.max(0.004, (now - lastTs) / 1000));
      lastTs = now;

      const rt = runtimeRef.current;
      const prevTimeS = rt.simTimeS;
      rt.simTimeS += dt;

      // Immediately dispatch brake hazard simTick right when c01 begins braking
      if (prevTimeS < LEAD_BRAKE_START_S && rt.simTimeS >= LEAD_BRAKE_START_S) {
        emitBothSimTicks(true);
      }

      const isConnected = wsStatusRef.current === "CONNECTED";
      const allowOfflineFallback =
        !isConnected || rt.simTimeS >= LEAD_BRAKE_START_S + OFFLINE_GRACE_S;

      rt.baseline = stepPhysicsLane(
        rt.baseline,
        rt.simTimeS,
        dt,
        "BASELINE_VISUAL",
        visibilityRef.current,
        rt.baselineSeenAt,
        rt.kavachAlertedAt,
        false,
      );

      rt.kavach = stepPhysicsLane(
        rt.kavach,
        rt.simTimeS,
        dt,
        "DHUNDH_KAVACH_V2V",
        visibilityRef.current,
        rt.baselineSeenAt,
        rt.kavachAlertedAt,
        allowOfflineFallback,
      );

      // If offline fallback kicked in before any backend simAlert arrived, set calm local cue
      const anyKavachAlerted = rt.kavach
        .slice(1)
        .some((v) => v.alertReceivedAtS !== null);
      if (anyKavachAlerted && !audioTriggeredForRunRef.current) {
        const fallbackClip =
          visibilityRef.current <= 35 ? "hz_brake_150" : "hz_brake_300";
        setActiveCue({
          clipKey: fallbackClip,
          urgency: "critical",
          sourceVid: "c01",
          distanceM: Math.max(30, visibilityRef.current * 2),
          triggeredAtS: rt.simTimeS,
          fromBackend: false,
        });
        playCueOnce(fallbackClip);
      }

      const baselineAllDone = rt.baseline.every(
        (v) => v.status === "STOPPED" || v.status === "COLLIDED",
      );
      const kavachAllDone = rt.kavach.every(
        (v) => v.status === "STOPPED" || v.status === "COLLIDED",
      );

      syncStateFromRuntime();

      if ((baselineAllDone && kavachAllDone) || rt.simTimeS >= 10) {
        setPhase("COMPLETED");
        if (!rt.completedEmitted) {
          rt.completedEmitted = true;
          const bMetrics = computeLaneMetrics(rt.baseline);
          const kMetrics = computeLaneMetrics(rt.kavach);
          const reactionSaved =
            bMetrics.avgReactionTimeS !== null &&
            kMetrics.avgReactionTimeS !== null
              ? Math.max(0, bMetrics.avgReactionTimeS - kMetrics.avgReactionTimeS)
              : 0;
          const distSaved = computeStoppingDistanceSavedM(
            rt.baseline,
            rt.kavach,
            rt.simTimeS,
          );

          onCompleteRef.current?.({
            visibilityM: visibilityRef.current,
            baselineCollisions: bMetrics.collisions,
            kavachCollisions: kMetrics.collisions,
            collisionsPrevented: Math.max(
              0,
              bMetrics.collisions - kMetrics.collisions,
            ),
            stoppingDistanceSavedM: distSaved,
            reactionTimeSavedS: Number(reactionSaved.toFixed(2)),
            kavachMinGapM: kMetrics.minGapM,
            serverLatencyMs: localLatencyRef.current,
          });
        }
        return;
      }

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [emitBothSimTicks, phase, playCueOnce, syncStateFromRuntime]);

  const fogOpacity = useMemo(() => {
    const normalized = Math.max(0, Math.min(1, (80 - visibilityM) / 65));
    return Number((0.24 + normalized * 0.62).toFixed(2));
  }, [visibilityM]);

  const stoppingDistanceSavedM = useMemo(
    () =>
      computeStoppingDistanceSavedM(
        lanes.baseline.vehicles,
        lanes.kavach.vehicles,
        simTimeS,
      ),
    [lanes.baseline.vehicles, lanes.kavach.vehicles, simTimeS],
  );

  const collisionsPrevented = Math.max(
    0,
    lanes.baseline.metrics.collisions - lanes.kavach.metrics.collisions,
  );

  const activeCaption = useMemo(() => {
    if (!activeCue) return null;
    return getClipCaption(activeCue.clipKey, activeCue.manualKind);
  }, [activeCue]);

  const phaseBadge =
    phase === "RUNNING"
      ? {
          label: `Live • ${simTimeS.toFixed(1)}s`,
          className:
            "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-500/35 dark:bg-amber-950/50 dark:text-amber-300",
          dotClass: "bg-amber-500 animate-pulse",
        }
      : phase === "COMPLETED"
        ? {
            label: `Complete • ${simTimeS.toFixed(1)}s`,
            className:
              "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-500/35 dark:bg-emerald-950/50 dark:text-emerald-300",
            dotClass: "bg-emerald-500",
          }
        : {
            label: "Ready • 90 km/h",
            className:
              "border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-300",
            dotClass: "bg-slate-400 dark:bg-slate-500",
          };

  return (
    <section
      className={`flex flex-col gap-6 rounded-2xl border border-slate-200/90 bg-white p-6 text-slate-900 shadow-sm ring-1 ring-slate-950/[0.03] transition-colors dark:border-slate-800/90 dark:bg-slate-900/95 dark:text-slate-100 dark:shadow-none dark:ring-white/[0.04] sm:p-7 ${className ?? ""}`}
    >
      {/* Clean Header */}
      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-200/80 pb-5 dark:border-slate-800 sm:items-center">
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-xl font-bold tracking-tight text-slate-900 dark:text-slate-50">
              Without vs. With Dhundh Kavach
            </h2>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-semibold tracking-wide uppercase tabular-nums ${phaseBadge.className}`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${phaseBadge.dotClass}`}
              />
              {phaseBadge.label}
            </span>
          </div>
          <p className="text-sm leading-relaxed text-slate-600 dark:text-slate-400">
            Side-by-side 5-car convoy at{" "}
            <span className="font-semibold text-slate-800 tabular-nums dark:text-slate-200">
              90 km/h
            </span>{" "}
            on Yamuna Expressway when{" "}
            <span className="font-mono text-xs font-semibold text-slate-800 dark:text-slate-200">
              c01
            </span>{" "}
            slows abruptly in{" "}
            <span className="font-semibold text-slate-800 tabular-nums dark:text-slate-200">
              {visibilityM}m
            </span>{" "}
            dense fog.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={startComparison}
            className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white shadow-sm ring-1 ring-emerald-700/20 transition hover:bg-emerald-700 active:scale-[0.98] dark:bg-emerald-500 dark:text-slate-950 dark:ring-emerald-400/30 dark:hover:bg-emerald-400"
          >
            <Play className="h-4 w-4 fill-current" aria-hidden="true" />
            <span>Run Synchronized Demo</span>
          </button>

          <button
            type="button"
            onClick={resetComparison}
            className="inline-flex items-center gap-2 rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 shadow-xs transition hover:border-slate-400/80 hover:bg-slate-50 hover:text-slate-900 active:scale-[0.98] dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-200 dark:hover:border-slate-600 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            <RotateCcw className="h-4 w-4" aria-hidden="true" />
            <span>Reset</span>
          </button>
        </div>
      </header>

      {/* 2 Spacious Headline KPI Cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div className="flex items-center justify-between gap-4 rounded-xl border border-emerald-200/80 bg-emerald-50/75 px-5 py-4 transition-colors dark:border-emerald-500/25 dark:bg-emerald-950/35">
          <div className="flex items-center gap-3.5">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-100 text-emerald-700 ring-1 ring-emerald-200/80 dark:bg-emerald-500/15 dark:text-emerald-300 dark:ring-emerald-400/20">
              <ShieldCheck className="h-5 w-5" aria-hidden="true" />
            </span>
            <div className="flex flex-col gap-0.5">
              <span className="text-[11px] font-bold tracking-[0.08em] text-emerald-800 uppercase dark:text-emerald-300">
                Collisions Prevented
              </span>
              <span className="text-xs text-emerald-700/85 dark:text-emerald-200/70">
                Chain-reaction impacts avoided
              </span>
            </div>
          </div>
          <span className="font-mono text-3xl font-extrabold tracking-tight text-emerald-950 tabular-nums dark:text-emerald-50">
            {collisionsPrevented}
          </span>
        </div>

        <div className="flex items-center justify-between gap-4 rounded-xl border border-slate-200/90 bg-slate-50/90 px-5 py-4 transition-colors dark:border-slate-700/80 dark:bg-slate-800/50">
          <div className="flex items-center gap-3.5">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white text-emerald-700 shadow-xs ring-1 ring-slate-200/90 dark:bg-slate-900 dark:text-emerald-400 dark:shadow-none dark:ring-slate-700">
              <Activity className="h-5 w-5" aria-hidden="true" />
            </span>
            <div className="flex flex-col gap-0.5">
              <span className="text-[11px] font-bold tracking-[0.08em] text-slate-700 uppercase dark:text-slate-300">
                Stopping Distance Saved
              </span>
              <span className="text-xs text-slate-500 dark:text-slate-400">
                Avg early margin per vehicle
              </span>
            </div>
          </div>
          <span className="font-mono text-3xl font-extrabold tracking-tight text-slate-900 tabular-nums dark:text-slate-50">
            {stoppingDistanceSavedM > 0
              ? `${stoppingDistanceSavedM.toFixed(1)}`
              : "0.0"}
            <span className="ml-1 text-base font-semibold text-slate-500 dark:text-slate-400">
              m
            </span>
          </span>
        </div>
      </div>

      {/* 2 Side-by-Side 2D Highway Panels */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        {/* LEFT PANEL: Without Dhundh Kavach (run_no_app_01) */}
        <article className="flex flex-col gap-3.5 rounded-2xl border border-slate-200/90 bg-slate-50/80 p-5 transition-colors dark:border-slate-800 dark:bg-slate-950/55">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ShieldAlert
                className="h-4.5 w-4.5 shrink-0 text-rose-600 dark:text-rose-400"
                aria-hidden="true"
              />
              <h3 className="text-sm font-bold tracking-tight text-slate-900 sm:text-base dark:text-slate-100">
                Without Dhundh Kavach
              </h3>
            </div>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-200 bg-rose-50 px-3 py-1 text-xs font-semibold text-rose-800 tabular-nums dark:border-rose-500/30 dark:bg-rose-950/50 dark:text-rose-300">
              <CloudFog className="h-3.5 w-3.5" aria-hidden="true" />
              {visibilityM}m Visibility
            </span>
          </div>

          <div className="relative h-36 overflow-hidden rounded-xl border border-slate-300 bg-gradient-to-b from-slate-800 via-slate-700 to-slate-800 shadow-inner dark:border-slate-700">
            {/* Subtle Shoulder Lines */}
            <div className="pointer-events-none absolute inset-x-0 top-2 h-px bg-white/20" />
            <div className="pointer-events-none absolute inset-x-0 bottom-2 h-px bg-white/20" />
            <div
              className="pointer-events-none absolute inset-x-0 top-1/2 h-0.5"
              style={{
                backgroundImage:
                  "repeating-linear-gradient(90deg, rgba(255,255,255,0.48) 0 20px, transparent 20px 40px)",
              }}
            />

            {/* Dense Fog Overlay */}
            <div
              className="pointer-events-none absolute inset-0 z-[4]"
              style={{
                background: `rgba(248, 250, 252, ${fogOpacity})`,
              }}
            />

            {lanes.baseline.vehicles.map((car, index) => {
              const leftPct = Math.max(
                4,
                Math.min(94, (car.positionM / COMPARISON_TRACK_M) * 90 + 4),
              );

              const bodyTone =
                car.status === "COLLIDED"
                  ? `bg-gradient-to-r from-red-950 to-red-700 border-2 border-red-400 shadow-[0_0_16px_rgba(239,68,68,0.95)] ${styles.collisionShake}`
                  : car.status === "BRAKING"
                    ? "bg-gradient-to-r from-red-900 to-red-500 border border-red-200"
                    : car.status === "STOPPED"
                      ? "bg-gradient-to-r from-red-950 to-red-800 border border-red-300"
                      : index === 0
                        ? "bg-gradient-to-r from-blue-800 to-sky-500 border border-blue-200"
                        : "bg-gradient-to-r from-slate-700 to-slate-400 border border-slate-200";

              return (
                <div
                  key={car.vid}
                  className="absolute top-[52%] z-[5] flex -translate-x-1/2 -translate-y-1/2 flex-col items-center gap-0.5"
                  style={{ left: `${leftPct}%` }}
                >
                  <span className="rounded bg-slate-950/90 px-1.5 py-0.5 text-[9px] font-bold tracking-wide text-white shadow-xs">
                    {car.vid}
                  </span>
                  <div
                    className={`relative flex h-5 w-10 items-center justify-center rounded-l-md rounded-r-lg ${bodyTone}`}
                  >
                    <div className="absolute top-0.5 bottom-0.5 -left-1 flex w-1 flex-col justify-between">
                      <span
                        className={`h-1.5 w-1 rounded-sm ${
                          car.status === "BRAKING" ||
                          car.status === "STOPPED" ||
                          car.status === "COLLIDED"
                            ? "bg-red-500 shadow-[-3px_0_8px_rgba(239,68,68,0.95)]"
                            : "bg-red-950"
                        }`}
                      />
                      <span
                        className={`h-1.5 w-1 rounded-sm ${
                          car.status === "BRAKING" ||
                          car.status === "STOPPED" ||
                          car.status === "COLLIDED"
                            ? "bg-red-500 shadow-[-3px_0_8px_rgba(239,68,68,0.95)]"
                            : "bg-red-950"
                        }`}
                      />
                    </div>
                    <div className="ml-2 h-3 w-2.5 rounded-sm bg-slate-950/80" />
                  </div>
                  <span className="rounded bg-slate-950/90 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-slate-100 tabular-nums">
                    {msToKmh(car.speedMs)} km/h
                  </span>
                  {car.status === "COLLIDED" && (
                    <span className="rounded bg-rose-600 px-1.5 py-px text-[8px] font-black tracking-wider text-white shadow-xs">
                      IMPACT
                    </span>
                  )}
                </div>
              );
            })}
          </div>

          {/* Crisp 1-line summary bar */}
          <div className="flex flex-wrap items-center justify-center gap-2.5 rounded-xl border border-rose-200/90 bg-rose-50/90 px-4 py-2.5 font-mono text-xs font-semibold text-rose-900 tabular-nums dark:border-rose-500/30 dark:bg-rose-950/40 dark:text-rose-200">
            {lanes.baseline.metrics.collisions > 0 ? (
              <AlertOctagon
                className="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400"
                aria-hidden="true"
              />
            ) : (
              <ShieldAlert
                className="h-4 w-4 shrink-0 text-rose-500 dark:text-rose-400"
                aria-hidden="true"
              />
            )}
            <span>Collisions: {lanes.baseline.metrics.collisions}</span>
            <span className="text-rose-300 dark:text-rose-700">•</span>
            <span>Min Gap: {lanes.baseline.metrics.minGapM}m</span>
          </div>
        </article>

        {/* RIGHT PANEL: With Dhundh Kavach (run_with_app_01) */}
        <article className="flex flex-col gap-3.5 rounded-2xl border border-emerald-200/80 bg-slate-50/80 p-5 transition-colors dark:border-emerald-500/25 dark:bg-slate-950/55">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ShieldCheck
                className="h-4.5 w-4.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                aria-hidden="true"
              />
              <h3 className="text-sm font-bold tracking-tight text-slate-900 sm:text-base dark:text-slate-100">
                With Dhundh Kavach
              </h3>
            </div>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-800 tabular-nums dark:border-emerald-500/30 dark:bg-emerald-950/50 dark:text-emerald-300">
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              1000m V2V Shield
            </span>
          </div>

          <div className="relative h-36 overflow-hidden rounded-xl border border-slate-300 bg-gradient-to-b from-slate-800 via-slate-700 to-slate-800 shadow-inner dark:border-slate-700">
            {/* Subtle Shoulder Lines */}
            <div className="pointer-events-none absolute inset-x-0 top-2 h-px bg-white/20" />
            <div className="pointer-events-none absolute inset-x-0 bottom-2 h-px bg-white/20" />
            <div
              className="pointer-events-none absolute inset-x-0 top-1/2 h-0.5"
              style={{
                backgroundImage:
                  "repeating-linear-gradient(90deg, rgba(255,255,255,0.48) 0 20px, transparent 20px 40px)",
              }}
            />

            {/* Identical Fog Density */}
            <div
              className="pointer-events-none absolute inset-0 z-[4]"
              style={{
                background: `rgba(248, 250, 252, ${fogOpacity})`,
              }}
            />

            {lanes.kavach.vehicles.map((car, index) => {
              const leftPct = Math.max(
                4,
                Math.min(94, (car.positionM / COMPARISON_TRACK_M) * 90 + 4),
              );

              const bodyTone =
                car.status === "ALERTED"
                  ? "bg-gradient-to-r from-amber-700 to-amber-400 border border-amber-200 shadow-[0_0_12px_rgba(245,158,11,0.75)]"
                  : car.status === "BRAKING"
                    ? "bg-gradient-to-r from-emerald-800 to-emerald-400 border border-emerald-200 shadow-[0_0_12px_rgba(16,185,129,0.65)]"
                    : car.status === "STOPPED"
                      ? "bg-gradient-to-r from-emerald-900 to-emerald-600 border border-emerald-300"
                      : index === 0
                        ? "bg-gradient-to-r from-blue-800 to-sky-500 border border-blue-200"
                        : "bg-gradient-to-r from-slate-700 to-slate-400 border border-slate-200";

              return (
                <div
                  key={car.vid}
                  className="absolute top-[52%] z-[5] flex -translate-x-1/2 -translate-y-1/2 flex-col items-center gap-0.5"
                  style={{ left: `${leftPct}%` }}
                >
                  <span className="rounded bg-slate-950/90 px-1.5 py-0.5 text-[9px] font-bold tracking-wide text-emerald-200 shadow-xs">
                    {car.vid}
                  </span>
                  <div
                    className={`relative flex h-5 w-10 items-center justify-center rounded-l-md rounded-r-lg ${bodyTone}`}
                  >
                    {(car.status === "ALERTED" ||
                      (index === 0 && activeCue !== null)) && (
                      <span
                        className={`pointer-events-none absolute -inset-2 rounded-full border-2 border-emerald-400/90 ${styles.v2vRing}`}
                      />
                    )}
                    <div className="absolute top-0.5 bottom-0.5 -left-1 flex w-1 flex-col justify-between">
                      <span
                        className={`h-1.5 w-1 rounded-sm ${
                          car.status === "BRAKING" ||
                          car.status === "STOPPED" ||
                          car.status === "ALERTED"
                            ? "bg-red-500 shadow-[-3px_0_8px_rgba(239,68,68,0.95)]"
                            : "bg-red-950"
                        }`}
                      />
                      <span
                        className={`h-1.5 w-1 rounded-sm ${
                          car.status === "BRAKING" ||
                          car.status === "STOPPED" ||
                          car.status === "ALERTED"
                            ? "bg-red-500 shadow-[-3px_0_8px_rgba(239,68,68,0.95)]"
                            : "bg-red-950"
                        }`}
                      />
                    </div>
                    <div className="ml-2 h-3 w-2.5 rounded-sm bg-slate-950/80" />
                  </div>
                  <span className="rounded bg-slate-950/90 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-slate-100 tabular-nums">
                    {msToKmh(car.speedMs)} km/h
                  </span>
                </div>
              );
            })}
          </div>

          {/* Crisp 1-line summary bar */}
          <div className="flex flex-wrap items-center justify-center gap-2.5 rounded-xl border border-emerald-200/90 bg-emerald-50/90 px-4 py-2.5 font-mono text-xs font-semibold text-emerald-900 tabular-nums dark:border-emerald-500/30 dark:bg-emerald-950/40 dark:text-emerald-200">
            {lanes.kavach.metrics.collisions === 0 ? (
              <CheckCircle2
                className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400"
                aria-hidden="true"
              />
            ) : (
              <AlertOctagon
                className="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400"
                aria-hidden="true"
              />
            )}
            <span>Collisions: {lanes.kavach.metrics.collisions}</span>
            <span className="text-emerald-300 dark:text-emerald-700">•</span>
            <span>Safe Gap: {lanes.kavach.metrics.minGapM}m</span>
          </div>
        </article>
      </div>

      {/* Calm Hindi/English Voice Caption (ONLY while running or completed) */}
      {(phase === "RUNNING" || phase === "COMPLETED") &&
        activeCue &&
        activeCaption && (
          <div
            className="flex flex-col gap-1.5 rounded-xl border border-emerald-200/90 bg-emerald-50/75 px-5 py-4 text-slate-900 transition-colors dark:border-emerald-500/30 dark:bg-emerald-950/35 dark:text-slate-100"
            role="status"
            aria-live="polite"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-semibold text-emerald-800 dark:text-emerald-300">
              <span className="inline-flex items-center gap-2">
                <Volume2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>
                  Voice Cue •{" "}
                  <span className="font-mono">{activeCue.clipKey}</span> (
                  {activeCue.urgency})
                </span>
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200/80 bg-white/80 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-slate-700 tabular-nums dark:border-emerald-500/25 dark:bg-slate-900/70 dark:text-slate-300">
                <Clock
                  className="h-3 w-3 shrink-0 text-emerald-600 dark:text-emerald-400"
                  aria-hidden="true"
                />
                {displayedLatencyMs !== null
                  ? `Backend decision time: ${displayedLatencyMs} ms`
                  : activeCue.fromBackend
                    ? "Verified backend alert"
                    : "Offline preview mode"}
              </span>
            </div>
            <p className="text-[15px] font-bold leading-snug text-slate-900 dark:text-slate-50">
              {activeCaption.hi}
            </p>
            <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
              {activeCaption.en}
            </p>
          </div>
        )}
    </section>
  );
}
