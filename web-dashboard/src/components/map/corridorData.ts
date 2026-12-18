import { CORRIDOR_GEO_BOUNDS } from "./config";
import type { CorridorMilestone, FogCorridorZone } from "./types";

export const SVG_WIDTH = 760;
export const SVG_HEIGHT = 540;
const SVG_PAD_X = 64;
const SVG_PAD_Y = 44;

export interface SvgPoint {
  x: number;
  y: number;
}

/**
 * Projects geographic coordinates (lat, lng) onto the corridor SVG canvas.
 */
export function projectGeoToSvg(lat: number, lng: number): SvgPoint {
  const { minLat, maxLat, minLng, maxLng } = CORRIDOR_GEO_BOUNDS;
  const clampedLng = Math.min(maxLng, Math.max(minLng, lng));
  const clampedLat = Math.min(maxLat, Math.max(minLat, lat));

  const normX = (clampedLng - minLng) / (maxLng - minLng);
  const normY = (maxLat - clampedLat) / (maxLat - minLat);

  return {
    x: Number((SVG_PAD_X + normX * (SVG_WIDTH - SVG_PAD_X * 2)).toFixed(1)),
    y: Number((SVG_PAD_Y + normY * (SVG_HEIGHT - SVG_PAD_Y * 2)).toFixed(1)),
  };
}

export function formatCardinalHeading(headingDeg: number): string {
  const normalized = ((headingDeg % 360) + 360) % 360;
  const dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const;
  return dirs[Math.round(normalized / 45) % 8];
}

/**
 * Great-circle Haversine distance in meters between two coordinates.
 */
export function haversineDistanceMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const earthRadiusM = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  return 2 * earthRadiusM * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export const CORRIDOR_MILESTONES: CorridorMilestone[] = [
  {
    id: "noida-zero",
    label: "Greater Noida Zero Pt",
    kmMarker: "KM 0",
    lat: 28.5355,
    lng: 77.391,
  },
  {
    id: "dankaur",
    label: "Dankaur Interchange",
    kmMarker: "KM 24",
    lat: 28.348,
    lng: 77.495,
  },
  {
    id: "jewar-toll",
    label: "Jewar Toll Plaza",
    kmMarker: "KM 48",
    lat: 28.128,
    lng: 77.558,
  },
  {
    id: "tappal",
    label: "Tappal Fog Cut",
    kmMarker: "KM 75",
    lat: 27.912,
    lng: 77.612,
  },
  {
    id: "mathura",
    label: "Mathura Bypass",
    kmMarker: "KM 112",
    lat: 27.584,
    lng: 77.721,
  },
  {
    id: "agra-ring",
    label: "Agra Ring Road",
    kmMarker: "KM 165",
    lat: 27.2046,
    lng: 78.0081,
  },
];

export const YAMUNA_RIVER_POINTS: Array<{ lat: number; lng: number }> = [
  { lat: 28.58, lng: 77.32 },
  { lat: 28.32, lng: 77.41 },
  { lat: 28.04, lng: 77.47 },
  { lat: 27.74, lng: 77.57 },
  { lat: 27.46, lng: 77.68 },
  { lat: 27.18, lng: 77.95 },
];

export const FOG_CORRIDOR_ZONES: FogCorridorZone[] = [
  {
    id: "fog-dankaur",
    name: "Dankaur–Galgotias Sector",
    kmRange: "KM 18–38",
    density: "MODERATE",
    visibilityMeters: 110,
    startLat: 28.41,
    startLng: 77.46,
    endLat: 28.22,
    endLng: 77.53,
  },
  {
    id: "fog-jewar-tappal",
    name: "Jewar–Tappal Dense Fog Basin",
    kmRange: "KM 42–82",
    density: "DENSE",
    visibilityMeters: 35,
    startLat: 28.18,
    startLng: 77.54,
    endLat: 27.84,
    endLng: 77.63,
  },
  {
    id: "fog-mathura",
    name: "Mathura Riverbank Mist Belt",
    kmRange: "KM 98–128",
    density: "DENSE",
    visibilityMeters: 45,
    startLat: 27.69,
    startLng: 77.68,
    endLat: 27.45,
    endLng: 77.79,
  },
  {
    id: "fog-agra-approach",
    name: "Agra Approach Corridor",
    kmRange: "KM 138–162",
    density: "PATCHY",
    visibilityMeters: 185,
    startLat: 27.38,
    startLng: 77.84,
    endLat: 27.22,
    endLng: 77.98,
  },
];

