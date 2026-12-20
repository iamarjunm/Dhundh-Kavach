import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  DEFAULT_SERVER_CONFIG,
  type AckFrame,
  type AlertFrame,
  type ClearFrame,
  type ClientToServerFrame,
  type ConfigFrame,
  type ConnectedFrame,
  type DriverLanguage,
  type ErrorFrame,
  type HazardAckFrame,
  type HazardFrame,
  type HazardsFrame,
  type LangChangedFrame,
  type PingFrame,
  type ServerConfig,
  type TrafficFrame,
  type VehicleClass,
  buildWsUrl,
  generateUuidV4,
  isAlertFrame,
  isClearFrame,
  isConfigFrame,
  isConnectedFrame,
  isErrorFrame,
  isHazardAckFrame,
  isHazardsFrame,
  isLangChangedFrame,
  isPongFrame,
  isTrafficFrame,
  normalizeHazardKind,
  normalizeUrgency,
} from "@dhundh-kavach/shared";
import { DEFAULT_LANG, WSS_URL } from "../config/env";

export type ConnectionState =
  | "CONNECTING"
  | "CONNECTED"
  | "RECONNECTING"
  | "OFFLINE"
  | "ERROR";

export type StateListener = (
  state: ConnectionState,
  meta: {
    reconnectAttempt: number;
    closeCode: number | null;
    errorMessage: string | null;
  }
) => void;

export type ConnectedListener = (frame: ConnectedFrame) => void;
export type ConfigListener = (config: ServerConfig) => void;
export type AlertListener = (alert: AlertFrame) => void;
export type ClearListener = (clear: ClearFrame) => void;
export type HazardsListener = (hazards: HazardsFrame) => void;
export type TrafficListener = (traffic: TrafficFrame) => void;
export type LangChangedListener = (frame: LangChangedFrame) => void;
export type HazardAckListener = (frame: HazardAckFrame) => void;
export type ErrorListener = (error: ErrorFrame) => void;
export type QueueChangeListener = (queuedCount: number) => void;

export interface WsClientOptions {
  url?: string;
  lang?: DriverLanguage;
}

const DRIVER_SID_STORAGE_KEY = "dk_driver_sid_v1";
const LAST_CONFIG_STORAGE_KEY = "dk_last_config_v1";
const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_OFFLINE_HAZARD_QUEUE = 10;
const BASE_BACKOFF_MS = 750;
const MAX_BACKOFF_MS = 10_000;
const BACKOFF_JITTER_RATIO = 0.3;
const RATE_LIMIT_RECONNECT_MS = 30_000;
const NO_POSITION_RESEND_COOLDOWN_MS = 2_000;
const HELLO_FALLBACK_DELAY_MS = 1_500;
const HEARTBEAT_INTERVAL_MS = 45_000;
const PONG_TIMEOUT_MS = 10_000;

export class DhundhWsClient {
  private readonly baseUrl: string;
  private sid: string;
  private sidHydrated = false;
  private sidHydrationPromise: Promise<void> | null = null;
  private connectGeneration = 0;

  private lang: DriverLanguage;
  private ws: WebSocket | null = null;
  private state: ConnectionState = "OFFLINE";
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private helloTimer: ReturnType<typeof setTimeout> | null = null;
  private hbInterval: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private manuallyClosed = false;
  private handshakeComplete = false;
  private sentInitialPingAfterConnect = false;
  private pingSeq = 0;
  private lastCloseCode: number | null = null;
  private lastErrorMessage: string | null = null;
  private lastNoPositionResendAt = 0;

  private config: ServerConfig = { ...DEFAULT_SERVER_CONFIG };
  private receivedLiveConfig = false;
  private readonly seenAlertIds = new Set<string>();
  private readonly hazardQueue: HazardFrame[] = [];
  private lastPingPayload: PingFrame | null = null;
  private lastHazardPayload: HazardFrame | null = null;

