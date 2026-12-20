import { AppState, Platform, type NativeEventSubscription } from "react-native";
import * as Location from "expo-location";
import * as Notifications from "expo-notifications";
import { Accelerometer, type AccelerometerMeasurement } from "expo-sensors";
import * as TaskManager from "expo-task-manager";
import {
  DEFAULT_SERVER_CONFIG,
  type AlertFrame,
  type ClearFrame,
  type DriverLanguage,
  type ErrorFrame,
  type HazardAckFrame,
  type HazardFrame,
  type HazardSnapshotItem,
  type HazardsFrame,
  type ManualKind,
  type ServerConfig,
  type TrafficFrame,
  type TrafficVehicle,
  type VehicleClass,
  formatCellId,
  generateUuidV4,
} from "@dhundh-kavach/shared";
import { DEFAULT_GPS_POSITION, DEFAULT_LANG, WSS_URL } from "../config/env";
import {
  type AlertListener,
  type ClearListener,
  type ConnectionState,
  type DhundhWsClient,
  type ErrorListener,
  type HazardAckListener,
  type HazardsListener,
  type TrafficListener,
  createWsClient,
} from "./wsClient";

export const BG_LOCATION_TASK_NAME = "DHUNDH_KAVACH_BG_LOCATION";
export const STOP_DRIVING_ACTION = "STOP_DRIVING_ACTION";

const DRIVE_NOTIFICATION_CATEGORY = "DHUNDH_KAVACH_DRIVE_ACTIVE";
const DRIVE_NOTIFICATION_CHANNEL = "dhundh_kavach_driving";
const PERSISTENT_NOTIFICATION_ID = "dhundh-kavach-active-driving";

export type GpsSignalLevel = "none" | "weak" | "fair" | "good" | "strong";
export type TelemetryMode =
  | "standby"
  | "live"
  | "gps_fallback"
  | "offline_fallback"
  | "error";

const GRAVITY_MS2 = 9.80665;
const GRAVITY_FILTER_ALPHA = 0.8;
const ACCEL_UPDATE_INTERVAL_MS = 100;
const HAZARD_COOLDOWN_MS = 2_500;
const HEADING_FREEZE_SPEED_MS = 2.8;
const STAGE2_CONFIRM_DELAY_MS = 1_400;
const STAGE2_GPS_SPEED_DROP_MS = 2.0; // ~7.2 km/h drop confirms hard braking
const GPS_STALE_TIMEOUT_MS = 10_000;
const MIN_HIGHWAY_CRUISE_MS = 10.0; // 36 km/h — ignores 5→1 km/h creeping
const MIN_GPS_SPEED_DROP_MS = 6.94; // 25 km/h considerable drop
const MIN_GPS_DECEL_MS2 = 3.2; // rapid deceleration threshold (m/s^2)
const GPS_SPEED_HISTORY_WINDOW_MS = 6_000;
const GPS_DECEL_LOOKBACK_MS = 4_500;
const STOPPED_SPEED_THRESHOLD_MS = 1.0; // 3.6 km/h

export interface LiveTelemetry {
  lat: number;
  lon: number;
  heading: number | null;
  /** Speed in metres per second (m/s). Never km/h. */
  speed: number;
  /** Horizontal GPS accuracy in metres. */
  acc: number;
}

export interface BackgroundLocationState {
  isDriving: boolean;
  connectionState: ConnectionState;
  telemetryMode: TelemetryMode;
  gpsSignalLevel: GpsSignalLevel;
  gpsSignalBars: 0 | 1 | 2 | 3 | 4;
  gpsStale: boolean;
  lastGpsFixAt: number | null;
  lastPingSentAt: number | null;
  droppedInaccuratePings: number;
  reconnectAttempt: number;
  lastCloseCode: number | null;
  connectionErrorMessage: string | null;
  lang: DriverLanguage;
  vehicleClass: VehicleClass;
  sid: string;
  seq: number;
  queuedHazardsCount: number;
  telemetry: LiveTelemetry;
  config: ServerConfig;
  vehiclesAhead: number;
  hazards: HazardSnapshotItem[];
  traffic: TrafficVehicle[];
  lastTrafficAt: number | null;
  lastHazardAck: HazardAckFrame | null;
  reactionSuppressedUntil: number | null;
  lastError: ErrorFrame | null;
  lastHeartbeatTime: string;
  hasGpsFix: boolean;
  lastHazardNotice: string | null;
}

export type BackgroundServiceListener = (state: BackgroundLocationState) => void;

interface BackgroundLocationTaskData {
  locations?: Location.LocationObject[];
}

interface SensorSubscription {
  remove: () => void;
}

function haversineDistanceM(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const earthRadiusM = 6_371_000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return earthRadiusM * c;
}

function normalizeHeading(rawHeading: number): number {
  const mod = ((rawHeading % 360) + 360) % 360;
  const rounded = Number(mod.toFixed(1));
  return rounded >= 360 ? 0 : rounded;
}

export function computeGpsSignal(
  hasGpsFix: boolean,
  acc: number,
  maxAccuracyM: number,
  gpsStale: boolean
): { level: GpsSignalLevel; bars: 0 | 1 | 2 | 3 | 4 } {
  if (!hasGpsFix || gpsStale) {
    return { level: "none", bars: 0 };
  }
  if (acc > maxAccuracyM) {
    return { level: "weak", bars: 1 };
  }
  if (acc <= 10) {
    return { level: "strong", bars: 4 };
  }
  if (acc <= 25) {
    return { level: "good", bars: 3 };
  }
  return { level: "fair", bars: 2 };
}

