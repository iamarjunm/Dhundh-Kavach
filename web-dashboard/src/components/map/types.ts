import type { BoundingBox, FleetFrame } from "@dhundh-kavach/shared";

export type MapConnectionStatus =
  | "CONNECTING"
  | "CONNECTED"
  | "RECONNECTING"
  | "OFFLINE"
  | "ERROR";

export type TelemetryHealth = "live" | "stale" | "fallback" | "offline";

export type FogDensityLevel = "DENSE" | "MODERATE" | "PATCHY";

/**
 * One real visibility reading, for one ~1.1 km grid cell, as the backend
 * observed it. Nothing here is drawn from a static table.
 */
export interface FogCell {
  cell: string;
  lat: number;
  lon: number;
  visibilityM: number | null;
  category: "very_dense" | "dense" | "moderate" | "shallow" | "mist" | "clear";
  fog: boolean;
  risk: number | null;
  observedAt: string | null;
  fetchedAt: number;
}

export interface FogCorridorZone {
  id: string;
  name: string;
  kmRange: string;
  density: FogDensityLevel;
  visibilityMeters: number;
  startLat: number;
  startLng: number;
  endLat: number;
  endLng: number;
}

export interface CorridorMilestone {
  id: string;
  label: string;
  kmMarker: string;
  lat: number;
  lng: number;
}

export interface MapEventLogEntry {
  id: string;
  direction: "IN" | "OUT" | "SYSTEM";
  eventType: string;
  title: string;
  summary: string;
  timestamp: number;
}

export interface LiveMapViewProps {
  wssUrl?: string;
  externalStatus?: MapConnectionStatus;
  externalFleet?: FleetFrame | null;
  externalLogs?: MapEventLogEntry[];
  lastFleetReceivedAt?: number | null;
  fleetAgeSec?: number | null;
  telemetryHealth?: TelemetryHealth;
  signalBars?: 0 | 1 | 2 | 3 | 4;
  includeSim?: boolean;
  onToggleIncludeSim?: (next: boolean) => void;
  onSubscribeBbox?: (bbox: BoundingBox) => void;
  onReconnect?: () => void;
}
