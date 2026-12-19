/**
 * Dhundh Kavach API Contract — Protocol v1.2 (pv=1)
 * Single source of truth for Backend <-> Frontend WebSocket communication.
 *
 * Units:
 * - lat, lon: decimal degrees (WGS84, 5+ decimal places; 4 dp rounded in `traffic`/`fleet`)
 * - speed: metres per second (0..60) — multiply by 3.6 only for display
 * - heading: degrees from true north clockwise (0..359.9) or null
 * - acc: metres horizontal GPS accuracy (0..500)
 * - peak: m/s^2 gravity removed (0..80), brake/crash only
 * - distanceM: integer metres (0..2000)
 * - ts, *At, serverTime: epoch milliseconds UTC
 */

export const PROTOCOL_VERSION = 1 as const;

export type ClientRole = "driver" | "control" | "sim";
export type DriverLanguage = "hi" | "en";
export type HazardKind = "brake" | "crash" | "stopped" | "manual";
export type ManualKind = "accident" | "stopped" | "object" | "fog";
export type AlertUrgency = "advisory" | "warning" | "critical";
export type ClearReason = "expired" | "passed" | "retracted";

export const DISTANCE_BUCKETS = [
  50, 100, 150, 200, 250, 300, 400, 500, 600, 700, 800, 900, 1000,
] as const;

export type DistanceBucket = (typeof DISTANCE_BUCKETS)[number];

export type VehicleClass = "car" | "truck" | "bus" | "motorcycle";
export type SafeSpeedBasis = "visibility" | "curve" | "road";
export type RoadClass =
  | "STRAIGHT"
  | "GENTLE"
  | "MODERATE"
  | "SHARP"
  | "HAIRPIN";
export type HazardAckReason =
  | "none_behind"
  | "already_warned"
  | "delivery_failed";

export type ErrorCode =
  | "BAD_PAYLOAD"
  | "UNKNOWN_TYPE"
  | "RATE_LIMITED"
  | "STALE_POSITION"
  | "NO_POSITION"
  | "BBOX_TOO_LARGE"
  | "NOT_SUBSCRIBED"
  | "WRONG_ROLE"
  | "INTERNAL";

export interface ServerConfig {
  pingIntervalMs: number;
  pingDistanceM: number;
  maxAccuracyM: number;
  brakeThresholdMs2: number;
  brakeMinDurationMs: number;
  crashThresholdMs2: number;
  stoppedSeconds: number;
  alertRadiusM: number;
  headingToleranceDeg: number;
  fogMode: boolean;
  visibilityM: number | null;
  voiceSet: string;
  reactionWindowMs?: number;
  trafficRadiusM?: number;
}

/**
 * Fallback shape used only before the `connected` frame arrives.
 * Always override with authoritative `connected.config` and `config` updates.
 */
export const DEFAULT_SERVER_CONFIG: ServerConfig = {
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
  reactionWindowMs: 8000,
  trafficRadiusM: 900,
};

// ---------------------------------------------------------------------------
// Client -> Server frames
// ---------------------------------------------------------------------------

export interface PingFrame {
  type: "ping";
  seq: number;
  lat: number;
  lon: number;
  heading: number | null;
  speed: number;
  acc: number;
  vehicleClass?: VehicleClass;
}

export interface HazardFrame {
  type: "hazard";
  clientEventId: string;
  kind: HazardKind;
  lat: number;
  lon: number;
  heading: number | null;
  speed: number;
  peak?: number;
  durationMs?: number;
  gpsConfirmed: boolean;
  manualKind?: ManualKind;
  detectedAt?: number;
}

export interface AckFrame {
  type: "ack";
  alertId: string;
  hazardId: string;
  playedAt: number;
  played?: boolean;
}

export interface HbFrame {
  type: "hb";
}

export interface HelloFrame {
  type: "hello";
}

export interface SetLangFrame {
  type: "setLang";
  lang: DriverLanguage;
}

export interface GetConfigFrame {
  type: "getConfig";
}

export interface ReactionFrame {
  type: "reaction";
  hazardId: string;
  cell?: string;
}

export type BoundingBox = [number, number, number, number]; // [south, west, north, east]