export function computeTelemetryMode(params: {
  isDriving: boolean;
  connectionState: ConnectionState;
  hasGpsFix: boolean;
  gpsStale: boolean;
  acc: number;
  maxAccuracyM: number;
}): TelemetryMode {
  if (!params.isDriving) {
    return "standby";
  }
  if (params.connectionState === "ERROR") {
    return "error";
  }
  if (params.connectionState !== "CONNECTED") {
    return "offline_fallback";
  }
  if (!params.hasGpsFix || params.gpsStale || params.acc > params.maxAccuracyM) {
    return "gps_fallback";
  }
  return "live";
}

export class BackgroundLocationService {
  private readonly wsClient: DhundhWsClient;
  private readonly listeners = new Set<BackgroundServiceListener>();

  private state: BackgroundLocationState;

  private fallbackInterval: ReturnType<typeof setInterval> | null = null;
  private locationWatchSub: Location.LocationSubscription | null = null;
  private accelSub: SensorSubscription | null = null;
  private notificationResponseSub: Notifications.EventSubscription | null = null;
  private appStateSub: NativeEventSubscription | null = null;
  private notificationsInitialized = false;
  private readonly stage2Timers = new Set<ReturnType<typeof setTimeout>>();

  private lastPingSentAt = 0;
  private lastPingPosition: { lat: number; lon: number } | null = null;
  private lastGoodHeading: number | null = null;
  private lastHazardEmittedAt = 0;
  private lastPlayedAlertHazardId: string | null = null;
  private lastPlayedAlertAt = 0;
  private lastGpsFixAt: number | null = null;
  private lastNotificationOfflineState: boolean | null = null;
  private speedHistory: Array<{ t: number; speedMs: number }> = [];
  private wasCruisingAtHighwaySpeed = false;
  private stoppedSinceMs: number | null = null;
  private stoppedHazardSentForCurrentStop = false;

  // Low-pass gravity filter state (in m/s^2)
  private gravityEstimate: { x: number; y: number; z: number } | null = null;
  private brakeWindowStartMs: number | null = null;
  private brakeWindowPeakMs2 = 0;
  /** Fastest speed seen recently, and when. Gates hazard detection. */
  private recentMaxSpeedMs = 0;
  private recentMaxSpeedAt = 0;
  private brakeWindowEmitted = false;
  private activePingIntervalMs: number = DEFAULT_SERVER_CONFIG.pingIntervalMs;

