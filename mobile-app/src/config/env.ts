import { NativeModules } from "react-native";
import type { DriverLanguage } from "@dhundh-kavach/shared";

const DEFAULT_FALLBACK_WSS_URL = "ws://localhost:8080";

function deriveWssUrlFromBundler(): string {
  try {
    const sourceCode = (
      NativeModules as { SourceCode?: { scriptURL?: unknown } } | undefined
    )?.SourceCode;
    const scriptUrl = sourceCode?.scriptURL;
    if (typeof scriptUrl !== "string") {
      return DEFAULT_FALLBACK_WSS_URL;
    }
    const match = scriptUrl.match(/^https?:\/\/([^/:]+)(?::\d+)?\//);
    const hostname = match?.[1];
    if (!hostname) {
      return DEFAULT_FALLBACK_WSS_URL;
    }
    const lowerHost = hostname.toLowerCase();
    if (lowerHost === "localhost" || lowerHost === "127.0.0.1") {
      return DEFAULT_FALLBACK_WSS_URL;
    }
    return `ws://${hostname}:8080`;
  } catch {
    return DEFAULT_FALLBACK_WSS_URL;
  }
}

const ENV_WSS_URL =
  process.env.EXPO_PUBLIC_WSS_URL?.trim() || process.env.WSS_URL?.trim();

const RAW_WSS_URL = ENV_WSS_URL || deriveWssUrlFromBundler();

/**
 * Base WebSocket URL with any accidental query string or trailing slash removed.
 * Query params (`sid`, `role`, `pv`, `lang`) are appended by `buildWsUrl()`.
 */
export const WSS_URL: string = RAW_WSS_URL.replace(/\?.*$/, "").replace(
  /\/+$/,
  ""
);

export const DEFAULT_LANG: DriverLanguage = "hi";

export interface GpsPosition {
  lat: number;
  lon: number;
  heading: number | null;
  /** Speed in metres per second (m/s). Never km/h. */
  speed: number;
  /** Horizontal GPS accuracy in metres. */
  acc: number;
}

export const DEFAULT_GPS_POSITION: GpsPosition = {
  lat: 28.43217,
  lon: 77.51234,
  heading: 184.2,
  speed: 0,
  acc: 8.0,
};
