import type {
  AlertUrgency,
  DriverLanguage,
  HazardKind,
  ManualKind,
  SimAlertEntry,
  SimAlertsFrame,
  SimHazardInput,
  SimTickFrame,
  SimVehicleState,
} from "@dhundh-kavach/shared";

export type WsConnectionState =
  | "CONNECTING"
  | "CONNECTED"
  | "RECONNECTING"
  | "OFFLINE"
  | "ERROR";

export interface SimLogEntry {
  id: string;
  timestamp: number;
  title: string;
  summary: string;
  urgency?: AlertUrgency;
}

export interface SharedSimWsProps {
  /** Optional external WebSocket connection status from parent WebSocketContext. */
  externalStatus?: WsConnectionState;
  /** Most recent server decision latency reported by Protocol v1.1 `simAlerts`. */
  lastServerLatencyMs?: number | null;
  /** Optional external event log entries from parent WebSocketContext. */
  externalLogs?: SimLogEntry[];
  /** Optional dispatcher for Protocol v1.1 `simTick` frames. */
  onSendSimTick?: (tick: SimTickFrame) => boolean;
  /** Optional subscriber for Protocol v1.1 `simAlerts` frames. Returns unsubscribe fn. */
  onSubscribeSimAlerts?: (
    listener: (frame: SimAlertsFrame) => void,
  ) => () => void;
  /** Optional external audio playback handler for `/voice/${clipKey}.mp3`. */
  onPlayClip?: (clipKey: string) => void;
  /** Optional external reconnect handler when WS is managed by parent. */
  onReconnect?: () => void;
}

export interface HighwaySimulatorProps extends SharedSimWsProps {
  /** Override WebSocket base URL when running standalone. Defaults to WSS_URL. */
  wssUrl?: string;
  /** Initial fog visibility distance in metres (clamped 15m - 150m). */
  initialVisibilityM?: number;
  /** Optional callback fired whenever a Protocol v1.1 `simAlerts` frame arrives. */
  onSimAlertsReceived?: (frame: SimAlertsFrame) => void;
  /** Language the backend resolves alert audio and wording in. */
  driverLang?: DriverLanguage;
  /** Switches that language; the backend re-resolves every clip and caption. */
  onDriverLangChange?: (next: DriverLanguage) => void;
  /** Optional extra CSS class on root container. */
  className?: string;
}

export type ComparisonPhase = "IDLE" | "RUNNING" | "COMPLETED";

export type VehicleRole = "LEAD" | "CONVOY" | "TAIL";

export type VehicleStatus =
  | "CRUISING"
  | "ALERTED"
  | "BRAKING"
  | "STOPPED"
  | "COLLIDED";

export interface SimVehicle {
  carNumber: number;
  vid: string;
  label: string;
  shortLabel: string;
  role: VehicleRole;
  lane: 0 | 1 | 2;
  positionM: number;
  /** Current speed in metres per second (Protocol v1.1 unit). */
  speedMs: number;
  /** Cruise speed in metres per second. */
  cruiseSpeedMs: number;
  heading: number;
  lat: number;
  lon: number;
  status: VehicleStatus;
  brakeLightsOn: boolean;
  v2vShieldActive: boolean;
  waveAlertedAtMs: number | null;
  lastAlertId?: string;
  lastUrgency?: AlertUrgency;
}

export interface AlertWaveState {
  id: string;
  sourceVid: string;
  originPositionM: number;
  originLane: 0 | 1 | 2;
  startedAtMs: number;
  clipKey: string;
  urgency: AlertUrgency;
  reachedVids: string[];
}

export interface ComparisonVehicleState {
  carNumber: number;
  vid: string;
  label: string;
  positionM: number;
  /** Speed in metres per second (Protocol v1.1 unit). */
  speedMs: number;
  initialSpeedMs: number;
  heading: number;
  lat: number;
  lon: number;
  status: VehicleStatus;
  brakingStartedAtS: number | null;
  stoppedAtS: number | null;
  collidedWithVid: string | null;
  alertReceivedAtS: number | null;
  gapAheadM: number | null;
}

export interface ComparisonLaneMetrics {
  collisions: number;
  minGapM: number;
  avgReactionTimeS: number | null;
  stoppedCount: number;
}

export interface ComparisonLaneState {
  runId: string;
  mode: "BASELINE_VISUAL" | "DHUNDH_KAVACH_V2V";
  vehicles: ComparisonVehicleState[];
  metrics: ComparisonLaneMetrics;
}

export interface ComparisonActiveCue {
  clipKey: string;
  manualKind?: ManualKind;
  urgency: AlertUrgency;
  sourceVid: string;
  distanceM: number;
  triggeredAtS: number;
  fromBackend: boolean;
}

export interface ComparisonCompletionSummary {
  visibilityM: number;
  baselineCollisions: number;
  kavachCollisions: number;
  collisionsPrevented: number;
  stoppingDistanceSavedM: number;
  reactionTimeSavedS: number;
  kavachMinGapM: number;
  serverLatencyMs: number | null;
}

export interface ComparisonViewProps extends SharedSimWsProps {
  /** Override WebSocket base URL when running standalone. Defaults to WSS_URL. */
  wssUrl?: string;
  /** Initial fog visibility in metres. Defaults to 20m dense fog. */
  initialVisibilityM?: number;
  /** Optional callback fired when a comparison run completes. */
  onSimulationComplete?: (summary: ComparisonCompletionSummary) => void;
  /** Optional extra CSS class on root container. */
  className?: string;
}

export type {
  AlertUrgency,
  HazardKind,
  ManualKind,
  SimAlertEntry,
  SimAlertsFrame,
  SimHazardInput,
  SimTickFrame,
  SimVehicleState,
};