export interface SubscribeFrame {
  type: "subscribe";
  bbox: BoundingBox;
  intervalMs: number;
  includeSim?: boolean;
}

export interface SimVehicleState {
  vid: string;
  lat: number;
  lon: number;
  heading: number;
  speed: number;
}

export interface SimHazardInput {
  vid: string;
  kind: HazardKind;
  peak?: number;
  durationMs?: number;
  gpsConfirmed: boolean;
  manualKind?: ManualKind;
}

export interface SimTickFrame {
  type: "simTick";
  runId: string;
  t: number;
  vehicles: SimVehicleState[];
  hazards?: SimHazardInput[];
}

export type ClientToServerFrame =
  | PingFrame
  | HazardFrame
  | AckFrame
  | HbFrame
  | HelloFrame
  | SetLangFrame
  | GetConfigFrame
  | ReactionFrame
  | SubscribeFrame
  | SimTickFrame;

// ---------------------------------------------------------------------------
// Server -> Client frames
// ---------------------------------------------------------------------------

export interface ConnectedFrame {
  type: "connected";
  sid: string;
  serverTime: number;
  config: ServerConfig;
}

export interface AlertFrame {
  type: "alert";
  alertId: string;
  hazardId: string;
  kind: HazardKind;
  urgency: AlertUrgency;
  distanceM: number;
  distanceBucket: DistanceBucket;
  clipKey: string;
  bearingDeg: number;
  confidence: number;
  reports: number;
  lat: number;
  lon: number;
  ts: number;
  manualKind?: ManualKind;
  // Protocol v1.2 additive audio & stopping-physics fields
  clipUrl?: string;
  lang?: DriverLanguage;
  marginRatio?: number;
  timeToHazardS?: number;
  advisedSpeedKmh?: number;
  safeSpeedKmh?: number;
  safeSpeedBasis?: SafeSpeedBasis;
  roadClass?: RoadClass;
  onCurve?: boolean;
  cornerLimited?: boolean;
}

export interface ClearFrame {
  type: "clear";
  hazardId: string;
  reason: ClearReason;
}

export interface HazardSnapshotItem {
  hazardId: string;
  kind: HazardKind;
  lat: number;
  lon: number;
  heading: number | null;
  distanceM: number;
  confidence: number;
  reports: number;
  expiresAt: number;
  manualKind?: ManualKind;
}

export interface HazardsFrame {
  type: "hazards";
  vehiclesAhead: number;
  items: HazardSnapshotItem[];
}

export interface TrafficVehicle {
  lat: number;
  lon: number;
  heading: number | null;
  speed: number;
  distanceM: number;
  ahead: boolean;
  cls: VehicleClass;
}

export interface TrafficFrame {
  type: "traffic";
  ts: number;
  vehicles: TrafficVehicle[];
}

export interface LangChangedFrame {
  type: "langChanged";
  lang: DriverLanguage;
  voiceSet?: string;
}

export interface HazardAckFrame {
  type: "hazardAck";
  clientEventId?: string;
  hazardId?: string;
  alerted?: number;
  reason?: HazardAckReason;
}

export interface ConfigFrame {
  type: "config";
  config: Partial<ServerConfig>;
}

export interface PongFrame {
  type: "pong";
  ts: number;
}

export interface ErrorFrame {
  type: "error";
  code: ErrorCode;
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
  limit?: number;
  windowMs?: number;
}

export interface FleetVehicle {
  lat: number;
  lon: number;
  heading: number | null;
  speed: number;
}

export interface FleetHazard {
  hazardId: string;
  kind: HazardKind;
  lat: number;
  lon: number;
  confidence: number;
  reports: number;
  expiresAt: number;
  manualKind?: ManualKind;
}

export interface FleetFrame {
  type: "fleet";
  ts: number;
  vehicles: FleetVehicle[];
  hazards: FleetHazard[];
  counts: {
    vehicles: number;
    hazards: number;
    alertsLast60s: number;
  };
}