  private readonly stateListeners = new Set<StateListener>();
  private readonly connectedListeners = new Set<ConnectedListener>();
  private readonly configListeners = new Set<ConfigListener>();
  private readonly alertListeners = new Set<AlertListener>();
  private readonly clearListeners = new Set<ClearListener>();
  private readonly hazardsListeners = new Set<HazardsListener>();
  private readonly trafficListeners = new Set<TrafficListener>();
  private readonly langChangedListeners = new Set<LangChangedListener>();
  private readonly hazardAckListeners = new Set<HazardAckListener>();
  private readonly errorListeners = new Set<ErrorListener>();
  private readonly queueListeners = new Set<QueueChangeListener>();

  constructor(options: WsClientOptions = {}) {
    this.baseUrl = (options.url ?? WSS_URL).replace(/\?.*$/, "").replace(/\/+$/, "");
    this.lang = options.lang ?? DEFAULT_LANG;
    // Generate one UUID v4 session ID and reuse it across all reconnects.
    this.sid = generateUuidV4();
  }

  public getBaseUrl(): string {
    return this.baseUrl;
  }

  public getConnectionUrl(): string {
    return buildWsUrl({
      baseUrl: this.baseUrl,
      sid: this.sid,
      role: "driver",
      lang: this.lang,
    });
  }

  public getSid(): string {
    return this.sid;
  }

  public getLanguage(): DriverLanguage {
    return this.lang;
  }

  public getState(): ConnectionState {
    return this.state;
  }

  public getReconnectAttempt(): number {
    return this.reconnectAttempt;
  }

  public getPingSeq(): number {
    return this.pingSeq;
  }

  public getConfig(): ServerConfig {
    return { ...this.config };
  }

  public getQueuedHazardsCount(): number {
    return this.hazardQueue.length;
  }

  public getLastCloseCode(): number | null {
    return this.lastCloseCode;
  }

  public getLastErrorMessage(): string | null {
    return this.lastErrorMessage;
  }

  public isReady(): boolean {
    return (
      this.handshakeComplete &&
      this.ws !== null &&
      this.ws.readyState === WebSocket.OPEN
    );
  }

  public connect(): void {
    this.manuallyClosed = false;
    this.lastCloseCode = null;
    this.lastErrorMessage = null;
    this.clearReconnectTimer();
    const generation = ++this.connectGeneration;
    const targetState: "CONNECTING" | "RECONNECTING" =
      this.reconnectAttempt > 0 ? "RECONNECTING" : "CONNECTING";
    this.openSocketAfterSidHydration(targetState, generation);
  }

  public reconnectNow(): void {
    this.manuallyClosed = false;
    this.lastCloseCode = null;
    this.lastErrorMessage = null;
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;
    const generation = ++this.connectGeneration;
    this.openSocketAfterSidHydration("RECONNECTING", generation);
  }

  public ensureConnected(): void {
    if (this.manuallyClosed || this.state === "ERROR") {
      return;
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.reconnectNow();
    }
  }

  public setLanguage(nextLang: DriverLanguage): void {
    if (this.lang === nextLang) {
      return;
    }
    this.lang = nextLang;

    // Protocol v1.2: live in-place language switch without disconnecting.
    if (this.isReady()) {
      this.sendSetLang(nextLang);
      return;
    }

    // Reconnect with the same `sid` when handshake is still in progress.
    if (
      !this.manuallyClosed &&
      (this.state === "CONNECTED" ||
        this.state === "CONNECTING" ||
        this.state === "RECONNECTING")
    ) {
      this.clearReconnectTimer();
      this.reconnectAttempt = 0;
      const generation = ++this.connectGeneration;
      this.openSocketAfterSidHydration("RECONNECTING", generation);
    }
  }

