import type { AlertFrame } from "@dhundh-kavach/shared";
import {
  type AudioPlayer,
  type AudioStatus,
  createAudioPlayer,
  setAudioModeAsync,
} from "expo-audio";
import { REST_BASE_URL } from "../config/env";

export type ClipAssetKey =
  | "HARD_BRAKE_AHEAD"
  | "FOG_PILEUP_RISK"
  | "GENERIC_HAZARD";

const CRITICAL_REPEAT_INTERVAL_MS = 4_000;
const PLAYBACK_FALLBACK_RESET_MS = 5_000;

const AUDIO_ASSET_FILES: Record<ClipAssetKey, string> = {
  HARD_BRAKE_AHEAD: "HARD_BRAKE_AHEAD.mp3",
  FOG_PILEUP_RISK: "FOG_PILEUP_RISK.mp3",
  GENERIC_HAZARD: "GENERIC_HAZARD.mp3",
};

const AUDIO_ASSETS: Record<ClipAssetKey, number> = {
  HARD_BRAKE_AHEAD: require("../../../shared/assets/audio/HARD_BRAKE_AHEAD.mp3"),
  FOG_PILEUP_RISK: require("../../../shared/assets/audio/FOG_PILEUP_RISK.mp3"),
  GENERIC_HAZARD: require("../../../shared/assets/audio/GENERIC_HAZARD.mp3"),
};

export interface AudioAlertServiceState {
  preloaded: boolean;
  muted: boolean;
  isPlaying: boolean;
  activeAlert: AlertFrame | null;
  activeAssetKey: ClipAssetKey | null;
  activeFileName: string | null;
  repeatingCriticalHazardIds: string[];
  lastActionStatus: string;
}

export interface PlayAlertResult {
  played: boolean;
  playedAt: number;
}

export type AudioServiceListener = (state: AudioAlertServiceState) => void;

export function resolveClipAsset(clipKey: string): {
  assetKey: ClipAssetKey;
  fileName: string;
  asset: number;
} {
  let assetKey: ClipAssetKey = "GENERIC_HAZARD";

  if (clipKey.startsWith("hz_crash_")) {
    assetKey = "FOG_PILEUP_RISK";
  } else if (clipKey.startsWith("hz_brake_")) {
    assetKey = "HARD_BRAKE_AHEAD";
  } else {
    assetKey = "GENERIC_HAZARD";
  }

  return {
    assetKey,
    fileName: AUDIO_ASSET_FILES[assetKey],
    asset: AUDIO_ASSETS[assetKey],
  };
}

export class AudioAlertService {
  private readonly playersByAsset = new Map<ClipAssetKey, AudioPlayer>();
  private readonly playerSubs: Array<{ remove: () => void }> = [];
  private activeRemotePlayer: AudioPlayer | null = null;
  private activeRemoteSub: { remove: () => void } | null = null;
  private remoteLoadFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly playedAlertIds = new Set<string>();
  private readonly criticalRepeatTimers = new Map<
    string,
    ReturnType<typeof setInterval>
  >();
  private readonly criticalAlerts = new Map<string, AlertFrame>();
  private readonly listeners = new Set<AudioServiceListener>();

  private preloadPromise: Promise<void> | null = null;
  private playbackResetTimer: ReturnType<typeof setTimeout> | null = null;
  private audioModeConfigured = false;
  private disposed = false;

  private state: AudioAlertServiceState = {
    preloaded: false,
    muted: false,
    isPlaying: false,
    activeAlert: null,
    activeAssetKey: null,
    activeFileName: null,
    repeatingCriticalHazardIds: [],
    lastActionStatus: "Audio shield standby",
  };

  public getState(): AudioAlertServiceState {
    return {
      ...this.state,
      repeatingCriticalHazardIds: [...this.state.repeatingCriticalHazardIds],
    };
  }