export interface SimAlertEntry {
  vid: string;
  alertId: string;
  hazardId: string;
  kind: HazardKind;
  urgency: AlertUrgency;
  distanceM: number;
  distanceBucket: DistanceBucket;
  clipKey: string;
  confidence: number;
  manualKind?: ManualKind;
  clipUrl?: string;
  advisedSpeedKmh?: number;
  timeToHazardS?: number;
  marginRatio?: number;
}

export interface SimAlertsFrame {
  type: "simAlerts";
  runId: string;
  t: number;
  serverLatencyMs: number;
  alerts: SimAlertEntry[];
}

export type ServerToClientFrame =
  | ConnectedFrame
  | AlertFrame
  | ClearFrame
  | HazardsFrame
  | TrafficFrame
  | LangChangedFrame
  | HazardAckFrame
  | ConfigFrame
  | PongFrame
  | ErrorFrame
  | FleetFrame
  | SimAlertsFrame;

export type WebSocketFrame = ClientToServerFrame | ServerToClientFrame;

// ---------------------------------------------------------------------------
// Constants, captions & helpers
// ---------------------------------------------------------------------------

export const MANUAL_KIND_LABELS: Record<
  ManualKind,
  { title: string; clipFamily: string }
> = {
  accident: { title: "Accident", clipFamily: "hz_crash_*" },
  stopped: { title: "Stopped vehicle", clipFamily: "hz_stopped_*" },
  object: { title: "Object on road", clipFamily: "hz_manual_*" },
  fog: { title: "Very thick fog", clipFamily: "none" },
};

const DISTANCE_PHRASES: Record<DistanceBucket, { hi: string; en: string }> = {
  1000: { hi: "१ किलोमीटर पर", en: "one kilometre ahead" },
  900: { hi: "९०० मीटर पर", en: "nine hundred metres ahead" },
  800: { hi: "८०० मीटर पर", en: "eight hundred metres ahead" },
  700: { hi: "७०० मीटर पर", en: "seven hundred metres ahead" },
  600: { hi: "६०० मीटर पर", en: "six hundred metres ahead" },
  500: { hi: "५०० मीटर पर", en: "five hundred metres ahead" },
  400: { hi: "४०० मीटर पर", en: "four hundred metres ahead" },
  300: { hi: "३०० मीटर पर", en: "three hundred metres ahead" },
  250: { hi: "२५० मीटर पर", en: "two hundred fifty metres ahead" },
  200: { hi: "२०० मीटर पर", en: "two hundred metres ahead" },
  150: { hi: "बहुत पास (१५० मी)", en: "very close (150m)" },
  100: { hi: "बहुत पास (१०० मी)", en: "very close (100m)" },
  50: { hi: "तुरंत सामने (५० मी)", en: "immediately ahead (50m)" },
};

/**
 * Returns the nearest Protocol v1.2 distance bucket (13 buckets: 50m..1000m).
 */
export function getNearestDistanceBucket(distanceM: number): DistanceBucket {
  let best: DistanceBucket = DISTANCE_BUCKETS[0];
  let bestDiff = Math.abs(distanceM - best);
  for (let i = 1; i < DISTANCE_BUCKETS.length; i += 1) {
    const candidate = DISTANCE_BUCKETS[i];
    const diff = Math.abs(distanceM - candidate);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = candidate;
    }
  }
  return best;
}

/**
 * Formats a coarse cell identifier matching Protocol v1.2 `reaction.cell` (e.g. "2843:7751").
 */
export function formatCellId(lat: number, lon: number): string {
  return `${Math.floor(lat * 100)}:${Math.floor(lon * 100)}`;
}

/**
 * Resolves the exact calm Protocol v1.2 Hindi & English caption for a clipKey.
 * Deliberately never uses "brake" or "stop". Supports all 13 distance buckets.
 */
