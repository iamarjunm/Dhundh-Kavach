import type { BoundingBox } from "@dhundh-kavach/shared";

export const WSS_URL: string = (
  process.env.NEXT_PUBLIC_WSS_URL || process.env.WSS_URL || ""
).trim();

export const AMAZON_LOCATION_MAP_NAME: string =
  process.env.NEXT_PUBLIC_AMAZON_LOCATION_MAP_NAME ||
  process.env.AMAZON_LOCATION_MAP_NAME ||
  "dhundh-kavach-map";

export const AMAZON_LOCATION_API_KEY: string =
  process.env.NEXT_PUBLIC_AMAZON_LOCATION_API_KEY ||
  process.env.AMAZON_LOCATION_API_KEY ||
  "";

export const AMAZON_LOCATION_REGION: string =
  process.env.NEXT_PUBLIC_AMAZON_LOCATION_REGION ||
  process.env.AMAZON_LOCATION_REGION ||
  "ap-southeast-2";

export const HAS_EXPLICIT_WSS_URL: boolean = Boolean(
  (process.env.NEXT_PUBLIC_WSS_URL || process.env.WSS_URL || "").trim()
);

export const HAS_EXPLICIT_REST_BASE_URL: boolean = Boolean(
  (process.env.NEXT_PUBLIC_REST_BASE_URL || process.env.REST_BASE_URL || "").trim()
);

export const MAP_STYLE_URL: string = (
  process.env.NEXT_PUBLIC_MAP_STYLE_URL ||
  process.env.MAP_STYLE_URL ||
  process.env.AMAZON_LOCATION_STYLE_URL ||
  ""
).trim();

export const HAS_EXPLICIT_MAP_STYLE_URL: boolean = Boolean(MAP_STYLE_URL);

function deriveRestBaseUrl(wssUrl: string): string {
  const trimmed = wssUrl.trim();
  if (!trimmed) return "";
  const withoutQuery = trimmed.split(/[?#]/)[0] ?? trimmed;
  return withoutQuery
    .replace(/^wss:\/\//i, "https://")
    .replace(/^ws:\/\//i, "http://")
    .replace(/\/+$/, "");
}

export const REST_BASE_URL: string = (
  process.env.NEXT_PUBLIC_REST_BASE_URL ||
  process.env.REST_BASE_URL ||
  deriveRestBaseUrl(WSS_URL)
)
  .trim()
  .replace(/\/+$/, "");

// [lng, lat] for MapLibre GL JS (Greater Noida / Yamuna Expressway sector)
export const CORRIDOR_CENTER: [number, number] = [77.51234, 28.43217];

// Zoom 11.2 keeps initial viewport well inside 1° × 1° so BBOX_TOO_LARGE never fires
export const CORRIDOR_DEFAULT_ZOOM = 11.2;

// [south, west, north, east] — 0.24° × 0.28°
export const DEFAULT_CONTROL_BBOX: BoundingBox = [28.32, 77.38, 28.56, 77.66];

export const CONTROL_HEARTBEAT_INTERVAL_MS = 240_000;
// Advertised in the subscribe frame as the cadence this client would like.
// The server does not read it: it answers one fleet frame per subscribe and
// lets the client drive. Kept because it is part of the frame contract.
export const CONTROL_SUBSCRIBE_INTERVAL_MS = 1_000;

export const CORRIDOR_GEO_BOUNDS = {
  minLat: 27.12,
  maxLat: 28.62,
  minLng: 77.28,
  maxLng: 78.12,
} as const;

function roundCoord(value: number): number {
  return Number(value.toFixed(5));
}

/**
 * Clamps a [south, west, north, east] bounding box around its center so neither
 * latitude span nor longitude span exceeds `maxSpanDeg` (default 0.95°, safely
 * under the Protocol v1.2 1° × 1° limit).
 */
export function clampBboxToLimit(
  bbox: BoundingBox,
  maxSpanDeg = 0.95
): BoundingBox {
  let [south, west, north, east] = bbox;

  // Ensure proper ordering
  if (south > north) {
    [south, north] = [north, south];
  }
  if (west > east) {
    [west, east] = [east, west];
  }

  const safeSpan = Math.max(0.01, Math.min(maxSpanDeg, 0.99));

  const latSpan = north - south;
  if (latSpan > safeSpan) {
    const centerLat = (south + north) / 2;
    south = Math.max(-90, centerLat - safeSpan / 2);
    north = Math.min(90, centerLat + safeSpan / 2);
  }

  const lonSpan = east - west;
  if (lonSpan > safeSpan) {
    const centerLon = (west + east) / 2;
    west = Math.max(-180, centerLon - safeSpan / 2);
    east = Math.min(180, centerLon + safeSpan / 2);
  }

  return [
    roundCoord(south),
    roundCoord(west),
    roundCoord(north),
    roundCoord(east),
  ];
}

export type MapProvider = "maplibre" | "aws";

/**
 * 1-line basemap switch:
 * - "maplibre" → Free public CARTO Positron (light) / Dark Matter (dark) GL vector tiles
 * - "aws"      → Amazon Location Service style proxy (NEXT_PUBLIC_MAP_STYLE_URL / API key)
 */
export const MAP_PROVIDER: MapProvider = "aws";

export const MAPLIBRE_LIGHT_STYLE_URL =
  "https://basemaps.cartocdn.com/gl/positron-gl-style/style.json";
export const MAPLIBRE_DARK_STYLE_URL =
  "https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json";

export function getAmazonLocationStyleUrl(): string | null {
  if (MAP_STYLE_URL) {
    return MAP_STYLE_URL;
  }
  const trimmedKey = AMAZON_LOCATION_API_KEY.trim();
  if (!trimmedKey || trimmedKey === "your-amazon-location-api-key") {
    return null;
  }
  return `https://maps.geo.${AMAZON_LOCATION_REGION}.amazonaws.com/maps/v0/maps/${AMAZON_LOCATION_MAP_NAME}/style-descriptor?key=${trimmedKey}`;
}

export function getActiveMapStyleUrl(
  mode: "light" | "dark" = "light"
): string | null {
  if (MAP_PROVIDER === "maplibre") {
    return mode === "dark" ? MAPLIBRE_DARK_STYLE_URL : MAPLIBRE_LIGHT_STYLE_URL;
  }
  return getAmazonLocationStyleUrl();
}
