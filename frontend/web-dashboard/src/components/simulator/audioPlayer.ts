import { REST_BASE_URL } from "@/components/map/config";

let activeAudioEl: HTMLAudioElement | null = null;
let sharedAudioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (sharedAudioCtx) return sharedAudioCtx;

  const AudioCtxCtor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;

  if (!AudioCtxCtor) return null;

  try {
    sharedAudioCtx = new AudioCtxCtor();
    return sharedAudioCtx;
  } catch {
    return null;
  }
}

/**
 * Unlocks browser/mobile Web Audio inside a user gesture handler by resuming
 * AudioContext and playing a 1-sample silent tick so subsequent alert cues
 * are never blocked by autoplay policies.
 */
export function unlockBrowserAudio(): boolean {
  const ctx = getAudioContext();
  if (!ctx) return false;

  try {
    if (ctx.state === "suspended") {
      void ctx.resume();
    }
    const silentBuffer = ctx.createBuffer(1, 1, 22050);
    const source = ctx.createBufferSource();
    source.buffer = silentBuffer;
    source.connect(ctx.destination);
    source.start(0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Plays a gentle Web Audio API warning chime matched to the Protocol v1.2 clipKey.
 */
export function playSynthWarningTone(clipKey: string): void {
  const ctx = getAudioContext();
  if (!ctx) return;

  try {
    if (ctx.state === "suspended") {
      void ctx.resume();
    }

    const isCritical =
      clipKey.startsWith("hz_crash_") ||
      clipKey.endsWith("_50") ||
      clipKey.endsWith("_100") ||
      clipKey.endsWith("_150");
    const isWarning =
      clipKey.startsWith("hz_brake_") ||
      clipKey.endsWith("_200") ||
      clipKey.endsWith("_250") ||
      clipKey.endsWith("_300");

    const pulses = isCritical
      ? [880, 740, 880]
      : isWarning
        ? [784, 622]
        : [659, 523];

    const now = ctx.currentTime;
    pulses.forEach((freq, idx) => {
      const start = now + idx * 0.14;
      const duration = 0.11;

      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.type = "triangle";
      osc.frequency.setValueAtTime(freq, start);

      gain.gain.setValueAtTime(0.001, start);
      gain.gain.exponentialRampToValueAtTime(0.055, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);

      osc.connect(gain);
      gain.connect(ctx.destination);

      osc.start(start);
      osc.stop(start + duration + 0.01);
    });
  } catch {
    // Ignore Web Audio errors when blocked by browser autoplay policy
  }
}

export function stopActiveAlertAudio(): void {
  if (activeAudioEl) {
    try {
      activeAudioEl.pause();
      activeAudioEl.currentTime = 0;
    } catch {
      // Ignore cleanup errors
    }
    activeAudioEl = null;
  }
}

export interface PlayClipAudioOptions {
  muted?: boolean;
  withSynthTone?: boolean;
  clipUrl?: string | null;
  onPlayExternal?: (clipKey: string, clipUrl?: string) => void;
  /**
   * Language for the fallback path only. Clips are language-scoped on disk as
   * /voice/<lang>/<key>.mp3, so without this the fallback resolves to a path
   * that does not exist.
   */
  lang?: string;
}

function resolveCandidateClipUrl(
  cleanKey: string,
  clipUrl?: string | null,
  lang?: string
): string {
  const trimmed = clipUrl?.trim();
  if (!trimmed) {
    return `/voice/${lang || "hi"}/${cleanKey}.mp3`;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith("/voice/")) {
    return trimmed;
  }
  if (trimmed.startsWith("/") && /^https:\/\//i.test(REST_BASE_URL)) {
    return `${REST_BASE_URL}${trimmed}`;
  }
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

/**
 * Plays Protocol v1.2 `clipUrl` (when provided) or `/voice/${clipKey}.mp3`
 * (served by Next.js `/voice/[...path]/route.ts`) with an optional subtle Web Audio chime.
 */
export function playClipAudio(
  clipKey: string,
  options: PlayClipAudioOptions = {},
): void {
  const {
    muted = false,
    withSynthTone = true,
    clipUrl,
    onPlayExternal,
  } = options;
  if (muted || typeof window === "undefined") return;

  const cleanKey = clipKey.trim().replace(/^\/+/, "").replace(/\.mp3$/i, "");
  if (!cleanKey) return;

  if (withSynthTone) {
    playSynthWarningTone(cleanKey);
  }

  // When parent owns centralized MP3 playback via onPlayClip, avoid duplicate <Audio>
  if (onPlayExternal) {
    onPlayExternal(cleanKey, clipUrl ?? undefined);
    return;
  }

  stopActiveAlertAudio();

  const fallbackUrl = `/voice/${options.lang || "hi"}/${cleanKey}.mp3`;
  const primaryUrl = resolveCandidateClipUrl(cleanKey, clipUrl, options.lang);

  const playUrl = (url: string) => {
    const audio = new Audio(url);
    audio.volume = 0.9;
    activeAudioEl = audio;

    const playPromise = audio.play();
    if (playPromise && typeof playPromise.catch === "function") {
      playPromise.catch(() => {
        // Autoplay may still be blocked if user hasn't interacted yet
      });
    }
  };

  try {
    playUrl(primaryUrl);
  } catch {
    if (primaryUrl !== fallbackUrl) {
      try {
        playUrl(fallbackUrl);
      } catch {
        // Ignore fallback audio construction errors
      }
    }
  }
}