export function getClipCaption(
  clipKey: string,
  manualKind?: ManualKind
): { hi: string; en: string } {
  const match =
    /^hz_(brake|crash|stopped|manual)_(50|100|150|200|250|300|400|500|600|700|800|900|1000)$/.exec(
      clipKey
    );
  const bucket: DistanceBucket = match
    ? (Number(match[2]) as DistanceBucket)
    : 500;
  const dist = DISTANCE_PHRASES[bucket] ?? DISTANCE_PHRASES[500];
  const isClose = bucket <= 150;

  if (clipKey.startsWith("hz_crash_") || manualKind === "accident") {
    return {
      hi: isClose
        ? `दुर्घटना ${dist.hi}, धीरे करें और लेन न बदलें`
        : `आगे ${dist.hi} दुर्घटना, धीरे करें और लेन न बदलें`,
      en: `Accident ${dist.en}, slow down and stay in lane`,
    };
  }

  if (clipKey.startsWith("hz_stopped_") || manualKind === "stopped") {
    return {
      hi: isClose
        ? `खड़ा वाहन ${dist.hi}, अभी धीमी करें`
        : `आगे ${dist.hi} खड़ा वाहन, धीरे करें`,
      en: `Stopped vehicle ${dist.en}, slow down`,
    };
  }

  if (clipKey.startsWith("hz_manual_") || manualKind === "object") {
    return {
      hi: isClose
        ? `खतरे की सूचना ${dist.hi}, सावधान रहें`
        : `आगे ${dist.hi} खतरे की सूचना, सावधान रहें`,
      en: `Hazard reported ${dist.en}, stay alert`,
    };
  }

  if (isClose) {
    return {
      hi: `खतरा ${dist.hi}, अभी धीमी करें`,
      en: `Hazard ${dist.en}, slow down now`,
    };
  }

  if (bucket <= 300) {
    return {
      hi: `आगे ${dist.hi} खतरा, गति धीमी करें`,
      en: `Hazard ${dist.en}, reduce speed`,
    };
  }

  return {
    hi: `आगे ${dist.hi} खतरा, धीरे करें`,
    en: `Hazard ${dist.en}, slow down`,
  };
}

export function msToKmh(speedMs: number): number {
  return Math.max(0, Math.round(speedMs * 3.6));
}

export function kmhToMs(speedKmh: number): number {
  return Math.max(0, Number((speedKmh / 3.6).toFixed(2)));
}

export function generateUuidV4(): string {
  const g = globalThis as {
    crypto?: {
      randomUUID?: () => string;
      getRandomValues?: (arr: Uint8Array) => Uint8Array;
    };
  };

  if (typeof g.crypto?.randomUUID === "function") {
    return g.crypto.randomUUID();
  }

  const bytes = new Uint8Array(16);
  if (typeof g.crypto?.getRandomValues === "function") {
    g.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }

  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function buildWsUrl(params: {
  baseUrl: string;
  sid: string;
  role: ClientRole;
  lang?: DriverLanguage;
}): string {
  const cleanBase = params.baseUrl.replace(/\?.*$/, "").replace(/\/+$/, "");
  const query = new URLSearchParams({
    sid: params.sid,
    role: params.role,
    pv: String(PROTOCOL_VERSION),
  });
  if (params.role === "driver") {
    query.set("lang", params.lang ?? "hi");
  }
  return `${cleanBase}?${query.toString()}`;
}

export function normalizeHazardKind(kind: unknown): HazardKind {
  if (
    kind === "brake" ||
    kind === "crash" ||
    kind === "stopped" ||
    kind === "manual"
  ) {
    return kind;
  }
  return "manual";
}

export function normalizeUrgency(urgency: unknown): AlertUrgency {
  if (urgency === "advisory" || urgency === "warning" || urgency === "critical") {
    return urgency;
  }
  return "warning";
}

export function normalizeVehicleClass(value: unknown): VehicleClass {
  if (
    value === "car" ||
    value === "truck" ||
    value === "bus" ||
    value === "motorcycle"
  ) {
    return value;
  }
  return "car";
}

// ---------------------------------------------------------------------------
// Runtime Type Guards (permissive on unknown extra fields per contract)
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || isFiniteNumber(value);
}

function isServerConfigLike(value: unknown): value is ServerConfig {
  if (!isRecord(value)) return false;
  return (
    isFiniteNumber(value.pingIntervalMs) &&
    isFiniteNumber(value.pingDistanceM) &&
    isFiniteNumber(value.maxAccuracyM) &&
    isFiniteNumber(value.brakeThresholdMs2) &&
    isFiniteNumber(value.brakeMinDurationMs) &&
    isFiniteNumber(value.crashThresholdMs2) &&
    isFiniteNumber(value.stoppedSeconds) &&
    isFiniteNumber(value.alertRadiusM) &&
    isFiniteNumber(value.headingToleranceDeg) &&
    typeof value.fogMode === "boolean" &&
    isNullableNumber(value.visibilityM) &&
    typeof value.voiceSet === "string"
  );
}

