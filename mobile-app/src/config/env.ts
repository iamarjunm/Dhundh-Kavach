import type { DriverLanguage } from "@dhundh-kavach/shared";

const ENV_WSS_URL =
  process.env.EXPO_PUBLIC_WSS_URL?.trim() || process.env.WSS_URL?.trim();

const RAW_WSS_URL = ENV_WSS_URL || "";

/**
 * Base WebSocket URL with any accidental query string or trailing slash removed.
 * Query params (`sid`, `role`, `pv`, `lang`) are appended by `buildWsUrl()`.
 */
export const WSS_URL: string = RAW_WSS_URL.replace(/\?.*$/, "").replace(
  /\/+$/,
  ""
);

const ENV_REST_BASE_URL = process.env.EXPO_PUBLIC_REST_BASE_URL?.trim();

function deriveRestBaseUrl(wssUrl: string): string {
  if (wssUrl.startsWith("wss://")) {
    return `https://${wssUrl.slice("wss://".length)}`;
  }
  if (wssUrl.startsWith("ws://")) {
    return `http://${wssUrl.slice("ws://".length)}`;
  }
  return wssUrl;
}

/**
 * REST base URL for audio clip fetches and MapLibre style descriptors.
 * Uses EXPO_PUBLIC_REST_BASE_URL when set, otherwise derives from WSS_URL.
 */
export const REST_BASE_URL: string = (
  ENV_REST_BASE_URL || deriveRestBaseUrl(WSS_URL)
).replace(/\/+$/, "");

const ENV_MAP_STYLE_URL = process.env.EXPO_PUBLIC_MAP_STYLE_URL?.trim();

export type MapProvider = "maplibre" | "aws";

/**
 * 1-line basemap switch:
 * - "maplibre" → Free public CARTO Positron (light) / Dark Matter (dark) GL vector tiles
 * - "aws"      → Amazon Location Service style proxy (EXPO_PUBLIC_MAP_STYLE_URL)
 */
export const MAP_PROVIDER: MapProvider = "aws";

export const MAPLIBRE_LIGHT_STYLE_URL =
  "https://basemaps.cartocdn.com/gl/positron-gl-style/style.json";
export const MAPLIBRE_DARK_STYLE_URL =
  "https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json";

/**
 * MapLibre style URL for the hybrid Road Ahead map.
 * Uses EXPO_PUBLIC_MAP_STYLE_URL when set, otherwise `${REST_BASE_URL}/map/style`
 * for HTTPS backends, or null on plain HTTP local dev endpoints.
 */
export const MAP_STYLE_URL: string | null = ENV_MAP_STYLE_URL
  ? ENV_MAP_STYLE_URL
  : REST_BASE_URL.startsWith("https://")
    ? `${REST_BASE_URL}/map/style`
    : null;

export function getMobileMapStyleUrl(isDark: boolean): string | null {
  if (MAP_PROVIDER === "maplibre") {
    return isDark ? MAPLIBRE_DARK_STYLE_URL : MAPLIBRE_LIGHT_STYLE_URL;
  }
  return MAP_STYLE_URL;
}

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