  constructor() {
    this.wsClient = createWsClient({ url: WSS_URL, lang: DEFAULT_LANG });

    this.state = {
      isDriving: false,
      connectionState: "OFFLINE",
      telemetryMode: "standby",
      gpsSignalLevel: "none",
      gpsSignalBars: 0,
      gpsStale: false,
      lastGpsFixAt: null,
      lastPingSentAt: null,
      droppedInaccuratePings: 0,
      reconnectAttempt: 0,
      lastCloseCode: null,
      connectionErrorMessage: null,
      lang: DEFAULT_LANG,
      vehicleClass: "car",
      sid: this.wsClient.getSid(),
      seq: this.wsClient.getPingSeq(),
      queuedHazardsCount: this.wsClient.getQueuedHazardsCount(),
      telemetry: { ...DEFAULT_GPS_POSITION },
      config: { ...DEFAULT_SERVER_CONFIG },
      vehiclesAhead: 0,
      hazards: [],
      traffic: [],
      lastTrafficAt: null,
      lastHazardAck: null,
      reactionSuppressedUntil: null,
      lastError: null,
      lastHeartbeatTime: "—",
      hasGpsFix: false,
      lastHazardNotice: null,
    };

    this.wsClient.onStateChange((connectionState, meta) => {
      this.updateState({
        connectionState,
        reconnectAttempt: meta.reconnectAttempt,
        lastCloseCode: meta.closeCode,
        connectionErrorMessage: meta.errorMessage,
        sid: this.wsClient.getSid(),
        seq: this.wsClient.getPingSeq(),
      });

      if (this.state.isDriving) {
        const isOffline = connectionState !== "CONNECTED";
        if (isOffline !== this.lastNotificationOfflineState) {
          this.lastNotificationOfflineState = isOffline;
          void this.updatePersistentNotificationBody(isOffline);
        }
      }
    });

    this.wsClient.onConnected(() => {
      const queuedBeforePing = this.wsClient.getQueuedHazardsCount();
      this.updateState({
        sid: this.wsClient.getSid(),
        lastError: null,
        seq: this.wsClient.getPingSeq(),
        queuedHazardsCount: queuedBeforePing,
      });

      // Immediately send an initial ping after `connected` once a real GPS fix
      // exists so the server has position before flushing any offline-queued hazards.
      if (this.state.isDriving && this.state.hasGpsFix) {
        this.emitPing(this.state.telemetry);
      }
    });

    this.wsClient.onConfig((config) => {
      const intervalChanged = config.pingIntervalMs !== this.activePingIntervalMs;
      this.activePingIntervalMs = Math.max(500, config.pingIntervalMs);
      this.updateState({ config });

      if (intervalChanged && this.state.isDriving) {
        this.startCadenceInterval();
      }
    });

    this.wsClient.onHazards((hazardsFrame: HazardsFrame) => {
      this.updateState({
        vehiclesAhead: hazardsFrame.vehiclesAhead,
        hazards: hazardsFrame.items,
      });
    });

    this.wsClient.onTraffic((trafficFrame: TrafficFrame) => {
      this.updateState({
        traffic: trafficFrame.vehicles,
        lastTrafficAt: Date.now(),
      });
    });

    this.wsClient.onHazardAck((ackFrame: HazardAckFrame) => {
      this.updateState({
        lastHazardAck: ackFrame,
      });
    });

    this.wsClient.onError((errorFrame: ErrorFrame) => {
      this.updateState({
        lastError: errorFrame,
        seq: this.wsClient.getPingSeq(),
      });
    });

    this.wsClient.onQueueChange((queuedHazardsCount) => {
      this.updateState({ queuedHazardsCount });
    });

    this.ensureNotificationResponseListener();
    this.appStateSub = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active" && this.state.isDriving) {
        this.wsClient.ensureConnected();
      }
    });
  }

  public getState(): BackgroundLocationState {
    return {
      ...this.state,
      telemetry: { ...this.state.telemetry },
      config: { ...this.state.config },
      hazards: [...this.state.hazards],
      traffic: [...this.state.traffic],
      lastHazardAck: this.state.lastHazardAck
        ? { ...this.state.lastHazardAck }
        : null,
    };
  }

  public subscribe(listener: BackgroundServiceListener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  public onAlert(listener: AlertListener): () => void {
    return this.wsClient.onAlert(listener);
  }

  public onClear(listener: ClearListener): () => void {
    return this.wsClient.onClear(listener);
  }

  public onHazards(listener: HazardsListener): () => void {
    return this.wsClient.onHazards(listener);
  }

  public onTraffic(listener: TrafficListener): () => void {
    return this.wsClient.onTraffic(listener);
  }

  public onHazardAck(listener: HazardAckListener): () => void {
    return this.wsClient.onHazardAck(listener);
  }

  public onError(listener: ErrorListener): () => void {
    return this.wsClient.onError(listener);
  }

  public setLanguage(lang: DriverLanguage): void {
    this.wsClient.setLanguage(lang);
    this.updateState({ lang });
  }

  public setVehicleClass(cls: VehicleClass): void {
    if (this.state.vehicleClass === cls) {
      return;
    }
    this.updateState({ vehicleClass: cls });
  }

  /**
   * Records that an alert was presented/played so braking within the reaction
   * window emits a Protocol v1.2 `reaction` frame instead of a duplicate brake hazard.
   */
  public recordAlertPlayed(alert: AlertFrame): void {
    const now = Date.now();
    const reactionWindowMs = this.state.config.reactionWindowMs ?? 8_000;
    this.lastPlayedAlertHazardId = alert.hazardId;
    this.lastPlayedAlertAt = now;
    this.updateState({
      reactionSuppressedUntil: now + reactionWindowMs,
    });
  }

  public reconnectNow(): void {
    this.wsClient.reconnectNow();
  }

  public sendAck(
    alert: AlertFrame,
    playback: { played: boolean; playedAt: number }
  ): boolean {
    return this.wsClient.sendAck({
      alertId: alert.alertId,
      hazardId: alert.hazardId,
      playedAt: playback.playedAt,
      played: playback.played,
    });
  }

  public async startDriving(): Promise<void> {
    if (this.state.isDriving) {
      return;
    }

    this.lastPingSentAt = 0;
    this.lastPingPosition = null;
    this.lastGoodHeading = null;
    this.lastHazardEmittedAt = 0;
    this.lastPlayedAlertHazardId = null;
    this.lastPlayedAlertAt = 0;
    this.lastGpsFixAt = null;
    this.lastNotificationOfflineState = null;
    this.resetSpeedDropState();
    this.resetAccelerometerState();

    this.updateState({
      isDriving: true,
      sid: this.wsClient.getSid(),
      seq: 0,
      lastHeartbeatTime: "Handshaking...",
      hasGpsFix: false,
      gpsStale: false,
      lastGpsFixAt: null,
      lastPingSentAt: null,
      droppedInaccuratePings: 0,
      vehiclesAhead: 0,
      hazards: [],
      traffic: [],
      lastTrafficAt: null,
      lastHazardAck: null,
      reactionSuppressedUntil: null,
      lastError: null,
      lastHazardNotice: null,
    });

    this.wsClient.connect();

    await Promise.allSettled([
      this.setupPersistentNotification(),
      this.startLocationTracking(),
      this.startAccelerometerMonitoring(),
    ]);
    this.startCadenceInterval();
  }

  public async stopDriving(): Promise<void> {
    this.clearStage2Timers();
    this.stopCadenceInterval();
    this.stopAccelerometerMonitoring();
    await this.stopLocationTracking();
    await this.dismissPersistentNotification();

    this.wsClient.disconnect();

    this.lastPingSentAt = 0;
    this.lastPingPosition = null;
    this.lastGoodHeading = null;
    this.lastPlayedAlertHazardId = null;
    this.lastPlayedAlertAt = 0;
    this.lastGpsFixAt = null;
    this.lastNotificationOfflineState = null;
    this.resetSpeedDropState();
    this.resetAccelerometerState();

    this.updateState({
      isDriving: false,
      hasGpsFix: false,
      gpsStale: false,
      lastGpsFixAt: null,
      lastPingSentAt: null,
      droppedInaccuratePings: 0,
      seq: 0,
      vehiclesAhead: 0,
      hazards: [],
      traffic: [],
      lastTrafficAt: null,
      lastHazardAck: null,
      reactionSuppressedUntil: null,
      lastHeartbeatTime: "—",
      queuedHazardsCount: this.wsClient.getQueuedHazardsCount(),
    });
  }

  /**
   * Sends a manual hazard report. Deliberately omits `peak` and `durationMs`.
   */
  public sendManualHazard(manualKind: ManualKind): boolean {
    const { lat, lon, heading, speed } = this.state.telemetry;
    const payload: Omit<HazardFrame, "type"> = {
      clientEventId: generateUuidV4(),
      kind: "manual",
      lat: Number(lat.toFixed(6)),
      lon: Number(lon.toFixed(6)),
      heading,
      speed: Number(Math.max(0, speed).toFixed(2)),
      gpsConfirmed: false,
      manualKind,
      detectedAt: Date.now(),
    };

    const sent = this.wsClient.sendHazard(payload);
    this.updateState({
      queuedHazardsCount: this.wsClient.getQueuedHazardsCount(),
      lastHazardNotice: sent
        ? `Manual "${manualKind}" hazard sent`
        : `Manual "${manualKind}" hazard queued (offline)`,
    });
    return sent;
  }

  public async handleIncomingLocations(
    locations: Location.LocationObject[]
  ): Promise<void> {
    if (!this.state.isDriving || locations.length === 0) {
      return;
    }

    const latest = locations[locations.length - 1];
    const lat = Number(latest.coords.latitude.toFixed(6));
    const lon = Number(latest.coords.longitude.toFixed(6));

    const rawAcc = latest.coords.accuracy;
    const acc =
      typeof rawAcc === "number" && Number.isFinite(rawAcc) && rawAcc >= 0
        ? Number(rawAcc.toFixed(1))
        : 999;

    const rawSpeed = latest.coords.speed;
    const speed =
      typeof rawSpeed === "number" && Number.isFinite(rawSpeed) && rawSpeed >= 0
        ? Number(rawSpeed.toFixed(2))
        : 0;

    // Heading rules: freeze last good heading when speed < 2.8 m/s;
    // send `null` honestly when unknown.
    let heading: number | null;
    if (speed < HEADING_FREEZE_SPEED_MS) {
      heading = this.lastGoodHeading;
    } else {
      const rawHeading = latest.coords.heading;
      if (
        typeof rawHeading === "number" &&
        Number.isFinite(rawHeading) &&
        rawHeading >= 0 &&
        rawHeading < 360
      ) {
        heading = normalizeHeading(rawHeading);
        this.lastGoodHeading = heading;
      } else {
        heading = this.lastGoodHeading;
      }
    }

    // Hold the fastest recent speed so a crash is still detectable after the
    // impact has brought the vehicle to a stop, while a phone that has simply
    // been picked up and waved never qualifies.
    const speedNow = Date.now();
    if (speed >= this.recentMaxSpeedMs) {
      this.recentMaxSpeedMs = speed;
      this.recentMaxSpeedAt = speedNow;
    } else if (
      speedNow - this.recentMaxSpeedAt >
      this.wsClient.getConfig().hazardRecentSpeedWindowMs
    ) {
      this.recentMaxSpeedMs = speed;
      this.recentMaxSpeedAt = speedNow;
    }

    const updatedTelemetry: LiveTelemetry = {
      lat,
      lon,
      heading,
      speed,
      acc,
    };

    const fixTime = Date.now();
    this.lastGpsFixAt = fixTime;

    this.updateState({
      telemetry: updatedTelemetry,
      hasGpsFix: true,
      gpsStale: false,
      lastGpsFixAt: fixTime,
    });

    const config = this.wsClient.getConfig();
    if (acc > config.maxAccuracyM) {
      this.updateState({
        droppedInaccuratePings: this.state.droppedInaccuratePings + 1,
      });
      return;
    }

    const now = Date.now();
    this.evaluateGpsSpeedDropAndStop(fixTime, speed, updatedTelemetry, config);

    const elapsedMs = now - this.lastPingSentAt;
    const movedM = this.lastPingPosition
      ? haversineDistanceM(
          this.lastPingPosition.lat,
          this.lastPingPosition.lon,
          lat,
          lon
        )
      : Number.POSITIVE_INFINITY;

    if (
      elapsedMs >= config.pingIntervalMs ||
      movedM > config.pingDistanceM
    ) {
      this.emitPing(updatedTelemetry);
    }
  }

  public async dispose(): Promise<void> {
    await this.stopDriving();
    if (this.notificationResponseSub) {
      this.notificationResponseSub.remove();
      this.notificationResponseSub = null;
    }
    if (this.appStateSub) {
      this.appStateSub.remove();
      this.appStateSub = null;
    }
    this.listeners.clear();
  }

  private ensureNotificationResponseListener(): void {
    if (Platform.OS === "web" || this.notificationResponseSub) {
      return;
    }

    try {
      Notifications.setNotificationHandler({
        handleNotification: async () => ({
          shouldShowBanner: true,
          shouldShowList: true,
          shouldPlaySound: false,
          shouldSetBadge: false,
        }),
      });

      this.notificationResponseSub =
        Notifications.addNotificationResponseReceivedListener((response) => {
          if (response.actionIdentifier === STOP_DRIVING_ACTION) {
            void this.stopDriving();
          }
        });
    } catch {
      // Ignore notification setup errors on unsupported runtimes
    }
  }

  private async setupPersistentNotification(): Promise<void> {
    if (Platform.OS === "web") {
      return;
    }

    try {
      const currentPerms = await Notifications.getPermissionsAsync();
      let granted = currentPerms.granted;
      if (!granted) {
        const requested = await Notifications.requestPermissionsAsync();
        granted = requested.granted;
      }

      if (!granted) {
        return;
      }

      if (!this.notificationsInitialized) {
        if (Platform.OS === "android") {
          await Notifications.setNotificationChannelAsync(
            DRIVE_NOTIFICATION_CHANNEL,
            {
              name: "Dhundh Kavach Active Protection",
              importance: Notifications.AndroidImportance.LOW,
              vibrationPattern: [0],
              enableVibrate: false,
              showBadge: false,
              lockscreenVisibility:
                Notifications.AndroidNotificationVisibility.PUBLIC,
            }
          );
        }

        await Notifications.setNotificationCategoryAsync(
          DRIVE_NOTIFICATION_CATEGORY,
          [
            {
              identifier: STOP_DRIVING_ACTION,
              buttonTitle: "Disconnect / Stop Driving",
              options: {
                isDestructive: true,
                opensAppToForeground: false,
              },
            },
          ]
        );

        this.notificationsInitialized = true;
      }

      await Notifications.scheduleNotificationAsync({
        identifier: PERSISTENT_NOTIFICATION_ID,
        content: {
          title: "Dhundh Kavach Active — Monitoring Road Ahead",
          body: "Monitoring road hazards & listening for V2V alerts.",
          sticky: true,
          autoDismiss: false,
          categoryIdentifier: DRIVE_NOTIFICATION_CATEGORY,
          data: { action: STOP_DRIVING_ACTION },
        },
        trigger:
          Platform.OS === "android"
            ? { channelId: DRIVE_NOTIFICATION_CHANNEL }
            : null,
      });
    } catch {
      // Ignore notification errors in headless/simulator environments
    }
  }

  private async updatePersistentNotificationBody(
    isOffline: boolean
  ): Promise<void> {
    if (Platform.OS === "web") {
      return;
    }

    try {
      await Notifications.scheduleNotificationAsync({
        identifier: PERSISTENT_NOTIFICATION_ID,
        content: {
          title: isOffline
            ? "Dhundh Kavach — Offline Fallback Active"
            : "Dhundh Kavach Active — Monitoring Road Ahead",
          body: isOffline
            ? "Offline fallback — local sensors active, reconnecting..."
            : "Monitoring road hazards & listening for V2V alerts.",
          sticky: true,
          autoDismiss: false,
          categoryIdentifier: DRIVE_NOTIFICATION_CATEGORY,
          data: { action: STOP_DRIVING_ACTION },
        },
        trigger:
          Platform.OS === "android"
            ? { channelId: DRIVE_NOTIFICATION_CHANNEL }
            : null,
      });
    } catch {
      // Ignore notification errors in headless/simulator environments
    }
  }

  private async dismissPersistentNotification(): Promise<void> {
    if (Platform.OS === "web") {
      return;
    }

    try {
      await Notifications.dismissNotificationAsync(PERSISTENT_NOTIFICATION_ID);
    } catch {
      // Ignore dismiss failures
    }
  }

  private async startLocationTracking(): Promise<void> {
    if (Platform.OS === "web") {
      return;
    }

    try {
      const fgPerm = await Location.requestForegroundPermissionsAsync();
      if (!fgPerm.granted) {
        return;
      }

      const config = this.wsClient.getConfig();
      const watchIntervalMs = Math.max(500, Math.min(1_000, config.pingIntervalMs));

      // Seed compass heading immediately so stationary/indoor phones can still receive alerts.
      void Location.getHeadingAsync()
        .then((h) => {
          if (this.lastGoodHeading !== null || !this.state.isDriving) return;
          const candidate =
            typeof h.trueHeading === "number" &&
            Number.isFinite(h.trueHeading) &&
            h.trueHeading >= 0 &&
            h.trueHeading < 360
              ? h.trueHeading
              : typeof h.magHeading === "number" &&
                  Number.isFinite(h.magHeading) &&
                  h.magHeading >= 0 &&
                  h.magHeading < 360
                ? h.magHeading
                : null;
          if (candidate !== null) {
            this.lastGoodHeading = normalizeHeading(candidate);
          }
        })
        .catch(() => {});

      // Immediately emit cached position so the phone appears on the live map in < 1s.
      void Location.getLastKnownPositionAsync({ maxAge: 120_000 })
        .then((lastKnown) => {
          if (lastKnown && this.state.isDriving) {
            void this.handleIncomingLocations([lastKnown]);
          }
        })
        .catch(() => {});

      // Fast balanced fix in parallel while high-accuracy navigation watch locks.
      void Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.Balanced,
      })
        .then((pos) => {
          if (pos && this.state.isDriving) {
            void this.handleIncomingLocations([pos]);
          }
        })
        .catch(() => {});

      this.locationWatchSub = await Location.watchPositionAsync(
        {
          accuracy: Location.Accuracy.BestForNavigation,
          timeInterval: watchIntervalMs,
          distanceInterval: 0,
        },
        (location) => {
          void this.handleIncomingLocations([location]);
        }
      );

      const bgPerm = await Location.requestBackgroundPermissionsAsync().catch(
        () => ({ granted: false })
      );
      if (bgPerm.granted && TaskManager.isTaskDefined(BG_LOCATION_TASK_NAME)) {
        const alreadyStarted = await Location.hasStartedLocationUpdatesAsync(
          BG_LOCATION_TASK_NAME
        ).catch(() => false);

        if (!alreadyStarted) {
          await Location.startLocationUpdatesAsync(BG_LOCATION_TASK_NAME, {
            accuracy: Location.Accuracy.BestForNavigation,
            timeInterval: config.pingIntervalMs,
            distanceInterval: config.pingDistanceM,
            deferredUpdatesInterval: config.pingIntervalMs,
            showsBackgroundLocationIndicator: true,
            pausesUpdatesAutomatically: false,
            foregroundService: {
              notificationTitle: "Dhundh Kavach Active — Monitoring Road Ahead",
              notificationBody: "Background GPS & fog collision shield running.",
              notificationColor: "#059669",
            },
          });
        }
      }
    } catch {
      // Fallback cadence interval handles pings when GPS/TaskManager is unavailable
    }
  }

  private async stopLocationTracking(): Promise<void> {
    if (this.locationWatchSub) {
      try {
        this.locationWatchSub.remove();
      } catch {
        // Ignore watch removal errors
      }
      this.locationWatchSub = null;
    }

    if (Platform.OS === "web") {
      return;
    }

    try {
      const started = await Location.hasStartedLocationUpdatesAsync(
        BG_LOCATION_TASK_NAME
      );
      if (started) {
        await Location.stopLocationUpdatesAsync(BG_LOCATION_TASK_NAME);
      }
    } catch {
      // Ignore background task stop errors
    }
  }

  private async startAccelerometerMonitoring(): Promise<void> {
    if (Platform.OS === "web") {
      return;
    }

    try {
      const available = await Accelerometer.isAvailableAsync();
      if (!available) {
        return;
      }

      Accelerometer.setUpdateInterval(ACCEL_UPDATE_INTERVAL_MS);
      this.accelSub = Accelerometer.addListener(
        (measurement: AccelerometerMeasurement) => {
          this.handleAccelerometerSample(measurement);
        }
      );
    } catch {
      // Ignore unavailable accelerometer on emulators
    }
  }

  private stopAccelerometerMonitoring(): void {
    if (this.accelSub) {
      try {
        this.accelSub.remove();
      } catch {
        // Ignore unsubscribe errors
      }
      this.accelSub = null;
    }
    this.resetAccelerometerState();
  }

  private resetSpeedDropState(): void {
    this.speedHistory = [];
    this.wasCruisingAtHighwaySpeed = false;
    this.stoppedSinceMs = null;
    this.stoppedHazardSentForCurrentStop = false;
  }

  private evaluateGpsSpeedDropAndStop(
    now: number,
    speedMs: number,
    snapshot: LiveTelemetry,
    config: ServerConfig
  ): void {
    this.speedHistory.push({ t: now, speedMs });
    this.speedHistory = this.speedHistory.filter(
      (sample) => now - sample.t <= GPS_SPEED_HISTORY_WINDOW_MS
    );

    if (speedMs >= MIN_HIGHWAY_CRUISE_MS) {
      this.wasCruisingAtHighwaySpeed = true;
    }

    // 1. Rapid, considerable highway speed drop (e.g. 40–60+ km/h -> sharp slow/stop)
    let peakSample: { t: number; speedMs: number } | null = null;
    for (const sample of this.speedHistory) {
      if (sample.t >= now) continue;
      if (now - sample.t > GPS_DECEL_LOOKBACK_MS) continue;
      if (!peakSample || sample.speedMs > peakSample.speedMs) {
        peakSample = sample;
      }
    }

    if (peakSample && peakSample.speedMs >= MIN_HIGHWAY_CRUISE_MS) {
      const dropMs = peakSample.speedMs - speedMs;
      const dtSec = (now - peakSample.t) / 1000;
      if (
        dropMs >= MIN_GPS_SPEED_DROP_MS &&
        dtSec >= 0.5 &&
        dtSec <= GPS_DECEL_LOOKBACK_MS / 1000
      ) {
        const decelMs2 = dropMs / dtSec;
        if (
          decelMs2 >= MIN_GPS_DECEL_MS2 &&
          now - this.lastHazardEmittedAt >= HAZARD_COOLDOWN_MS
        ) {
          const reactionWindowMs = config.reactionWindowMs ?? 8_000;
          if (
            this.lastPlayedAlertHazardId &&
            now - this.lastPlayedAlertAt < reactionWindowMs
          ) {
            this.lastHazardEmittedAt = now;
            const cell = formatCellId(snapshot.lat, snapshot.lon);
            const sent = this.wsClient.sendReaction({
              hazardId: this.lastPlayedAlertHazardId,
              cell,
            });
            this.updateState({
              lastHazardNotice: sent
                ? `Reaction recorded (${this.lastPlayedAlertHazardId.slice(0, 8)})`
                : "Speed drop suppressed inside reaction window",
            });
          } else {
            const peak = Number(
              Math.min(80, Math.max(config.brakeThresholdMs2, decelMs2)).toFixed(2)
            );
            const durationMs = Math.round(dtSec * 1000);
            const sent = this.wsClient.sendHazard({
              clientEventId: generateUuidV4(),
              kind: "brake",
              lat: Number(snapshot.lat.toFixed(6)),
              lon: Number(snapshot.lon.toFixed(6)),
              heading: snapshot.heading,
              speed: Number(Math.max(0, speedMs).toFixed(2)),
              peak,
              durationMs,
              gpsConfirmed: true,
              detectedAt: now,
            });
            this.lastHazardEmittedAt = now;
            this.speedHistory = [{ t: now, speedMs }];
            const fromKmh = Math.round(peakSample.speedMs * 3.6);
            const toKmh = Math.round(speedMs * 3.6);
            this.updateState({
              queuedHazardsCount: this.wsClient.getQueuedHazardsCount(),
              lastHazardNotice: sent
                ? `Rapid drop ${fromKmh}→${toKmh} km/h sent (GPS-confirmed)`
                : `Rapid drop ${fromKmh}→${toKmh} km/h queued offline`,
            });
          }
        }
      }
    }

    // 2. Came to a stop after highway cruising
    if (this.wasCruisingAtHighwaySpeed && speedMs <= STOPPED_SPEED_THRESHOLD_MS) {
      if (this.stoppedSinceMs === null) {
        this.stoppedSinceMs = now;
      }
      if (
        !this.stoppedHazardSentForCurrentStop &&
        now - this.stoppedSinceMs >= config.stoppedSeconds * 1000 &&
        now - this.lastHazardEmittedAt >= HAZARD_COOLDOWN_MS
      ) {
        this.stoppedHazardSentForCurrentStop = true;
        this.lastHazardEmittedAt = now;
        const sent = this.wsClient.sendHazard({
          clientEventId: generateUuidV4(),
          kind: "stopped",
          lat: Number(snapshot.lat.toFixed(6)),
          lon: Number(snapshot.lon.toFixed(6)),
          heading: snapshot.heading,
          speed: Number(Math.max(0, speedMs).toFixed(2)),
          gpsConfirmed: true,
          detectedAt: now,
        });
        this.updateState({
          queuedHazardsCount: this.wsClient.getQueuedHazardsCount(),
          lastHazardNotice: sent
            ? "Stopped vehicle alert sent"
            : "Stopped vehicle alert queued offline",
        });
      }
    } else if (speedMs > 4.0) {
      this.stoppedSinceMs = null;
      this.stoppedHazardSentForCurrentStop = false;
    }
  }

  private resetAccelerometerState(): void {
    this.gravityEstimate = null;
    this.brakeWindowStartMs = null;
    this.brakeWindowPeakMs2 = 0;
    this.brakeWindowEmitted = false;
    // Starting a new session must not inherit the last one's speed, or the
    // first shake after stopping would read as a crash.
    this.recentMaxSpeedMs = 0;
    this.recentMaxSpeedAt = 0;
  }

  private handleAccelerometerSample(sample: AccelerometerMeasurement): void {
    if (!this.state.isDriving) {
      return;
    }

    const ax = sample.x * GRAVITY_MS2;
    const ay = sample.y * GRAVITY_MS2;
    const az = sample.z * GRAVITY_MS2;

    if (this.gravityEstimate === null) {
      this.gravityEstimate = { x: ax, y: ay, z: az };
      return;
    }

    // Estimate gravity vector with low-pass filter, then subtract it.
    this.gravityEstimate = {
      x: GRAVITY_FILTER_ALPHA * this.gravityEstimate.x + (1 - GRAVITY_FILTER_ALPHA) * ax,
      y: GRAVITY_FILTER_ALPHA * this.gravityEstimate.y + (1 - GRAVITY_FILTER_ALPHA) * ay,
      z: GRAVITY_FILTER_ALPHA * this.gravityEstimate.z + (1 - GRAVITY_FILTER_ALPHA) * az,
    };

    const lx = ax - this.gravityEstimate.x;
    const ly = ay - this.gravityEstimate.y;
    const lz = az - this.gravityEstimate.z;
    const linearMagMs2 = Math.sqrt(lx * lx + ly * ly + lz * lz);

    const config = this.wsClient.getConfig();
    const now = Date.now();

    // A phone that has not been in a moving vehicle recently cannot have been
    // in a crash, however hard it is shaken. Checked against the fastest
    // recent speed rather than the current one, because a real crash brings
    // the vehicle to a stop before this runs.
    const movedRecently =
      this.recentMaxSpeedMs >= config.hazardMinRecentSpeedMs &&
      now - this.recentMaxSpeedAt <= config.hazardRecentSpeedWindowMs;

    if (linearMagMs2 >= config.crashThresholdMs2 && movedRecently) {
      if (now - this.lastHazardEmittedAt >= HAZARD_COOLDOWN_MS) {
        const peak = Number(Math.min(80, linearMagMs2).toFixed(2));
        this.emitCrashHazard(peak, ACCEL_UPDATE_INTERVAL_MS, "Accelerometer crash spike");
      }
      this.brakeWindowStartMs = null;
      this.brakeWindowPeakMs2 = 0;
      this.brakeWindowEmitted = false;
      return;
    }

    // Same gate for braking, from the same server-driven threshold, so the two
    // cannot drift apart. Creeping traffic and phone handling are both excluded.
    const isMovingFastEnoughForBrake = this.state.hasGpsFix && movedRecently;

    if (linearMagMs2 >= config.brakeThresholdMs2 && isMovingFastEnoughForBrake) {
      if (this.brakeWindowStartMs === null) {
        this.brakeWindowStartMs = now;
        this.brakeWindowPeakMs2 = linearMagMs2;
        this.brakeWindowEmitted = false;
      } else {
        this.brakeWindowPeakMs2 = Math.max(this.brakeWindowPeakMs2, linearMagMs2);
      }

      const durationMs = now - this.brakeWindowStartMs;
      if (
        !this.brakeWindowEmitted &&
        durationMs >= config.brakeMinDurationMs &&
        now - this.lastHazardEmittedAt >= HAZARD_COOLDOWN_MS
      ) {
        this.brakeWindowEmitted = true;
        const reactionWindowMs = config.reactionWindowMs ?? 8_000;
        if (
          this.lastPlayedAlertHazardId &&
          now - this.lastPlayedAlertAt < reactionWindowMs
        ) {
          this.lastHazardEmittedAt = now;
          const cell = formatCellId(
            this.state.telemetry.lat,
            this.state.telemetry.lon
          );
          const sent = this.wsClient.sendReaction({
            hazardId: this.lastPlayedAlertHazardId,
            cell,
          });
          this.updateState({
            lastHazardNotice: sent
              ? `Reaction recorded (${this.lastPlayedAlertHazardId.slice(0, 8)})`
              : "Brake suppressed inside alert reaction window",
          });
          return;
        }
        const peak = Number(Math.min(80, this.brakeWindowPeakMs2).toFixed(2));
        this.emitTwoStageBrake(
          peak,
          durationMs,
          `Accelerometer ${peak.toFixed(1)} m/s²`
        );
      }
    } else {
      this.brakeWindowStartMs = null;
      this.brakeWindowPeakMs2 = 0;
      this.brakeWindowEmitted = false;
    }
  }

  private startCadenceInterval(): void {
    this.stopCadenceInterval();

    const intervalMs = Math.max(500, this.wsClient.getConfig().pingIntervalMs);
    this.activePingIntervalMs = intervalMs;

    this.fallbackInterval = setInterval(() => {
      if (!this.state.isDriving) {
        return;
      }

      const now = Date.now();
      if (
        this.lastGpsFixAt !== null &&
        now - this.lastGpsFixAt > GPS_STALE_TIMEOUT_MS
      ) {
        if (!this.state.gpsStale) {
          this.updateState({ gpsStale: true });
        }
        return;
      }

      if (!this.state.hasGpsFix) {
        return;
      }

      const config = this.wsClient.getConfig();
      if (now - this.lastPingSentAt < config.pingIntervalMs - 100) {
        return;
      }

      this.emitPing(this.state.telemetry);
    }, intervalMs);
  }

  private stopCadenceInterval(): void {
    if (this.fallbackInterval !== null) {
      clearInterval(this.fallbackInterval);
      this.fallbackInterval = null;
    }
  }

  private emitPing(snapshot: LiveTelemetry): void {
    if (!this.state.hasGpsFix || this.state.gpsStale) {
      return;
    }

    const config = this.wsClient.getConfig();
    if (snapshot.acc > config.maxAccuracyM) {
      return;
    }

    const sent = this.wsClient.sendPing({
      lat: Number(snapshot.lat.toFixed(6)),
      lon: Number(snapshot.lon.toFixed(6)),
      heading: snapshot.heading,
      speed: Number(Math.max(0, Math.min(60, snapshot.speed)).toFixed(2)),
      acc: Number(Math.max(0, Math.min(500, snapshot.acc)).toFixed(1)),
      vehicleClass: this.state.vehicleClass,
    });

    if (sent) {
      const now = Date.now();
      this.lastPingSentAt = now;
      this.lastPingPosition = { lat: snapshot.lat, lon: snapshot.lon };
      this.updateState({
        seq: this.wsClient.getPingSeq(),
        queuedHazardsCount: this.wsClient.getQueuedHazardsCount(),
        lastHeartbeatTime: new Date(now).toLocaleTimeString(),
        lastPingSentAt: now,
      });
    }
  }

  private emitTwoStageBrake(
    peak: number,
    durationMs: number,
    sourceLabel: string
  ): void {
    const now = Date.now();
    const clientEventId = generateUuidV4();
    const speedAtStage1 = this.state.telemetry.speed;
    const snapshot = { ...this.state.telemetry };

    const stage1Sent = this.wsClient.sendHazard({
      clientEventId,
      kind: "brake",
      lat: Number(snapshot.lat.toFixed(6)),
      lon: Number(snapshot.lon.toFixed(6)),
      heading: snapshot.heading,
      speed: Number(Math.max(0, snapshot.speed).toFixed(2)),
      peak,
      durationMs: Math.round(durationMs),
      gpsConfirmed: false,
      detectedAt: now,
    });

    this.lastHazardEmittedAt = now;
    this.updateState({
      queuedHazardsCount: this.wsClient.getQueuedHazardsCount(),
      lastHazardNotice: stage1Sent
        ? `Stage 1 brake sent (${sourceLabel})`
        : `Stage 1 brake queued offline (${sourceLabel})`,
    });

    // Stage 2: check GPS speed drop ~1.4s later and resend with identical clientEventId.
    const timer = setTimeout(() => {
      this.stage2Timers.delete(timer);
      if (!this.state.isDriving) {
        return;
      }

      const current = this.state.telemetry;
      const speedDropMs = speedAtStage1 - current.speed;
      const gpsConfirmed = speedDropMs >= STAGE2_GPS_SPEED_DROP_MS;

      if (!gpsConfirmed) {
        return;
      }

      const stage2Sent = this.wsClient.sendHazard({
        clientEventId,
        kind: "brake",
        lat: Number(current.lat.toFixed(6)),
        lon: Number(current.lon.toFixed(6)),
        heading: current.heading,
        speed: Number(Math.max(0, current.speed).toFixed(2)),
        peak,
        durationMs: Math.round(durationMs),
        gpsConfirmed: true,
        detectedAt: now,
      });

      this.updateState({
        queuedHazardsCount: this.wsClient.getQueuedHazardsCount(),
        lastHazardNotice: stage2Sent
          ? `Stage 2 GPS-confirmed brake sent (${clientEventId.slice(0, 8)})`
          : `Stage 2 brake queued offline (${clientEventId.slice(0, 8)})`,
      });
    }, STAGE2_CONFIRM_DELAY_MS);

    this.stage2Timers.add(timer);
  }

  private emitCrashHazard(
    peak: number,
    durationMs: number,
    sourceLabel: string
  ): boolean {
    const now = Date.now();
    const snapshot = this.state.telemetry;

    const sent = this.wsClient.sendHazard({
      clientEventId: generateUuidV4(),
      kind: "crash",
      lat: Number(snapshot.lat.toFixed(6)),
      lon: Number(snapshot.lon.toFixed(6)),
      heading: snapshot.heading,
      speed: Number(Math.max(0, snapshot.speed).toFixed(2)),
      peak,
      durationMs: Math.round(durationMs),
      gpsConfirmed: false,
      detectedAt: now,
    });

    this.lastHazardEmittedAt = now;
    this.updateState({
      queuedHazardsCount: this.wsClient.getQueuedHazardsCount(),
      lastHazardNotice: sent
        ? `Crash hazard sent (${sourceLabel})`
        : `Crash hazard queued offline (${sourceLabel})`,
    });
    return sent;
  }

  private clearStage2Timers(): void {
    for (const timer of this.stage2Timers) {
      clearTimeout(timer);
    }
    this.stage2Timers.clear();
  }

  private updateState(patch: Partial<BackgroundLocationState>): void {
    const nextState: BackgroundLocationState = {
      ...this.state,
      ...patch,
    };
    const gpsSignal = computeGpsSignal(
      nextState.hasGpsFix,
      nextState.telemetry.acc,
      nextState.config.maxAccuracyM,
      nextState.gpsStale
    );
    const telemetryMode = computeTelemetryMode({
      isDriving: nextState.isDriving,
      connectionState: nextState.connectionState,
      hasGpsFix: nextState.hasGpsFix,
      gpsStale: nextState.gpsStale,
      acc: nextState.telemetry.acc,
      maxAccuracyM: nextState.config.maxAccuracyM,
    });
    this.state = {
      ...nextState,
      gpsSignalLevel: gpsSignal.level,
      gpsSignalBars: gpsSignal.bars,
      telemetryMode,
    };
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}

export const backgroundLocationService = new BackgroundLocationService();

if (Platform.OS !== "web") {
  try {
    if (!TaskManager.isTaskDefined(BG_LOCATION_TASK_NAME)) {
      TaskManager.defineTask<BackgroundLocationTaskData>(
        BG_LOCATION_TASK_NAME,
        async ({ data, error }) => {
          if (error) {
            return;
          }
          const locations = data?.locations;
          if (locations && locations.length > 0) {
            await backgroundLocationService.handleIncomingLocations(locations);
          }
        }
      );
    }
  } catch {
    // Ignore TaskManager top-level registration failures on unsupported hosts
  }
}

export type { AlertFrame, ClearFrame };
