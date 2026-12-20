import { kmhToMs } from "@dhundh-kavach/shared";

export const WSS_URL =
  process.env.NEXT_PUBLIC_WSS_URL || process.env.WSS_URL || "ws://localhost:8080";

export const MIN_VISIBILITY_M = 15;
export const MAX_VISIBILITY_M = 150;
export const DEFAULT_VISIBILITY_M = 30;
export const DEFAULT_COMPARISON_VISIBILITY_M = 20;

export const HIGHWAY_TRACK_LENGTH_M = 320;
export const SIM_VIEWPORT_SPAN_M = 260;
export const CAR1_ANCHOR_PCT = 54;
export const MIN_SAME_LANE_GAP_M = 48;
export const MIN_TRAILING_STAGGER_M = 36;
export const VEHICLE_LENGTH_M = 4.8;

/** Protocol v1.1 simulation frame rate: 5 Hz (200 ms interval). */
export const SIM_TICK_INTERVAL_MS = 200;

export const SIM_RUN_ID_NO_APP = "run_no_app_01";
export const SIM_RUN_ID_WITH_APP = "run_with_app_01";
export const SIM_RUN_ID_CONVOY = "run_convoy_01";

/** Yamuna Expressway corridor origin & heading (degrees clockwise from north). */
export const CORRIDOR_ORIGIN_LAT = 28.43217;
export const CORRIDOR_ORIGIN_LON = 77.51234;
export const CORRIDOR_HEADING_DEG = 184;

const METERS_PER_DEG_LAT = 111_320;

/**
 * Projects a longitudinal track distance (in metres) along the Yamuna Expressway
 * corridor heading so Protocol v1.1 lat/lon coordinates stay geodetically valid
 * with 6 decimal places.
 */
export function positionMToLatLon(
  positionM: number,
  headingDeg: number = CORRIDOR_HEADING_DEG,
): { lat: number; lon: number } {
  const rad = (headingDeg * Math.PI) / 180;
  const deltaNorthM = positionM * Math.cos(rad);
  const deltaEastM = positionM * Math.sin(rad);

  const lat = CORRIDOR_ORIGIN_LAT + deltaNorthM / METERS_PER_DEG_LAT;
  const metersPerDegLon =
    METERS_PER_DEG_LAT * Math.cos((CORRIDOR_ORIGIN_LAT * Math.PI) / 180);
  const lon = CORRIDOR_ORIGIN_LON + deltaEastM / metersPerDegLon;

  return {
    lat: Number(lat.toFixed(6)),
    lon: Number(lon.toFixed(6)),
  };
}

export const DEFAULT_CONVOY_VEHICLES = [
  {
    carNumber: 2,
    vid: "c02",
    label: "Car 2 • Ahead SUV",
    shortLabel: "c02 • Ahead",
    role: "CONVOY" as const,
    lane: 0 as const,
    positionM: 256,
    speedMs: kmhToMs(85),
  },
  {
    carNumber: 1,
    vid: "c01",
    label: "Car 1 • Center Sedan",
    shortLabel: "c01 • Car 1",
    role: "LEAD" as const,
    lane: 1 as const,
    positionM: 180,
    speedMs: kmhToMs(85),
  },
  {
    carNumber: 3,
    vid: "c03",
    label: "Car 3 • Express Bus",
    shortLabel: "c03 • Car 3",
    role: "CONVOY" as const,
    lane: 1 as const,
    positionM: 130,
    speedMs: kmhToMs(85),
  },
  {
    carNumber: 4,
    vid: "c04",
    label: "Car 4 • Hatchback",
    shortLabel: "c04 • Car 4",
    role: "CONVOY" as const,
    lane: 2 as const,
    positionM: 88,
    speedMs: kmhToMs(85),
  },
  {
    carNumber: 5,
    vid: "c05",
    label: "Car 5 • Freight Rig",
    shortLabel: "c05 • Car 5",
    role: "TAIL" as const,
    lane: 0 as const,
    positionM: 46,
    speedMs: kmhToMs(85),
  },
] as const;

export const COMPARISON_PRESET_VISIBILITIES = [15, 20, 30, 50] as const;