export function isConnectedFrame(value: unknown): value is ConnectedFrame {
  if (!isRecord(value)) return false;
  return (
    value.type === "connected" &&
    isNonEmptyString(value.sid) &&
    isFiniteNumber(value.serverTime) &&
    isServerConfigLike(value.config)
  );
}

export function isAlertFrame(value: unknown): value is AlertFrame {
  if (!isRecord(value)) return false;
  return (
    value.type === "alert" &&
    isNonEmptyString(value.alertId) &&
    isNonEmptyString(value.hazardId) &&
    typeof value.kind === "string" &&
    typeof value.urgency === "string" &&
    isFiniteNumber(value.distanceM) &&
    isFiniteNumber(value.distanceBucket) &&
    isNonEmptyString(value.clipKey) &&
    isFiniteNumber(value.bearingDeg) &&
    isFiniteNumber(value.confidence) &&
    isFiniteNumber(value.reports) &&
    isFiniteNumber(value.lat) &&
    isFiniteNumber(value.lon) &&
    isFiniteNumber(value.ts)
  );
}

export function isClearFrame(value: unknown): value is ClearFrame {
  if (!isRecord(value)) return false;
  return (
    value.type === "clear" &&
    isNonEmptyString(value.hazardId) &&
    (value.reason === "expired" ||
      value.reason === "passed" ||
      value.reason === "retracted")
  );
}

export function isHazardsFrame(value: unknown): value is HazardsFrame {
  if (!isRecord(value)) return false;
  return (
    value.type === "hazards" &&
    isFiniteNumber(value.vehiclesAhead) &&
    Array.isArray(value.items)
  );
}

export function isTrafficFrame(value: unknown): value is TrafficFrame {
  if (!isRecord(value)) return false;
  return (
    value.type === "traffic" &&
    isFiniteNumber(value.ts) &&
    Array.isArray(value.vehicles)
  );
}

export function isLangChangedFrame(value: unknown): value is LangChangedFrame {
  if (!isRecord(value)) return false;
  return (
    value.type === "langChanged" &&
    (value.lang === "hi" || value.lang === "en")
  );
}

export function isHazardAckFrame(value: unknown): value is HazardAckFrame {
  if (!isRecord(value)) return false;
  return value.type === "hazardAck";
}

export function isConfigFrame(value: unknown): value is ConfigFrame {
  if (!isRecord(value)) return false;
  return value.type === "config" && isRecord(value.config);
}

export function isPongFrame(value: unknown): value is PongFrame {
  if (!isRecord(value)) return false;
  return value.type === "pong" && isFiniteNumber(value.ts);
}

export function isErrorFrame(value: unknown): value is ErrorFrame {
  if (!isRecord(value)) return false;
  return (
    value.type === "error" &&
    typeof value.code === "string" &&
    typeof value.message === "string" &&
    typeof value.retryable === "boolean"
  );
}

export function isFleetFrame(value: unknown): value is FleetFrame {
  if (!isRecord(value)) return false;
  return (
    value.type === "fleet" &&
    isFiniteNumber(value.ts) &&
    Array.isArray(value.vehicles) &&
    Array.isArray(value.hazards) &&
    isRecord(value.counts) &&
    isFiniteNumber(value.counts.vehicles) &&
    isFiniteNumber(value.counts.hazards) &&
    isFiniteNumber(value.counts.alertsLast60s)
  );
}

export function isSimAlertsFrame(value: unknown): value is SimAlertsFrame {
  if (!isRecord(value)) return false;
  return (
    value.type === "simAlerts" &&
    isNonEmptyString(value.runId) &&
    isFiniteNumber(value.t) &&
    isFiniteNumber(value.serverLatencyMs) &&
    Array.isArray(value.alerts)
  );
}