export function buildCorridorLineGeoJson() {
  return {
    type: "FeatureCollection" as const,
    features: [
      {
        type: "Feature" as const,
        properties: { name: "Yamuna Expressway (NH-44 / YEW)" },
        geometry: {
          type: "LineString" as const,
          coordinates: CORRIDOR_MILESTONES.map((m) => [m.lng, m.lat]),
        },
      },
    ],
  };
}

export function buildYamunaRiverGeoJson() {
  return {
    type: "FeatureCollection" as const,
    features: [
      {
        type: "Feature" as const,
        properties: { name: "Yamuna River" },
        geometry: {
          type: "LineString" as const,
          coordinates: YAMUNA_RIVER_POINTS.map((p) => [p.lng, p.lat]),
        },
      },
    ],
  };
}

export function buildFogZonesGeoJson() {
  const features = FOG_CORRIDOR_ZONES.flatMap((zone) => {
    const midLat = (zone.startLat + zone.endLat) / 2;
    const midLng = (zone.startLng + zone.endLng) / 2;
    const radiusPx =
      zone.density === "DENSE" ? 46 : zone.density === "MODERATE" ? 36 : 28;
    const opacity =
      zone.density === "DENSE" ? 0.34 : zone.density === "MODERATE" ? 0.22 : 0.14;

    return [
      {
        type: "Feature" as const,
        properties: {
          id: `${zone.id}-start`,
          name: zone.name,
          density: zone.density,
          visibilityMeters: zone.visibilityMeters,
          radiusPx: Math.round(radiusPx * 0.8),
          opacity: opacity * 0.85,
        },
        geometry: {
          type: "Point" as const,
          coordinates: [zone.startLng, zone.startLat],
        },
      },
      {
        type: "Feature" as const,
        properties: {
          id: `${zone.id}-mid`,
          name: zone.name,
          density: zone.density,
          visibilityMeters: zone.visibilityMeters,
          radiusPx,
          opacity,
        },
        geometry: {
          type: "Point" as const,
          coordinates: [midLng, midLat],
        },
      },
      {
        type: "Feature" as const,
        properties: {
          id: `${zone.id}-end`,
          name: zone.name,
          density: zone.density,
          visibilityMeters: zone.visibilityMeters,
          radiusPx: Math.round(radiusPx * 0.8),
          opacity: opacity * 0.85,
        },
        geometry: {
          type: "Point" as const,
          coordinates: [zone.endLng, zone.endLat],
        },
      },
    ];
  });

  return {
    type: "FeatureCollection" as const,
    features,
  };
}

export function buildMilestonesGeoJson() {
  return {
    type: "FeatureCollection" as const,
    features: CORRIDOR_MILESTONES.map((m) => ({
      type: "Feature" as const,
      properties: {
        id: m.id,
        label: m.label,
        kmMarker: m.kmMarker,
      },
      geometry: {
        type: "Point" as const,
        coordinates: [m.lng, m.lat],
      },
    })),
  };
}

export function buildGridGeoJson() {
  const features: Array<{
    type: "Feature";
    properties: Record<string, never>;
    geometry: {
      type: "LineString";
      coordinates: number[][];
    };
  }> = [];

  for (let lat = 26.8; lat <= 29.0; lat += 0.1) {
    features.push({
      type: "Feature",
      properties: {},
      geometry: {
        type: "LineString",
        coordinates: [
          [76.8, Number(lat.toFixed(2))],
          [78.6, Number(lat.toFixed(2))],
        ],
      },
    });
  }

  for (let lng = 76.8; lng <= 78.6; lng += 0.1) {
    features.push({
      type: "Feature",
      properties: {},
      geometry: {
        type: "LineString",
        coordinates: [
          [Number(lng.toFixed(2)), 26.8],
          [Number(lng.toFixed(2)), 29.0],
        ],
      },
    });
  }

  return {
    type: "FeatureCollection" as const,
    features,
  };
}