  public subscribe(listener: AudioServiceListener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Call synchronously inside the user's "Start Driving" tap handler
   * to unlock mobile/web audio playback policies cleanly.
   */
  public unlockAudio(): void {
    if (this.disposed) return;
    void this.configureAudioMode();
    void this.preloadAll();
  }

  public async preloadAll(): Promise<void> {
    if (this.disposed || this.state.preloaded) return;
    if (this.preloadPromise) {
      return this.preloadPromise;
    }

    this.preloadPromise = this.performPreload().finally(() => {
      this.preloadPromise = null;
    });
    return this.preloadPromise;
  }

  private async configureAudioMode(): Promise<void> {
    if (this.audioModeConfigured) return;
    try {
      await setAudioModeAsync({
        playsInSilentMode: true,
        shouldPlayInBackground: true,
        interruptionMode: "duckOthers",
        shouldRouteThroughEarpiece: false,
      });
      this.audioModeConfigured = true;
    } catch {
      // Ignore audio mode errors on unsupported web/simulator environments
    }
  }

  private async performPreload(): Promise<void> {
    await this.configureAudioMode();

    const assetKeys = Object.keys(AUDIO_ASSETS) as ClipAssetKey[];
    for (const assetKey of assetKeys) {
      if (this.playersByAsset.has(assetKey) || this.disposed) continue;
      this.createPlayerForAsset(assetKey, AUDIO_ASSETS[assetKey]);
    }

    if (!this.disposed) {
      this.updateState({
        preloaded: this.playersByAsset.size === assetKeys.length,
        lastActionStatus:
          this.playersByAsset.size > 0
            ? `Audio shield ready (${this.playersByAsset.size}/3 tracks preloaded)`
            : "Visual alert mode (audio hardware unavailable)",
      });
    }
  }

  private createPlayerForAsset(
    assetKey: ClipAssetKey,
    asset: number
  ): AudioPlayer | undefined {
    try {
      const player = createAudioPlayer(asset, {
        updateInterval: 250,
        keepAudioSessionActive: true,
      });
      if (this.disposed) {
        player.remove();
        return undefined;
      }
      const sub = player.addListener("playbackStatusUpdate", (status) => {
        this.handlePlaybackStatusUpdate(assetKey, status);
      });
      this.playerSubs.push(sub);
      this.playersByAsset.set(assetKey, player);
      return player;
    } catch {
      return undefined;
    }
  }

  public async playAlert(alert: AlertFrame): Promise<PlayAlertResult> {
    const now = Date.now();

    if (this.playedAlertIds.has(alert.alertId)) {
      return { played: false, playedAt: now };
    }
    this.playedAlertIds.add(alert.alertId);

    const resolved = resolveClipAsset(alert.clipKey);

    if (alert.urgency === "critical") {
      this.startCriticalRepeat(alert);
    }

    if (this.state.muted) {
      this.updateState({
        activeAlert: alert,
        activeAssetKey: resolved.assetKey,
        activeFileName: resolved.fileName,
        isPlaying: false,
        lastActionStatus: `Muted (${resolved.fileName} suppressed)`,
      });
      return { played: false, playedAt: now };
    }

    // Protocol v1.1 urgency rule: "advisory" does NOT interrupt active playback.
    if (alert.urgency === "advisory" && this.state.isPlaying) {
      this.updateState({
        lastActionStatus: `Advisory queued visually (not interrupting active alert)`,
      });
      return { played: false, playedAt: now };
    }

    return this.playClipNow(alert, alert.urgency !== "advisory");
  }

  /**
   * Stops any repeating critical timer for `hazardId` WITHOUT playing any voice clip.
   */
  public clearHazard(hazardId: string): void {
    const hadTimer = this.stopCriticalRepeat(hazardId);
    const isActiveHazard = this.state.activeAlert?.hazardId === hazardId;

    if (isActiveHazard) {
      this.clearPlaybackResetTimer();
      this.stopAllPlayers();
      this.updateState({
        activeAlert: null,
        activeAssetKey: null,
        activeFileName: null,
        isPlaying: false,
        lastActionStatus: "Hazard cleared",
      });
    } else if (hadTimer) {
      this.updateState({
        lastActionStatus: "Critical repeat stopped (hazard cleared)",
      });
    }
  }

  public acknowledgeHazard(hazardId?: string): void {
    if (hazardId) {
      this.clearHazard(hazardId);
      return;
    }

    this.stopAllCriticalRepeats();
    this.clearPlaybackResetTimer();
    this.stopAllPlayers();
    this.updateState({
      activeAlert: null,
      activeAssetKey: null,
      activeFileName: null,
      isPlaying: false,
      lastActionStatus: "Audio alert acknowledged",
    });
  }

  public setMuted(muted: boolean): void {
    if (muted) {
      this.clearPlaybackResetTimer();
      this.stopAllPlayers();
      this.updateState({
        muted: true,
        isPlaying: false,
        lastActionStatus: "Audio alerts muted",
      });
      return;
    }

    this.updateState({
      muted: false,
      lastActionStatus: "Audio shield active",
    });
  }

  public toggleMuted(): void {
    this.setMuted(!this.state.muted);
  }

  public clearAll(): void {
    this.stopAllCriticalRepeats();
    this.clearPlaybackResetTimer();
    this.stopAllPlayers();
    this.playedAlertIds.clear();
    this.updateState({
      activeAlert: null,
      activeAssetKey: null,
      activeFileName: null,
      isPlaying: false,
      lastActionStatus: "Audio shield standby",
    });
  }

  public dispose(): void {
    this.disposed = true;
    this.stopAllCriticalRepeats();
    this.clearPlaybackResetTimer();
    this.stopRemotePlayer();

    for (const sub of this.playerSubs) {
      try {
        sub.remove();
      } catch {
        // Ignore cleanup errors
      }
    }
    this.playerSubs.length = 0;

    const players = Array.from(this.playersByAsset.values());
    this.playersByAsset.clear();
    this.playedAlertIds.clear();

    for (const player of players) {
      try {
        player.pause();
        player.remove();
      } catch {
        // Ignore cleanup errors
      }
    }

    this.listeners.clear();
  }

  private async playClipNow(
    alert: AlertFrame,
    interruptActive: boolean
  ): Promise<PlayAlertResult> {
    const resolved = resolveClipAsset(alert.clipKey);

    if (interruptActive) {
      this.stopAllPlayers(resolved.assetKey);
    }

    // Protocol v1.2: prefer server-provided clipUrl (exact 13-bucket Polly audio)
    // when reachable over HTTPS or explicitly configured REST_BASE_URL, with
    // immediate fallback to preloaded bundled assets so zero audio is ever lost.
    const remoteUri = this.resolveRemoteClipUri(alert.clipUrl);
    if (remoteUri) {
      await this.configureAudioMode();
      if (this.disposed || this.state.muted) {
        return { played: false, playedAt: Date.now() };
      }

      const remotePlayed = await this.tryPlayRemoteClip(
        alert,
        remoteUri,
        resolved
      );
      if (remotePlayed) {
        return { played: true, playedAt: Date.now() };
      }
    }

    if (!this.state.preloaded && !this.preloadPromise) {
      await this.preloadAll();
    } else if (this.preloadPromise) {
      await this.preloadPromise;
    }

    if (this.disposed || this.state.muted) {
      return { played: false, playedAt: Date.now() };
    }

    if (interruptActive) {
      this.stopAllPlayers(resolved.assetKey);
    }

    let player = this.playersByAsset.get(resolved.assetKey);
    if (!player) {
      player = this.createPlayerForAsset(resolved.assetKey, resolved.asset);
    }

    if (!player) {
      this.updateState({
        activeAlert: alert,
        activeAssetKey: resolved.assetKey,
        activeFileName: resolved.fileName,
        isPlaying: false,
        lastActionStatus: `Visual alert active (${resolved.fileName} unavailable)`,
      });
      return { played: false, playedAt: Date.now() };
    }

    this.schedulePlaybackReset();
    this.updateState({
      activeAlert: alert,
      activeAssetKey: resolved.assetKey,
      activeFileName: resolved.fileName,
      isPlaying: true,
      lastActionStatus: `Playing ${resolved.fileName}`,
    });

    try {
      player.volume = 1.0;
      await player.seekTo(0);
      player.play();
      return { played: true, playedAt: Date.now() };
    } catch {
      this.clearPlaybackResetTimer();
      this.updateState({
        isPlaying: false,
        lastActionStatus: `Visual alert active (${resolved.fileName} playback blocked)`,
      });
      return { played: false, playedAt: Date.now() };
    }
  }

  private resolveRemoteClipUri(clipUrl?: string): string | null {
    if (typeof clipUrl !== "string") {
      return null;
    }
    const trimmed = clipUrl.trim();
    if (!trimmed) {
      return null;
    }

    const candidate = /^https?:\/\//i.test(trimmed)
      ? trimmed
      : `${REST_BASE_URL}${trimmed.startsWith("/") ? "" : "/"}${trimmed}`;

    if (!/^https?:\/\//i.test(candidate)) {
      return null;
    }

    const hasExplicitRest = Boolean(
      process.env.EXPO_PUBLIC_REST_BASE_URL?.trim()
    );
    if (
      candidate.startsWith("https://") ||
      REST_BASE_URL.startsWith("https://") ||
      hasExplicitRest
    ) {
      return candidate;
    }

    return null;
  }

  private async tryPlayRemoteClip(
    alert: AlertFrame,
    uri: string,
    fallback: { assetKey: ClipAssetKey; fileName: string; asset: number }
  ): Promise<boolean> {
    this.stopRemotePlayer();

    let remotePlayer: AudioPlayer | null = null;
    try {
      remotePlayer = createAudioPlayer(
        { uri },
        {
          updateInterval: 250,
          keepAudioSessionActive: true,
        }
      );
      if (this.disposed || this.state.muted) {
        remotePlayer.remove();
        return false;
      }

      const activePlayer = remotePlayer;
      this.activeRemotePlayer = activePlayer;

      let loadedOrFinished = false;
      const clearLoadTimer = () => {
        if (this.remoteLoadFallbackTimer !== null) {
          clearTimeout(this.remoteLoadFallbackTimer);
          this.remoteLoadFallbackTimer = null;
        }
      };

      this.activeRemoteSub = activePlayer.addListener(
        "playbackStatusUpdate",
        (status) => {
          if (this.activeRemotePlayer !== activePlayer) {
            return;
          }
          if (status.isLoaded) {
            loadedOrFinished = true;
            clearLoadTimer();
          }
          if (status.isLoaded && status.didJustFinish) {
            this.clearPlaybackResetTimer();
            this.stopRemotePlayer();
            this.updateState({
              isPlaying: false,
              lastActionStatus: `Audio alert finished (${alert.clipKey})`,
            });
          }
        }
      );

      this.schedulePlaybackReset();
      this.updateState({
        activeAlert: alert,
        activeAssetKey: fallback.assetKey,
        activeFileName: fallback.fileName,
        isPlaying: true,
        lastActionStatus: `Playing ${alert.clipKey} (remote)`,
      });

      activePlayer.volume = 1.0;
      activePlayer.play();

      // If remote clip fails to load over fog-degraded cellular quickly,
      // fall back seamlessly to the preloaded bundled asset once.
      this.remoteLoadFallbackTimer = setTimeout(() => {
        this.remoteLoadFallbackTimer = null;
        if (
          loadedOrFinished ||
          this.disposed ||
          this.state.muted ||
          this.activeRemotePlayer !== activePlayer
        ) {
          return;
        }
        this.stopRemotePlayer();
        void this.playBundledFallback(alert, fallback);
      }, 1_800);

      return true;
    } catch {
      this.clearPlaybackResetTimer();
      this.stopRemotePlayer();
      if (remotePlayer && this.activeRemotePlayer !== remotePlayer) {
        try {
          remotePlayer.remove();
        } catch {
          // Ignore cleanup errors
        }
      }
      return false;
    }
  }

  private async playBundledFallback(
    alert: AlertFrame,
    resolved: { assetKey: ClipAssetKey; fileName: string; asset: number }
  ): Promise<void> {
    if (!this.state.preloaded && !this.preloadPromise) {
      await this.preloadAll();
    } else if (this.preloadPromise) {
      await this.preloadPromise;
    }
    if (this.disposed || this.state.muted) {
      return;
    }
    let player = this.playersByAsset.get(resolved.assetKey);
    if (!player) {
      player = this.createPlayerForAsset(resolved.assetKey, resolved.asset);
    }
    if (!player) {
      return;
    }
    this.schedulePlaybackReset();
    this.updateState({
      activeAlert: alert,
      activeAssetKey: resolved.assetKey,
      activeFileName: resolved.fileName,
      isPlaying: true,
      lastActionStatus: `Playing ${resolved.fileName} (fallback)`,
    });
    try {
      player.volume = 1.0;
      await player.seekTo(0);
      player.play();
    } catch {
      this.clearPlaybackResetTimer();
      this.updateState({ isPlaying: false });
    }
  }

  private stopRemotePlayer(): void {
    if (this.remoteLoadFallbackTimer !== null) {
      clearTimeout(this.remoteLoadFallbackTimer);
      this.remoteLoadFallbackTimer = null;
    }
    if (this.activeRemoteSub) {
      try {
        this.activeRemoteSub.remove();
      } catch {
        // Ignore cleanup errors
      }
      this.activeRemoteSub = null;
    }
    if (this.activeRemotePlayer) {
      const player = this.activeRemotePlayer;
      this.activeRemotePlayer = null;
      try {
        player.pause();
        player.remove();
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  private startCriticalRepeat(alert: AlertFrame): void {
    this.stopCriticalRepeat(alert.hazardId);
    this.criticalAlerts.set(alert.hazardId, alert);

    const timer = setInterval(() => {
      if (this.disposed || !this.criticalAlerts.has(alert.hazardId)) {
        this.stopCriticalRepeat(alert.hazardId);
        return;
      }
      if (this.state.muted) {
        return;
      }
      const latest = this.criticalAlerts.get(alert.hazardId) ?? alert;
      void this.playClipNow(latest, true);
    }, CRITICAL_REPEAT_INTERVAL_MS);

    this.criticalRepeatTimers.set(alert.hazardId, timer);
    this.updateState({
      repeatingCriticalHazardIds: Array.from(this.criticalRepeatTimers.keys()),
    });
  }

  private stopCriticalRepeat(hazardId: string): boolean {
    this.criticalAlerts.delete(hazardId);
    const timer = this.criticalRepeatTimers.get(hazardId);
    if (timer !== undefined) {
      clearInterval(timer);
      this.criticalRepeatTimers.delete(hazardId);
      this.updateState({
        repeatingCriticalHazardIds: Array.from(this.criticalRepeatTimers.keys()),
      });
      return true;
    }
    return false;
  }

  private stopAllCriticalRepeats(): void {
    if (this.criticalRepeatTimers.size === 0 && this.criticalAlerts.size === 0) {
      return;
    }
    for (const timer of this.criticalRepeatTimers.values()) {
      clearInterval(timer);
    }
    this.criticalRepeatTimers.clear();
    this.criticalAlerts.clear();
    this.updateState({
      repeatingCriticalHazardIds: [],
    });
  }

  private handlePlaybackStatusUpdate(
    assetKey: ClipAssetKey,
    status: AudioStatus
  ): void {
    if (!status.isLoaded) return;
    if (status.didJustFinish && this.state.activeAssetKey === assetKey) {
      this.clearPlaybackResetTimer();
      this.updateState({
        isPlaying: false,
        lastActionStatus: `Audio alert finished (${AUDIO_ASSET_FILES[assetKey]})`,
      });
    }
  }

  private stopAllPlayers(exceptAssetKey?: ClipAssetKey): void {
    this.stopRemotePlayer();
    for (const [assetKey, player] of this.playersByAsset.entries()) {
      if (exceptAssetKey && assetKey === exceptAssetKey) continue;
      try {
        if (player.playing) {
          player.pause();
        }
      } catch {
        // Ignore pause errors
      }
    }
  }

  private schedulePlaybackReset(): void {
    this.clearPlaybackResetTimer();
    this.playbackResetTimer = setTimeout(() => {
      this.playbackResetTimer = null;
      if (this.state.isPlaying) {
        this.updateState({
          isPlaying: false,
          lastActionStatus: this.state.activeFileName
            ? `Audio alert finished (${this.state.activeFileName})`
            : "Audio shield standby",
        });
      }
    }, PLAYBACK_FALLBACK_RESET_MS);
  }

  private clearPlaybackResetTimer(): void {
    if (this.playbackResetTimer !== null) {
      clearTimeout(this.playbackResetTimer);
      this.playbackResetTimer = null;
    }
  }

  private updateState(patch: Partial<AudioAlertServiceState>): void {
    this.state = {
      ...this.state,
      ...patch,
    };
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}

export function createAudioAlertService(): AudioAlertService {
  return new AudioAlertService();
}

export const audioAlertService = new AudioAlertService();