  public disconnect(): void {
    this.manuallyClosed = true;
    this.connectGeneration += 1;
    this.clearReconnectTimer();
    this.clearHelloTimer();
    this.clearHeartbeatTimers();
    this.reconnectAttempt = 0;
    this.handshakeComplete = false;
    this.sentInitialPingAfterConnect = false;
    this.pingSeq = 0;
    this.lastCloseCode = 1000;
    this.lastErrorMessage = null;
    this.lastPingPayload = null;
    this.lastHazardPayload = null;
    this.seenAlertIds.clear();
    this.hazardQueue.length = 0;
    this.notifyQueueListeners();

    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      try {
        socket.close(1000, "driver_stopped");
      } catch {
        // Ignore close errors on already-closed sockets
      }
    }

    this.setState("OFFLINE");
  }

  /**
   * Sends a Protocol v1.2 HelloFrame to recover a delayed `connected` handshake.
   */
  public sendHello(): boolean {
    if (this.ws === null || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    return this.transmit({ type: "hello" });
  }

  /**
   * Sends a Protocol v1.2 SetLangFrame for live voice-language switching.
   */
  public sendSetLang(lang: DriverLanguage): boolean {
    if (!this.isReady()) {
      return false;
    }
    return this.transmit({ type: "setLang", lang });
  }

  /**
   * Requests the latest server configuration over an active socket.
   */
  public sendGetConfig(): boolean {
    if (!this.isReady()) {
      return false;
    }
    return this.transmit({ type: "getConfig" });
  }

  /**
   * Sends a Protocol v1.2 ReactionFrame when a driver brakes after receiving an alert.
   */
  public sendReaction(data: { hazardId: string; cell?: string }): boolean {
    if (!this.isReady()) {
      return false;
    }
    return this.transmit({
      type: "reaction",
      hazardId: data.hazardId,
      ...(data.cell !== undefined ? { cell: data.cell } : {}),
    });
  }

  /**
   * Sends a PingFrame. Drops pings before `connected` handshake completes
   * or while disconnected. Returns true if actually transmitted.
   */
  public sendPing(
    data: Omit<PingFrame, "type" | "seq"> & { vehicleClass?: VehicleClass }
  ): boolean {
    if (!this.isReady()) {
      return false;
    }

    const frame: PingFrame = {
      type: "ping",
      seq: this.pingSeq,
      lat: data.lat,
      lon: data.lon,
      heading: data.heading,
      speed: data.speed,
      acc: data.acc,
      ...(data.vehicleClass !== undefined
        ? { vehicleClass: data.vehicleClass }
        : {}),
    };

    const sent = this.transmit(frame);
    if (sent) {
      this.pingSeq += 1;
      this.lastPingPayload = frame;
      if (!this.sentInitialPingAfterConnect) {
        this.sentInitialPingAfterConnect = true;
        this.flushHazardQueue();
      }
    }
    return sent;
  }

  /**
   * Sends a HazardFrame immediately if connected and post-initial-ping.
   * Otherwise queues it (capped at 10 most recent) to flush in order on reconnect.
   */
  public sendHazard(data: Omit<HazardFrame, "type">): boolean {
    const frame: HazardFrame = {
      type: "hazard",
      ...data,
    };

    this.lastHazardPayload = frame;

    if (!this.isReady() || !this.sentInitialPingAfterConnect) {
      this.enqueueHazard(frame);
      return false;
    }

    return this.transmit(frame);
  }

  public sendAck(data: Omit<AckFrame, "type">): boolean {
    if (!this.isReady()) {
      return false;
    }

    const frame: AckFrame = {
      type: "ack",
      alertId: data.alertId,
      hazardId: data.hazardId,
      playedAt: data.playedAt,
      played: data.played,
    };

    return this.transmit(frame);
  }

  public onStateChange(listener: StateListener): () => void {
    this.stateListeners.add(listener);
    listener(this.state, {
      reconnectAttempt: this.reconnectAttempt,
      closeCode: this.lastCloseCode,
      errorMessage: this.lastErrorMessage,
    });
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  public onConnected(listener: ConnectedListener): () => void {
    this.connectedListeners.add(listener);
    return () => {
      this.connectedListeners.delete(listener);
    };
  }

  public onConfig(listener: ConfigListener): () => void {
    this.configListeners.add(listener);
    listener(this.getConfig());
    return () => {
      this.configListeners.delete(listener);
    };
  }

  public onAlert(listener: AlertListener): () => void {
    this.alertListeners.add(listener);
    return () => {
      this.alertListeners.delete(listener);
    };
  }

  public onClear(listener: ClearListener): () => void {
    this.clearListeners.add(listener);
    return () => {
      this.clearListeners.delete(listener);
    };
  }

  public onHazards(listener: HazardsListener): () => void {
    this.hazardsListeners.add(listener);
    return () => {
      this.hazardsListeners.delete(listener);
    };
  }

  public onTraffic(listener: TrafficListener): () => void {
    this.trafficListeners.add(listener);
    return () => {
      this.trafficListeners.delete(listener);
    };
  }

  public onLangChanged(listener: LangChangedListener): () => void {
    this.langChangedListeners.add(listener);
    return () => {
      this.langChangedListeners.delete(listener);
    };
  }

  public onHazardAck(listener: HazardAckListener): () => void {
    this.hazardAckListeners.add(listener);
    return () => {
      this.hazardAckListeners.delete(listener);
    };
  }

  public onError(listener: ErrorListener): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  public onQueueChange(listener: QueueChangeListener): () => void {
    this.queueListeners.add(listener);
    listener(this.hazardQueue.length);
    return () => {
      this.queueListeners.delete(listener);
    };
  }

  private transmit(payload: ClientToServerFrame): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }

    try {
      this.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  private enqueueHazard(frame: HazardFrame): void {
    // Keep most recent 10 hazard frames while preserving chronological order.
    if (this.hazardQueue.length >= MAX_OFFLINE_HAZARD_QUEUE) {
      this.hazardQueue.shift();
    }
    this.hazardQueue.push(frame);
    this.notifyQueueListeners();
  }

  private flushHazardQueue(): void {
    if (
      !this.isReady() ||
      !this.sentInitialPingAfterConnect ||
      this.hazardQueue.length === 0
    ) {
      return;
    }

    const pending = this.hazardQueue.splice(0, this.hazardQueue.length);
    let requeued = false;

    for (const frame of pending) {
      if (this.transmit(frame)) {
        this.lastHazardPayload = frame;
      } else {
        this.enqueueHazard(frame);
        requeued = true;
      }
    }

    if (!requeued) {
      this.notifyQueueListeners();
    }
  }

  private persistConfig(): void {
    AsyncStorage.setItem(
      LAST_CONFIG_STORAGE_KEY,
      JSON.stringify(this.config)
    ).catch(() => {});
  }

  private async hydrateLastConfig(): Promise<void> {
    try {
      const raw = await AsyncStorage.getItem(LAST_CONFIG_STORAGE_KEY);
      if (!raw || this.receivedLiveConfig) {
        return;
      }

      const parsed: unknown = JSON.parse(raw);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }

      const candidate = parsed as Record<string, unknown>;
      const isFiniteNumber = (value: unknown): value is number =>
        typeof value === "number" && Number.isFinite(value);

      if (
        !isFiniteNumber(candidate.pingIntervalMs) ||
        !isFiniteNumber(candidate.pingDistanceM) ||
        !isFiniteNumber(candidate.maxAccuracyM) ||
        !isFiniteNumber(candidate.brakeThresholdMs2) ||
        !isFiniteNumber(candidate.brakeMinDurationMs) ||
        !isFiniteNumber(candidate.crashThresholdMs2) ||
        !isFiniteNumber(candidate.alertRadiusM) ||
        this.receivedLiveConfig
      ) {
        return;
      }

      this.config = {
        ...this.config,
        pingIntervalMs: candidate.pingIntervalMs,
        pingDistanceM: candidate.pingDistanceM,
        maxAccuracyM: candidate.maxAccuracyM,
        brakeThresholdMs2: candidate.brakeThresholdMs2,
        brakeMinDurationMs: candidate.brakeMinDurationMs,
        crashThresholdMs2: candidate.crashThresholdMs2,
        alertRadiusM: candidate.alertRadiusM,
        ...(isFiniteNumber(candidate.stoppedSeconds)
          ? { stoppedSeconds: candidate.stoppedSeconds }
          : {}),
        ...(isFiniteNumber(candidate.headingToleranceDeg)
          ? { headingToleranceDeg: candidate.headingToleranceDeg }
          : {}),
        ...(typeof candidate.voiceSet === "string"
          ? { voiceSet: candidate.voiceSet }
          : {}),
        // Never restore stale weather flags before live server confirmation.
        fogMode: false,
        visibilityM: null,
      };
      this.notifyConfigListeners();
    } catch {
      // Ignore missing or corrupt cached config.
    }
  }

  private async hydrateSid(): Promise<void> {
    if (this.sidHydrated) {
      return;
    }
    if (this.sidHydrationPromise) {
      return this.sidHydrationPromise;
    }

    this.sidHydrationPromise = (async () => {
      try {
        const sidTask = (async () => {
          const stored = await AsyncStorage.getItem(DRIVER_SID_STORAGE_KEY);
          if (stored && UUID_V4_PATTERN.test(stored)) {
            this.sid = stored;
          } else {
            await AsyncStorage.setItem(DRIVER_SID_STORAGE_KEY, this.sid);
          }
        })().catch(() => {
          // Fallback to in-memory generated UUID v4 when AsyncStorage is unavailable.
        });

        await Promise.all([sidTask, this.hydrateLastConfig()]);
      } finally {
        this.sidHydrated = true;
        this.sidHydrationPromise = null;
      }
    })();

    return this.sidHydrationPromise;
  }

  private openSocketAfterSidHydration(
    initialState: "CONNECTING" | "RECONNECTING",
    generation: number
  ): void {
    if (this.sidHydrated) {
      this.openSocket(initialState);
      return;
    }

    this.setState(initialState);
    void this.hydrateSid().then(() => {
      if (this.manuallyClosed || generation !== this.connectGeneration) {
        return;
      }
      this.openSocket(initialState);
    });
  }

  private openSocket(initialState: "CONNECTING" | "RECONNECTING"): void {
    if (this.ws) {
      const previous = this.ws;
      this.ws = null;
      try {
        previous.close(1000, "reconnecting");
      } catch {
        // Ignore close errors
      }
    }

    this.clearHelloTimer();
    this.clearHeartbeatTimers();
    this.handshakeComplete = false;
    this.sentInitialPingAfterConnect = false;
    this.pingSeq = 0;

    this.setState(initialState);

    if (!this.baseUrl.trim()) {
      this.lastErrorMessage = "EXPO_PUBLIC_WSS_URL is not configured";
      this.setState("ERROR");
      return;
    }

    const url = this.getConnectionUrl();
    const socket = new WebSocket(url);
    this.ws = socket;

    socket.onopen = () => {
      if (this.ws !== socket) return;
      // Do NOT mark CONNECTED or send pings/hazards until `connected` frame arrives.
      this.handshakeComplete = false;
      this.sentInitialPingAfterConnect = false;
      this.pingSeq = 0;
      this.clearHelloTimer();
      this.helloTimer = setTimeout(() => {
        this.helloTimer = null;
        if (
          !this.handshakeComplete &&
          this.ws === socket &&
          socket.readyState === WebSocket.OPEN
        ) {
          this.sendHello();
        }
      }, HELLO_FALLBACK_DELAY_MS);
    };

    socket.onmessage = (event) => {
      if (this.ws !== socket) return;
      this.handleMessage(String(event.data));
    };

    socket.onerror = () => {
      if (this.ws !== socket) return;
      // onclose handles strict close-code branching and reconnect scheduling.
    };

    socket.onclose = (event) => {
      if (this.ws !== socket) return;
      this.clearHelloTimer();
      this.clearHeartbeatTimers();
      this.ws = null;
      this.handshakeComplete = false;
      this.sentInitialPingAfterConnect = false;
      this.pingSeq = 0;

      const code =
        typeof event?.code === "number" ? event.code : 1006;
      const reason =
        typeof event?.reason === "string" && event.reason.length > 0
          ? event.reason
          : null;

      this.lastCloseCode = code;

      if (this.manuallyClosed || code === 1000) {
        this.clearReconnectTimer();
        this.reconnectAttempt = 0;
        this.lastErrorMessage = null;
        this.setState("OFFLINE");
        return;
      }

      if (code === 4400) {
        // Hard protocol error: DO NOT retry.
        this.clearReconnectTimer();
        this.lastErrorMessage = reason ?? "Protocol error (4400)";
        this.setState("ERROR");
        return;
      }

      if (code === 4429) {
        this.lastErrorMessage = reason ?? "Rate limited (4429)";
        this.scheduleReconnect(RATE_LIMIT_RECONNECT_MS);
        return;
      }

      this.lastErrorMessage = reason;
      this.scheduleReconnect();
    };
  }

  private handleMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }

    if (isConnectedFrame(parsed)) {
      this.clearHelloTimer();
      this.handshakeComplete = true;
      this.sentInitialPingAfterConnect = false;
      this.pingSeq = 0;
      this.reconnectAttempt = 0;
      this.lastCloseCode = null;
      this.lastErrorMessage = null;
      this.clearReconnectTimer();

      this.config = { ...parsed.config };
      this.receivedLiveConfig = true;
      this.persistConfig();
      this.notifyConfigListeners();
      this.startHeartbeatLoop();
      this.setState("CONNECTED");

      for (const listener of this.connectedListeners) {
        listener(parsed);
      }
      return;
    }

    if (isConfigFrame(parsed)) {
      this.mergeConfig(parsed);
      return;
    }

    if (isAlertFrame(parsed)) {
      if (this.seenAlertIds.has(parsed.alertId)) {
        return;
      }
      this.seenAlertIds.add(parsed.alertId);

      const normalized: AlertFrame = {
        ...parsed,
        kind: normalizeHazardKind(parsed.kind),
        urgency: normalizeUrgency(parsed.urgency),
      };

      for (const listener of this.alertListeners) {
        listener(normalized);
      }
      return;
    }

    if (isClearFrame(parsed)) {
      for (const listener of this.clearListeners) {
        listener(parsed);
      }
      return;
    }

    if (isHazardsFrame(parsed)) {
      for (const listener of this.hazardsListeners) {
        listener(parsed);
      }
      return;
    }

    if (isTrafficFrame(parsed)) {
      for (const listener of this.trafficListeners) {
        listener(parsed);
      }
      return;
    }

    if (isLangChangedFrame(parsed)) {
      for (const listener of this.langChangedListeners) {
        listener(parsed);
      }
      return;
    }

    if (isHazardAckFrame(parsed)) {
      for (const listener of this.hazardAckListeners) {
        listener(parsed);
      }
      return;
    }

    if (isErrorFrame(parsed)) {
      this.handleErrorFrame(parsed);
      return;
    }

    if (isPongFrame(parsed)) {
      this.clearPongTimer();
      return;
    }
  }

  private mergeConfig(frame: ConfigFrame): void {
    this.config = {
      ...this.config,
      ...frame.config,
    };
    this.receivedLiveConfig = true;
    this.persistConfig();
    this.notifyConfigListeners();
  }

  private handleErrorFrame(frame: ErrorFrame): void {
    const retrySuffix =
      frame.code === "RATE_LIMITED" && typeof frame.retryAfterMs === "number"
        ? ` (${Math.ceil(frame.retryAfterMs / 1000)}s)`
        : "";
    this.lastErrorMessage = `${frame.code}: ${frame.message}${retrySuffix}`;

    for (const listener of this.errorListeners) {
      listener(frame);
    }

    if (frame.code === "NO_POSITION" && this.isReady()) {
      const now = Date.now();
      if (now - this.lastNoPositionResendAt < NO_POSITION_RESEND_COOLDOWN_MS) {
        return;
      }
      this.lastNoPositionResendAt = now;

      if (this.lastPingPayload) {
        const resendPing: PingFrame = {
          ...this.lastPingPayload,
          seq: this.pingSeq,
        };
        if (this.transmit(resendPing)) {
          this.pingSeq += 1;
          this.lastPingPayload = resendPing;
          this.sentInitialPingAfterConnect = true;
        }
      }

      if (this.lastHazardPayload && this.sentInitialPingAfterConnect) {
        // Resend with the exact same clientEventId for server-side idempotency.
        this.transmit(this.lastHazardPayload);
      }
    }
  }

  private scheduleReconnect(fixedMinDelayMs?: number): void {
    this.clearReconnectTimer();

    let delayMs: number;
    if (fixedMinDelayMs !== undefined) {
      delayMs = Math.max(RATE_LIMIT_RECONNECT_MS, fixedMinDelayMs);
    } else {
      const exponential = Math.min(
        MAX_BACKOFF_MS,
        BASE_BACKOFF_MS * Math.pow(2, this.reconnectAttempt)
      );
      const jitter = Math.random() * BACKOFF_JITTER_RATIO * exponential;
      delayMs = Math.round(exponential + jitter);
    }

    this.reconnectAttempt += 1;
    this.setState("RECONNECTING");

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manuallyClosed) {
        this.openSocket("RECONNECTING");
      }
    }, delayMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearHelloTimer(): void {
    if (this.helloTimer !== null) {
      clearTimeout(this.helloTimer);
      this.helloTimer = null;
    }
  }

  private clearPongTimer(): void {
    if (this.pongTimer !== null) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  private clearHeartbeatTimers(): void {
    if (this.hbInterval !== null) {
      clearInterval(this.hbInterval);
      this.hbInterval = null;
    }
    this.clearPongTimer();
  }

  private startHeartbeatLoop(): void {
    this.clearHeartbeatTimers();
    this.hbInterval = setInterval(() => {
      const socket = this.ws;
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        return;
      }
      if (!this.transmit({ type: "hb" })) {
        return;
      }
      this.clearPongTimer();
      this.pongTimer = setTimeout(() => {
        this.pongTimer = null;
        if (this.ws === socket && !this.manuallyClosed) {
          try {
            socket.close();
          } catch {
            // Force close zombie socket so onclose triggers immediate reconnect
          }
        }
      }, PONG_TIMEOUT_MS);
    }, HEARTBEAT_INTERVAL_MS);
  }

  private notifyConfigListeners(): void {
    const snapshot = this.getConfig();
    for (const listener of this.configListeners) {
      listener(snapshot);
    }
  }

  private notifyQueueListeners(): void {
    const count = this.hazardQueue.length;
    for (const listener of this.queueListeners) {
      listener(count);
    }
  }

  private setState(nextState: ConnectionState): void {
    this.state = nextState;
    const meta = {
      reconnectAttempt: this.reconnectAttempt,
      closeCode: this.lastCloseCode,
      errorMessage: this.lastErrorMessage,
    };
    for (const listener of this.stateListeners) {
      listener(this.state, meta);
    }
  }
}

export function createWsClient(options?: WsClientOptions): DhundhWsClient {
  return new DhundhWsClient(options);
}
