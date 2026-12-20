"use client";

import maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import {
  Activity,
  AlertTriangle,
  Car,
  CloudFog,
  Layers,
  Maximize2,
  Minimize2,
  Navigation,
  PanelLeft,
  PanelLeftClose,
  PanelRight,
  PanelRightClose,
  Radio,
  RotateCcw,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type BoundingBox,
  type FleetFrame,
  type FleetHazard,
  type FleetVehicle,
  type HazardKind,
  MANUAL_KIND_LABELS,
  type SubscribeFrame,
  buildWsUrl,
  generateUuidV4,
  isConnectedFrame,
  isErrorFrame,
  isFleetFrame,
  isPongFrame,
  msToKmh,
} from "@dhundh-kavach/shared";
import { useWebTheme } from "@/context/ThemeContext";
import SignalStrengthBars from "@/components/SignalStrengthBars";
import {
  CONTROL_HEARTBEAT_INTERVAL_MS,
  CONTROL_SUBSCRIBE_INTERVAL_MS,
  CORRIDOR_CENTER,
  CORRIDOR_DEFAULT_ZOOM,
  DEFAULT_CONTROL_BBOX,
  WSS_URL,
  clampBboxToLimit,
  getAmazonLocationStyleUrl,
} from "./config";
import {
  CORRIDOR_MILESTONES,
  buildCorridorLineGeoJson,
  buildFogZonesGeoJson,
  buildGridGeoJson,
  buildYamunaRiverGeoJson,
  formatCardinalHeading,
} from "./corridorData";
import styles from "./LiveMapView.module.css";
import type {
  LiveMapViewProps,
  MapConnectionStatus,
  MapEventLogEntry,
  TelemetryHealth,
} from "./types";

const MAX_EVENT_LOGS = 60;
const INITIAL_BACKOFF_MS = 1_500;
const MAX_BACKOFF_MS = 30_000;
const RATE_LIMIT_BACKOFF_MS = 15_000;
const MOVEEND_DEBOUNCE_MS = 700;

// A flyTo across the corridor emits moveend repeatedly as it settles, and
// 400ms of debounce could not span a multi-second flight: one Reset View sent
// fifteen subscribes for viewports nobody was looking at. Below this, the
// viewport has not really changed and the fleet frame would be identical.
const BBOX_EPSILON_DEG = 0.004;

type MapThemeMode = "light" | "dark";

interface CartographyPalette {
  bg: string;
  grid: string;
  gridOpacity: number;
  river: string;
  riverOpacity: number;
  casing: string;
  casingOpacity: number;
  road: string;
  dash: string;
  dashOpacity: number;
  fogStroke: string;
  fogStrokeOpacity: number;
}

function getCartographyPalette(mode: MapThemeMode): CartographyPalette {
  if (mode === "dark") {
    return {
      bg: "#080d18",
      grid: "#1e293b",
      gridOpacity: 0.75,
      river: "#1d4ed8",
      riverOpacity: 0.65,
      casing: "#0f172a",
      casingOpacity: 0.95,
      road: "#64748b",
      dash: "#cbd5e1",
      dashOpacity: 0.7,
      fogStroke: "#f59e0b",
      fogStrokeOpacity: 0.4,
    };
  }

  return {
    bg: "#eef2f6",
    grid: "#cbd5e1",
    gridOpacity: 0.7,
    river: "#93c5fd",
    riverOpacity: 0.75,
    casing: "#ffffff",
    casingOpacity: 0.95,
    road: "#334155",
    dash: "#e2e8f0",
    dashOpacity: 0.9,
    fogStroke: "#d97706",
    fogStrokeOpacity: 0.28,
  };
}

function createFallbackVectorStyle(
  mode: MapThemeMode
): maplibregl.StyleSpecification {
  const palette = getCartographyPalette(mode);
  return {
    version: 8,
    name: `dhundh-kavach-corridor-${mode}`,
    sources: {},
    layers: [
      {
        id: "corridor-bg",
        type: "background",
        paint: {
          "background-color": palette.bg,
        },
      },
    ],
  };
}

function applyCorridorTheme(map: maplibregl.Map, mode: MapThemeMode): void {
  const palette = getCartographyPalette(mode);
  if (map.getLayer("corridor-bg")) {
    map.setPaintProperty("corridor-bg", "background-color", palette.bg);
  }
  if (map.getLayer("dk-grid-line")) {
    map.setPaintProperty("dk-grid-line", "line-color", palette.grid);
    map.setPaintProperty("dk-grid-line", "line-opacity", palette.gridOpacity);
  }
  if (map.getLayer("dk-river-line")) {
    map.setPaintProperty("dk-river-line", "line-color", palette.river);
    map.setPaintProperty("dk-river-line", "line-opacity", palette.riverOpacity);
  }
  if (map.getLayer("dk-corridor-glow")) {
    map.setPaintProperty("dk-corridor-glow", "line-color", palette.casing);
    map.setPaintProperty(
      "dk-corridor-glow",
      "line-opacity",
      palette.casingOpacity
    );
  }
  if (map.getLayer("dk-corridor-road")) {
    map.setPaintProperty("dk-corridor-road", "line-color", palette.road);
  }
  if (map.getLayer("dk-corridor-dash")) {
    map.setPaintProperty("dk-corridor-dash", "line-color", palette.dash);
    map.setPaintProperty("dk-corridor-dash", "line-opacity", palette.dashOpacity);
  }
  if (map.getLayer("dk-fog-circles")) {
    map.setPaintProperty(
      "dk-fog-circles",
      "circle-stroke-color",
      palette.fogStroke
    );
    map.setPaintProperty(
      "dk-fog-circles",
      "circle-stroke-opacity",
      palette.fogStrokeOpacity
    );
  }
}

const timeFormatter = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

function formatTimeIst(timestamp: number): string {
  return `${timeFormatter.format(new Date(timestamp))} IST`;
}

function formatConfidencePercent(confidence: number): number {
  const pct = confidence <= 1 ? confidence * 100 : confidence;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

function formatExpiryRemaining(expiresAt: number, nowMs: number): string {
  if (!nowMs) return formatTimeIst(expiresAt);
  const diffSec = Math.round((expiresAt - nowMs) / 1000);
  if (diffSec <= 0) return "Expired";
  if (diffSec < 60) return `in ${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return secs > 0 ? `in ${mins}m ${secs}s` : `in ${mins}m`;
}

function getHazardMeta(hazard: FleetHazard): {
  title: string;
  shortLabel: string;
  symbol: string;
  pinColor: string;
  pulseBorder: string;
  pulseBg: string;
  badgeClass: string;
} {
  if (hazard.manualKind) {
    const title = MANUAL_KIND_LABELS[hazard.manualKind].title;
    switch (hazard.manualKind) {
      case "accident":
        return {
          title,
          shortLabel: "Accident",
          symbol: "!",
          pinColor: "#dc2626",
          pulseBorder: "#ef4444",
          pulseBg: "rgba(239, 68, 68, 0.22)",
          badgeClass:
            "border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/15 dark:text-rose-300",
        };
      case "stopped":
        return {
          title,
          shortLabel: "Stopped",
          symbol: "■",
          pinColor: "#d97706",
          pulseBorder: "#f59e0b",
          pulseBg: "rgba(245, 158, 11, 0.22)",
          badgeClass:
            "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-300",
        };
      case "fog":
        return {
          title,
          shortLabel: "Thick fog",
          symbol: "~",
          pinColor: "#0284c7",
          pulseBorder: "#38bdf8",
          pulseBg: "rgba(56, 189, 248, 0.22)",
          badgeClass:
            "border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/15 dark:text-sky-300",
        };
      case "object":
      default:
        return {
          title,
          shortLabel: "Object",
          symbol: "▲",
          pinColor: "#ea580c",
          pulseBorder: "#f97316",
          pulseBg: "rgba(249, 115, 22, 0.22)",
          badgeClass:
            "border-orange-200 bg-orange-50 text-orange-700 dark:border-orange-500/30 dark:bg-orange-500/15 dark:text-orange-300",
        };
    }
  }

  return getHazardKindMeta(hazard.kind);
}

function getHazardKindMeta(kind: HazardKind): {
  title: string;
  shortLabel: string;
  symbol: string;
  pinColor: string;
  pulseBorder: string;
  pulseBg: string;
  badgeClass: string;
} {
  switch (kind) {
    case "crash":
      return {
        title: "Crash detected",
        shortLabel: "Crash",
        symbol: "!",
        pinColor: "#dc2626",
        pulseBorder: "#ef4444",
        pulseBg: "rgba(239, 68, 68, 0.24)",
        badgeClass:
          "border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/15 dark:text-rose-300",
      };
    case "brake":
      return {
        title: "Hard brake",
        shortLabel: "Brake",
        symbol: "▾",
        pinColor: "#ea580c",
        pulseBorder: "#f97316",
        pulseBg: "rgba(249, 115, 22, 0.22)",
        badgeClass:
          "border-orange-200 bg-orange-50 text-orange-700 dark:border-orange-500/30 dark:bg-orange-500/15 dark:text-orange-300",
      };
    case "stopped":
      return {
        title: "Stopped vehicle",
        shortLabel: "Stopped",
        symbol: "■",
        pinColor: "#d97706",
        pulseBorder: "#f59e0b",
        pulseBg: "rgba(245, 158, 11, 0.22)",
        badgeClass:
          "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-300",
      };
    case "manual":
    default:
      return {
        title: "Reported hazard",
        shortLabel: "Hazard",
        symbol: "▲",
        pinColor: "#0369a1",
        pulseBorder: "#0284c7",
        pulseBg: "rgba(2, 132, 199, 0.2)",
        badgeClass:
          "border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/15 dark:text-sky-300",
      };
  }
}

function getLogAccent(entry: MapEventLogEntry): {
  isAlert: boolean;
  titleClass: string;
  dotClass: string;
} {
  const key = entry.eventType.trim().toUpperCase();
  if (
    key.includes("ERROR") ||
    key.includes("CRASH") ||
    key.includes("HAZARD") ||
    key.includes("CLOSE_4400")
  ) {
    return {
      isAlert: true,
      titleClass: "text-rose-700 dark:text-rose-300",
      dotClass: "bg-rose-500",
    };
  }
  if (key.includes("RECONNECT") || key.includes("RATE") || key.includes("BRAKE")) {
    return {
      isAlert: false,
      titleClass: "text-amber-700 dark:text-amber-300",
      dotClass: "bg-amber-500",
    };
  }
  if (entry.direction === "OUT" || key.includes("SUBSCRIBE")) {
    return {
      isAlert: false,
      titleClass: "text-sky-700 dark:text-sky-300",
      dotClass: "bg-sky-500",
    };
  }
  return {
    isAlert: false,
    titleClass: "text-slate-800 dark:text-slate-100",
    dotClass: "bg-emerald-500",
  };
}

function getStatusPillDisplay(status: MapConnectionStatus): {
  label: string;
  dotClass: string;
  showReconnect: boolean;
} {
  switch (status) {
    case "CONNECTED":
      return { label: "Connected", dotClass: "bg-emerald-500", showReconnect: false };
    case "CONNECTING":
      return {
        label: "Connecting",
        dotClass: "bg-amber-500 animate-pulse",
        showReconnect: false,
      };
    case "RECONNECTING":
      return {
        label: "Reconnecting",
        dotClass: "bg-amber-500 animate-pulse",
        showReconnect: true,
      };
    case "ERROR":
      return { label: "Protocol Error", dotClass: "bg-rose-600", showReconnect: true };
    case "OFFLINE":
    default:
      return { label: "Offline", dotClass: "bg-rose-500", showReconnect: true };
  }
}

function ensureCorridorLayers(
  map: maplibregl.Map,
  showFogOverlay: boolean,
  includeVectorGrid: boolean,
  mode: MapThemeMode
): void {
  const palette = getCartographyPalette(mode);

  if (includeVectorGrid && !map.getSource("dk-grid")) {
    map.addSource("dk-grid", {
      type: "geojson",
      data: buildGridGeoJson(),
    });
    map.addLayer({
      id: "dk-grid-line",
      type: "line",
      source: "dk-grid",
      paint: {
        "line-color": palette.grid,
        "line-width": 1,
        "line-opacity": palette.gridOpacity,
      },
    });
  }

  if (!map.getSource("dk-river")) {
    map.addSource("dk-river", {
      type: "geojson",
      data: buildYamunaRiverGeoJson(),
    });
    map.addLayer({
      id: "dk-river-line",
      type: "line",
      source: "dk-river",
      paint: {
        "line-color": palette.river,
        "line-width": 5,
        "line-opacity": palette.riverOpacity,
      },
    });
  }

  if (!map.getSource("dk-corridor")) {
    map.addSource("dk-corridor", {
      type: "geojson",
      data: buildCorridorLineGeoJson(),
    });
    map.addLayer({
      id: "dk-corridor-glow",
      type: "line",
      source: "dk-corridor",
      layout: {
        "line-cap": "round",
        "line-join": "round",
      },
      paint: {
        "line-color": palette.casing,
        "line-width": 10,
        "line-opacity": palette.casingOpacity,
      },
    });
    map.addLayer({
      id: "dk-corridor-road",
      type: "line",
      source: "dk-corridor",
      layout: {
        "line-cap": "round",
        "line-join": "round",
      },
      paint: {
        "line-color": palette.road,
        "line-width": 5,
      },
    });
    map.addLayer({
      id: "dk-corridor-dash",
      type: "line",
      source: "dk-corridor",
      layout: {
        "line-cap": "round",
        "line-join": "round",
      },
      paint: {
        "line-color": palette.dash,
        "line-width": 1.5,
        "line-dasharray": [2, 2],
        "line-opacity": palette.dashOpacity,
      },
    });
  }

  if (!map.getSource("dk-fog-zones")) {
    map.addSource("dk-fog-zones", {
      type: "geojson",
      // Empty until the first fleet frame brings real readings. Drawing
      // nothing is the honest state for a corridor we have not observed yet.
      data: buildFogZonesGeoJson([]),
    });
    map.addLayer({
      id: "dk-fog-circles",
      type: "circle",
      source: "dk-fog-zones",
      layout: {
        visibility: showFogOverlay ? "visible" : "none",
      },
      paint: {
        "circle-radius": ["get", "radiusPx"],
        "circle-color": [
          "match",
          ["get", "density"],
          "DENSE",
          "#f59e0b",
          "MODERATE",
          "#fbbf24",
          "#94a3b8",
        ],
        "circle-opacity": ["get", "opacity"],
        "circle-blur": 0.75,
        "circle-stroke-color": palette.fogStroke,
        "circle-stroke-width": 1,
        "circle-stroke-opacity": palette.fogStrokeOpacity,
      },
    });
  }

  applyCorridorTheme(map, mode);
}

interface VehicleMarkerRefs {
  marker: maplibregl.Marker;
  root: HTMLDivElement;
  selectedRingEl: HTMLDivElement;
  discEl: HTMLDivElement;
  arrowSvg: SVGSVGElement;
  dotEl: HTMLSpanElement;
  speedEl: HTMLSpanElement;
  indexEl: HTMLSpanElement;
}

function createVehicleMarkerRefs(
  index: number,
  vehicle: FleetVehicle,
  onClick: (idx: number) => void
): VehicleMarkerRefs {
  const root = document.createElement("div");
  root.className = styles.dkMarkerRoot;
  root.dataset.vehicleIndex = String(index);
  root.addEventListener("click", (event) => {
    event.stopPropagation();
    const raw = root.dataset.vehicleIndex;
    if (raw !== undefined) onClick(Number(raw));
  });

  const iconWrap = document.createElement("div");
  iconWrap.className = styles.dkMarkerIconWrap;

  const selectedRingEl = document.createElement("div");
  selectedRingEl.className = styles.dkSelectedRing;
  selectedRingEl.style.display = "none";

  const discEl = document.createElement("div");
  discEl.className = styles.dkArrowDisc;

  const svgNs = "http://www.w3.org/2000/svg";
  const arrowSvg = document.createElementNS(svgNs, "svg");
  arrowSvg.setAttribute("viewBox", "0 0 24 24");
  arrowSvg.setAttribute("width", "14");
  arrowSvg.setAttribute("height", "14");
  arrowSvg.setAttribute("aria-hidden", "true");
  const arrowPath = document.createElementNS(svgNs, "path");
  arrowPath.setAttribute("d", "M12 3L19 19L12 15.5L5 19L12 3Z");
  arrowPath.setAttribute("fill", "#ffffff");
  arrowSvg.appendChild(arrowPath);

  const dotEl = document.createElement("span");
  dotEl.style.width = "8px";
  dotEl.style.height = "8px";
  dotEl.style.borderRadius = "999px";
  dotEl.style.backgroundColor = "#ffffff";
  dotEl.style.display = "none";

  discEl.appendChild(arrowSvg);
  discEl.appendChild(dotEl);

  iconWrap.appendChild(selectedRingEl);
  iconWrap.appendChild(discEl);

  const speedEl = document.createElement("span");
  speedEl.className = styles.dkSpeedBadge;

  const indexEl = document.createElement("span");
  indexEl.className = styles.dkIndexTag;

  root.appendChild(iconWrap);
  root.appendChild(speedEl);
  root.appendChild(indexEl);

  const marker = new maplibregl.Marker({
    element: root,
    anchor: "center",
  }).setLngLat([vehicle.lon, vehicle.lat]);

  return {
    marker,
    root,
    selectedRingEl,
    discEl,
    arrowSvg,
    dotEl,
    speedEl,
    indexEl,
  };
}

function updateVehicleMarkerRefs(
  refs: VehicleMarkerRefs,
  index: number,
  vehicle: FleetVehicle,
  isSelected: boolean
): void {
  refs.root.dataset.vehicleIndex = String(index);
  refs.root.classList.toggle(styles.dkMarkerSelected, isSelected);
  refs.selectedRingEl.style.display = isSelected ? "block" : "none";

  refs.marker.setLngLat([vehicle.lon, vehicle.lat]);

  if (vehicle.heading !== null && Number.isFinite(vehicle.heading)) {
    refs.discEl.classList.remove(styles.dkArrowDiscUnknownHeading);
    refs.arrowSvg.style.display = "block";
    refs.dotEl.style.display = "none";
    refs.arrowSvg.style.transform = `rotate(${Math.round(vehicle.heading)}deg)`;
  } else {
    refs.discEl.classList.add(styles.dkArrowDiscUnknownHeading);
    refs.arrowSvg.style.display = "none";
    refs.dotEl.style.display = "block";
  }

  refs.speedEl.textContent = `${msToKmh(vehicle.speed)} km/h`;
  refs.indexEl.textContent = `#${index + 1}`;
}

interface HazardMarkerRefs {
  marker: maplibregl.Marker;
  root: HTMLDivElement;
  pulseEl: HTMLDivElement;
  selectedRingEl: HTMLDivElement;
  discEl: HTMLDivElement;
  labelEl: HTMLSpanElement;
}

function createHazardMarkerRefs(
  hazard: FleetHazard,
  onClick: (hazardId: string) => void
): HazardMarkerRefs {
  const root = document.createElement("div");
  root.className = styles.dkHazardRoot;
  root.dataset.hazardId = hazard.hazardId;
  root.addEventListener("click", (event) => {
    event.stopPropagation();
    const id = root.dataset.hazardId;
    if (id) onClick(id);
  });

  const iconWrap = document.createElement("div");
  iconWrap.className = styles.dkHazardIconWrap;

  const pulseEl = document.createElement("div");
  pulseEl.className = styles.dkHazardPulseRing;

  const selectedRingEl = document.createElement("div");
  selectedRingEl.className = styles.dkHazardSelectedRing;
  selectedRingEl.style.display = "none";

  const discEl = document.createElement("div");
  discEl.className = styles.dkHazardDisc;

  iconWrap.appendChild(pulseEl);
  iconWrap.appendChild(selectedRingEl);
  iconWrap.appendChild(discEl);

  const labelEl = document.createElement("span");
  labelEl.className = styles.dkHazardLabel;

  root.appendChild(iconWrap);
  root.appendChild(labelEl);

  const marker = new maplibregl.Marker({
    element: root,
    anchor: "center",
  }).setLngLat([hazard.lon, hazard.lat]);

  return {
    marker,
    root,
    pulseEl,
    selectedRingEl,
    discEl,
    labelEl,
  };
}

function updateHazardMarkerRefs(
  refs: HazardMarkerRefs,
  hazard: FleetHazard,
  isSelected: boolean
): void {
  const meta = getHazardMeta(hazard);
  refs.root.dataset.hazardId = hazard.hazardId;
  refs.root.classList.toggle(styles.dkHazardSelected, isSelected);
  refs.selectedRingEl.style.display = isSelected ? "block" : "none";
  refs.pulseEl.style.borderColor = meta.pulseBorder;
  refs.pulseEl.style.backgroundColor = meta.pulseBg;
  refs.discEl.style.backgroundColor = meta.pinColor;
  refs.discEl.textContent = meta.symbol;
  refs.labelEl.textContent = meta.shortLabel;
  refs.marker.setLngLat([hazard.lon, hazard.lat]);
}

function createLogId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

export function LiveMapView({
  wssUrl,
  externalStatus,
  externalFleet,
  externalLogs,
  lastFleetReceivedAt: lastFleetReceivedAtProp,
  fleetAgeSec: fleetAgeSecProp,
  telemetryHealth: telemetryHealthProp,
  signalBars: signalBarsProp,
  includeSim: includeSimProp,
  onToggleIncludeSim,
  onSubscribeBbox,
  onReconnect,
}: LiveMapViewProps = {}) {
  const { mode } = useWebTheme();
  const isExternallyManaged = externalStatus !== undefined;
  const effectiveWssUrl = wssUrl ?? WSS_URL;

  const amazonStyleUrl = useMemo(() => getAmazonLocationStyleUrl(), []);
  const [tileMode, setTileMode] = useState<"AWS_LIVE" | "OFFLINE_VECTOR">(
    amazonStyleUrl ? "AWS_LIVE" : "OFFLINE_VECTOR"
  );
  const [showFogOverlay, setShowFogOverlay] = useState<boolean>(true);

  const [localStatus, setLocalStatus] =
    useState<MapConnectionStatus>("OFFLINE");
  const [localFleet, setLocalFleet] = useState<FleetFrame | null>(null);
  const [localLastFleetAt, setLocalLastFleetAt] = useState<number | null>(null);
  const [localTickMs, setLocalTickMs] = useState<number>(0);
  const [localLogs, setLocalLogs] = useState<MapEventLogEntry[]>([]);
  const [localIncludeSim, setLocalIncludeSim] = useState<boolean>(false);

  const [selectedHazardId, setSelectedHazardId] = useState<string | null>(null);
  const [selectedVehicleIdx, setSelectedVehicleIdx] = useState<number | null>(
    null
  );
  const [nowMs, setNowMs] = useState<number>(0);

  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [fleetPanelOpen, setFleetPanelOpen] = useState<boolean>(true);
  const [activityPanelOpen, setActivityPanelOpen] = useState<boolean>(true);

  useEffect(() => {
    if (window.innerWidth < 1024) {
      setFleetPanelOpen(false);
      setActivityPanelOpen(false);
    }
  }, []);

  const activeStatus: MapConnectionStatus = isExternallyManaged
    ? externalStatus
    : localStatus;
  const activeFleet: FleetFrame | null = isExternallyManaged
    ? (externalFleet ?? null)
    : localFleet;
  const activeLogs: MapEventLogEntry[] = isExternallyManaged
    ? (externalLogs ?? [])
    : localLogs;
  const activeIncludeSim: boolean =
    includeSimProp !== undefined ? includeSimProp : localIncludeSim;

  useEffect(() => {
    if (isExternallyManaged) return;
    setLocalTickMs(Date.now());
    const id = window.setInterval(() => setLocalTickMs(Date.now()), 2_000);
    return () => window.clearInterval(id);
  }, [isExternallyManaged]);

  const effectiveLastFleetAt = isExternallyManaged
    ? (lastFleetReceivedAtProp ?? null)
    : localLastFleetAt;

  const effectiveFleetAgeSec = useMemo<number | null>(() => {
    if (fleetAgeSecProp !== undefined) return fleetAgeSecProp;
    if (localTickMs > 0 && effectiveLastFleetAt !== null) {
      return Math.max(0, Math.floor((localTickMs - effectiveLastFleetAt) / 1000));
    }
    return null;
  }, [effectiveLastFleetAt, fleetAgeSecProp, localTickMs]);

  const effectiveTelemetryHealth = useMemo<TelemetryHealth>(() => {
    if (telemetryHealthProp !== undefined) return telemetryHealthProp;
    if (activeStatus === "OFFLINE" || activeStatus === "ERROR") {
      return "offline";
    }
    if (activeStatus === "CONNECTING" || activeStatus === "RECONNECTING") {
      return "fallback";
    }
    if (effectiveFleetAgeSec !== null && effectiveFleetAgeSec > 10) {
      return "stale";
    }
    return "live";
  }, [activeStatus, effectiveFleetAgeSec, telemetryHealthProp]);

  const effectiveSignalBars = useMemo<0 | 1 | 2 | 3 | 4>(() => {
    if (signalBarsProp !== undefined) return signalBarsProp;
    if (activeStatus === "OFFLINE" || activeStatus === "ERROR") return 0;
    if (activeStatus === "CONNECTING" || activeStatus === "RECONNECTING") {
      return 1;
    }
    if (effectiveFleetAgeSec !== null && effectiveFleetAgeSec > 10) return 2;
    if (effectiveFleetAgeSec !== null && effectiveFleetAgeSec <= 4) return 4;
    return 3;
  }, [activeStatus, effectiveFleetAgeSec, signalBarsProp]);

  const vehicles = useMemo(
    () => activeFleet?.vehicles ?? [],
    [activeFleet]
  );
  const hazards = useMemo(
    () => activeFleet?.hazards ?? [],
    [activeFleet]
  );
  const counts = activeFleet?.counts ?? {
    vehicles: vehicles.length,
    hazards: hazards.length,
    alertsLast60s: 0,
  };

  const selectedHazard: FleetHazard | null = useMemo(() => {
    if (!selectedHazardId) return null;
    return hazards.find((h) => h.hazardId === selectedHazardId) ?? null;
  }, [hazards, selectedHazardId]);

  const selectedVehicle: FleetVehicle | null = useMemo(() => {
    if (selectedVehicleIdx === null) return null;
    return vehicles[selectedVehicleIdx] ?? null;
  }, [selectedVehicleIdx, vehicles]);

  const hasSelectedHazard = selectedHazard !== null;
  // Keep expiry countdown ticking only while a hazard popover is open
  useEffect(() => {
    if (!hasSelectedHazard) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [hasSelectedHazard]);

  const sectionRef = useRef<HTMLElement | null>(null);
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const vehicleMarkersRef = useRef<Map<number, VehicleMarkerRefs>>(new Map());
  const hazardMarkersRef = useRef<Map<string, HazardMarkerRefs>>(new Map());
  const milestoneMarkersRef = useRef<maplibregl.Marker[]>([]);
  const hasAutoFocusedRealVehicleRef = useRef<boolean>(false);
  const prevIncludeSimRef = useRef<boolean>(activeIncludeSim);

  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsFullscreen(document.fullscreenElement === sectionRef.current);
    };
    document.addEventListener("fullscreenchange", handleFullscreenChange);
    return () => {
      document.removeEventListener("fullscreenchange", handleFullscreenChange);
    };
  }, []);

  const showFogRef = useRef(showFogOverlay);
  const tileModeRef = useRef(tileMode);
  const themeModeRef = useRef<MapThemeMode>(mode);
  const currentBboxRef = useRef<BoundingBox>(DEFAULT_CONTROL_BBOX);
  const includeSimRef = useRef<boolean>(activeIncludeSim);
  const onSubscribeBboxRef = useRef(onSubscribeBbox);

  useEffect(() => {
    showFogRef.current = showFogOverlay;
  }, [showFogOverlay]);

  useEffect(() => {
    tileModeRef.current = tileMode;
  }, [tileMode]);

  useEffect(() => {
    includeSimRef.current = activeIncludeSim;
  }, [activeIncludeSim]);

  useEffect(() => {
    onSubscribeBboxRef.current = onSubscribeBbox;
  }, [onSubscribeBbox]);

  // Standalone WebSocket refs
  const wsRef = useRef<WebSocket | null>(null);
  const wsReadyRef = useRef<boolean>(false);
  const sidRef = useRef<string | null>(null);
  const helloTimerRef = useRef<number | null>(null);
  const hbIntervalRef = useRef<number | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const backoffAttemptRef = useRef<number>(0);
  const unmountedRef = useRef<boolean>(false);
  const manualCloseRef = useRef<boolean>(false);
  const connectFnRef = useRef<() => void>(() => {});

  const appendLog = useCallback(
    (entry: Omit<MapEventLogEntry, "id" | "timestamp">) => {
      const next: MapEventLogEntry = {
        ...entry,
        id: createLogId(entry.eventType),
        timestamp: Date.now(),
      };
      setLocalLogs((prev) => [next, ...prev].slice(0, MAX_EVENT_LOGS));
    },
    []
  );

  const sendSubscribeFrame = useCallback(
    (bbox: BoundingBox, includeSimVal: boolean, logIt: boolean) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN || !wsReadyRef.current) {
        return;
      }
      const clamped = clampBboxToLimit(bbox, 0.95);
      const frame: SubscribeFrame = {
        type: "subscribe",
        bbox: clamped,
        intervalMs: CONTROL_SUBSCRIBE_INTERVAL_MS,
        includeSim: includeSimVal,
      };
      try {
        ws.send(JSON.stringify(frame));
        if (logIt) {
          appendLog({
            direction: "OUT",
            eventType: "SUBSCRIBE",
            title: "Viewport updated",
            summary: `Subscribed [${clamped[0].toFixed(2)}, ${clamped[1].toFixed(2)} → ${clamped[2].toFixed(2)}, ${clamped[3].toFixed(2)}] · sim ${includeSimVal ? "on" : "off"}`,
          });
        }
      } catch {
        // Ignore transient send error on closing socket
      }
    },
    [appendLog]
  );

  const clearSocketTimers = useCallback(() => {
    if (helloTimerRef.current !== null) {
      window.clearTimeout(helloTimerRef.current);
      helloTimerRef.current = null;
    }
    if (hbIntervalRef.current !== null) {
      window.clearInterval(hbIntervalRef.current);
      hbIntervalRef.current = null;
    }
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const connectStandaloneSocket = useCallback(() => {
    if (isExternallyManaged || unmountedRef.current) return;
    if (typeof WebSocket === "undefined") return;

    clearSocketTimers();

    if (wsRef.current) {
      manualCloseRef.current = true;
      try {
        wsRef.current.close();
      } catch {
        // ignore close error
      }
      wsRef.current = null;
    }
    manualCloseRef.current = false;
    wsReadyRef.current = false;

    if (!sidRef.current) {
      sidRef.current = generateUuidV4();
    }

    const url = buildWsUrl({
      baseUrl: effectiveWssUrl,
      sid: sidRef.current,
      role: "control",
    });

    setLocalStatus(backoffAttemptRef.current > 0 ? "RECONNECTING" : "CONNECTING");

    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch {
      setLocalStatus("ERROR");
      appendLog({
        direction: "SYSTEM",
        eventType: "WS_ERROR",
        title: "Connection error",
        summary: "Could not open control WebSocket URL.",
      });
      return;
    }

    wsRef.current = socket;

    socket.onopen = () => {
      if (helloTimerRef.current !== null) {
        window.clearTimeout(helloTimerRef.current);
      }
      helloTimerRef.current = window.setTimeout(() => {
        helloTimerRef.current = null;
        if (
          !unmountedRef.current &&
          wsRef.current === socket &&
          !wsReadyRef.current &&
          socket.readyState === WebSocket.OPEN
        ) {
          try {
            socket.send(JSON.stringify({ type: "hello" }));
          } catch {
            // ignore transient send error
          }
        }
      }, 1_500);
    };

    socket.onmessage = (event: MessageEvent<string>) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data);
      } catch {
        return;
      }

      if (isConnectedFrame(parsed)) {
        if (helloTimerRef.current !== null) {
          window.clearTimeout(helloTimerRef.current);
          helloTimerRef.current = null;
        }
        wsReadyRef.current = true;
        backoffAttemptRef.current = 0;
        setLocalStatus("CONNECTED");
        appendLog({
          direction: "IN",
          eventType: "CONNECTED",
          title: "Stream connected",
          summary: "Protocol v1.2 control handshake confirmed.",
        });

        sendSubscribeFrame(
          currentBboxRef.current,
          includeSimRef.current,
          true
        );

        hbIntervalRef.current = window.setInterval(() => {
          if (wsRef.current?.readyState === WebSocket.OPEN) {
            try {
              wsRef.current.send(JSON.stringify({ type: "hb" }));
            } catch {
              // ignore
            }
          }
        }, CONTROL_HEARTBEAT_INTERVAL_MS);
        return;
      }

      if (isFleetFrame(parsed)) {
        setLocalFleet(parsed);
        setLocalLastFleetAt(Date.now());
        return;
      }

      if (isPongFrame(parsed)) {
        return;
      }

      if (isErrorFrame(parsed)) {
        appendLog({
          direction: "IN",
          eventType: `ERROR_${parsed.code}`,
          title: `Server error (${parsed.code})`,
          summary: parsed.message,
        });
        if (parsed.code === "NOT_SUBSCRIBED" && wsReadyRef.current) {
          sendSubscribeFrame(
            currentBboxRef.current,
            includeSimRef.current,
            false
          );
        } else if (parsed.code === "BBOX_TOO_LARGE" && wsReadyRef.current) {
          const safe = clampBboxToLimit(currentBboxRef.current, 0.9);
          currentBboxRef.current = safe;
          sendSubscribeFrame(safe, includeSimRef.current, true);
        }
      }
    };

    socket.onerror = () => {
      // onclose handles state transition and backoff cleanly
    };

    socket.onclose = (event: CloseEvent) => {
      if (wsRef.current === socket) {
        wsRef.current = null;
      }
      wsReadyRef.current = false;
      if (helloTimerRef.current !== null) {
        window.clearTimeout(helloTimerRef.current);
        helloTimerRef.current = null;
      }
      if (hbIntervalRef.current !== null) {
        window.clearInterval(hbIntervalRef.current);
        hbIntervalRef.current = null;
      }

      if (unmountedRef.current || manualCloseRef.current) {
        return;
      }

      if (event.code === 4400) {
        setLocalStatus("ERROR");
        appendLog({
          direction: "SYSTEM",
          eventType: "CLOSE_4400",
          title: "Protocol rejected (4400)",
          summary: "Check WSS URL or protocol version. Auto-reconnect paused.",
        });
        return;
      }

      if (event.code === 4429) {
        const delay = RATE_LIMIT_BACKOFF_MS + Math.floor(Math.random() * 3_000);
        setLocalStatus("RECONNECTING");
        appendLog({
          direction: "SYSTEM",
          eventType: "RATE_LIMITED",
          title: "Rate limited (4429)",
          summary: `Waiting ${Math.round(delay / 1000)}s before reconnecting.`,
        });
        reconnectTimerRef.current = window.setTimeout(() => {
          connectFnRef.current();
        }, delay);
        return;
      }

      const attempt = backoffAttemptRef.current;
      backoffAttemptRef.current = Math.min(attempt + 1, 6);
      const baseDelay = Math.min(
        MAX_BACKOFF_MS,
        INITIAL_BACKOFF_MS * Math.pow(2, attempt)
      );
      const jitter = Math.floor(Math.random() * 800);
      const delay = baseDelay + jitter;

      setLocalStatus("RECONNECTING");
      appendLog({
        direction: "SYSTEM",
        eventType: "RECONNECTING",
        title: "Connection lost",
        summary: `Reconnecting in ${Math.max(1, Math.round(delay / 1000))}s…`,
      });
      reconnectTimerRef.current = window.setTimeout(() => {
        connectFnRef.current();
      }, delay);
    };
  }, [
    appendLog,
    clearSocketTimers,
    effectiveWssUrl,
    isExternallyManaged,
    sendSubscribeFrame,
  ]);

  useEffect(() => {
    connectFnRef.current = connectStandaloneSocket;
  }, [connectStandaloneSocket]);

  useEffect(() => {
    unmountedRef.current = false;
    if (!isExternallyManaged) {
      connectStandaloneSocket();
    }
    return () => {
      unmountedRef.current = true;
      clearSocketTimers();
      if (wsRef.current) {
        manualCloseRef.current = true;
        try {
          wsRef.current.close();
        } catch {
          // ignore
        }
        wsRef.current = null;
      }
    };
  }, [clearSocketTimers, connectStandaloneSocket, isExternallyManaged]);

  const handleManualReconnect = useCallback(() => {
    if (isExternallyManaged) {
      onReconnect?.();
      return;
    }
    backoffAttemptRef.current = 0;
    connectStandaloneSocket();
  }, [connectStandaloneSocket, isExternallyManaged, onReconnect]);

  const handleToggleIncludeSim = useCallback(() => {
    const next = !activeIncludeSim;
    if (includeSimProp === undefined) {
      setLocalIncludeSim(next);
    }
    includeSimRef.current = next;
    onToggleIncludeSim?.(next);
    if (!isExternallyManaged) {
      sendSubscribeFrame(currentBboxRef.current, next, true);
    }
  }, [
    activeIncludeSim,
    includeSimProp,
    isExternallyManaged,
    onToggleIncludeSim,
    sendSubscribeFrame,
  ]);

  const handleSelectHazard = useCallback((hazard: FleetHazard | null, flyTo = false) => {
    if (!hazard) {
      setSelectedHazardId(null);
      return;
    }
    setSelectedVehicleIdx(null);
    setSelectedHazardId(hazard.hazardId);
    setNowMs(Date.now());
    if (flyTo && mapRef.current) {
      mapRef.current.flyTo({
        center: [hazard.lon, hazard.lat],
        zoom: Math.max(mapRef.current.getZoom(), 12.2),
        duration: 550,
      });
    }
  }, []);

  const handleSelectVehicle = useCallback(
    (index: number | null, vehicle: FleetVehicle | null, flyTo = false) => {
      if (index === null || !vehicle) {
        setSelectedVehicleIdx(null);
        return;
      }
      setSelectedHazardId(null);
      setSelectedVehicleIdx(index);
      if (flyTo && mapRef.current) {
        mapRef.current.flyTo({
          center: [vehicle.lon, vehicle.lat],
          zoom: Math.max(mapRef.current.getZoom(), 12.2),
          duration: 550,
        });
      }
    },
    []
  );

  const handleHazardMarkerClickRef = useRef<(hazardId: string) => void>(() => {});
  const handleVehicleMarkerClickRef = useRef<(index: number) => void>(() => {});

  useEffect(() => {
    handleHazardMarkerClickRef.current = (hazardId: string) => {
      const target = hazards.find((h) => h.hazardId === hazardId) ?? null;
      handleSelectHazard(target, false);
    };
  }, [handleSelectHazard, hazards]);

  useEffect(() => {
    handleVehicleMarkerClickRef.current = (index: number) => {
      const target = vehicles[index] ?? null;
      handleSelectVehicle(index, target, false);
    };
  }, [handleSelectVehicle, vehicles]);

  const handleToggleFullscreen = useCallback(async () => {
    const el = sectionRef.current;
    if (!el) return;
    try {
      if (document.fullscreenElement === el) {
        await document.exitFullscreen();
      } else {
        await el.requestFullscreen();
      }
    } catch {
      // Ignore fullscreen rejection due to browser policy restrictions
    }
  }, []);

  // Smart camera: focus real deployed vehicles when Live Only, or corridor when switching to Include Sim
  useEffect(() => {
    const prev = prevIncludeSimRef.current;
    prevIncludeSimRef.current = activeIncludeSim;
    const map = mapRef.current;

    if (prev !== activeIncludeSim) {
      hasAutoFocusedRealVehicleRef.current = false;
      if (!prev && activeIncludeSim && map) {
        map.flyTo({
          center: CORRIDOR_CENTER,
          zoom: CORRIDOR_DEFAULT_ZOOM,
          duration: 600,
        });
      }
      return;
    }

    if (
      !activeIncludeSim &&
      vehicles.length > 0 &&
      map &&
      !hasAutoFocusedRealVehicleRef.current
    ) {
      const first = vehicles[0];
      hasAutoFocusedRealVehicleRef.current = true;
      map.flyTo({
        center: [first.lon, first.lat],
        zoom: Math.max(map.getZoom(), 13),
        duration: 650,
      });
    }
  }, [activeIncludeSim, vehicles]);

  const handleRecenterCorridor = useCallback(() => {
    const map = mapRef.current;
    if (!map) return;
    if (!activeIncludeSim && vehicles.length > 0) {
      const first = vehicles[0];
      map.flyTo({
        center: [first.lon, first.lat],
        zoom: 13.5,
        duration: 600,
      });
      return;
    }
    map.flyTo({
      center: CORRIDOR_CENTER,
      zoom: CORRIDOR_DEFAULT_ZOOM,
      duration: 600,
    });
  }, [activeIncludeSim, vehicles]);

  // Keep a ref to sendSubscribeFrame so the MapLibre moveend handler stays stable
  const sendSubscribeRef = useRef(sendSubscribeFrame);
  useEffect(() => {
    sendSubscribeRef.current = sendSubscribeFrame;
  }, [sendSubscribeFrame]);

  // Initialize MapLibre GL JS once on mount
  useEffect(() => {
    const container = mapContainerRef.current;
    if (!container || mapRef.current) return;

    const initialStyle: string | maplibregl.StyleSpecification =
      amazonStyleUrl ?? createFallbackVectorStyle(themeModeRef.current);

    let fellBackToOffline = !amazonStyleUrl;

    const map = new maplibregl.Map({
      container,
      style: initialStyle,
      center: CORRIDOR_CENTER,
      zoom: CORRIDOR_DEFAULT_ZOOM,
      attributionControl: false,
    });

    map.addControl(
      new maplibregl.NavigationControl({ showCompass: false }),
      "bottom-right"
    );
    const bottomRightCtrl = container.querySelector(
      ".maplibregl-ctrl-bottom-right"
    ) as HTMLElement | null;
    if (bottomRightCtrl) {
      bottomRightCtrl.style.bottom = "46px";
    }

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            map.resize();
          })
        : null;
    resizeObserver?.observe(container);

    const mountLayers = () => {
      try {
        ensureCorridorLayers(
          map,
          showFogRef.current,
          tileModeRef.current === "OFFLINE_VECTOR" || fellBackToOffline,
          themeModeRef.current
        );
      } catch {
        // Style might still be transitioning during fallback
      }
    };

    map.on("load", mountLayers);
    map.on("style.load", mountLayers);

    map.on("click", () => {
      setSelectedHazardId(null);
      setSelectedVehicleIdx(null);
    });

    let moveendTimer: number | null = null;
    const handleMoveEnd = () => {
      if (moveendTimer !== null) {
        window.clearTimeout(moveendTimer);
      }
      moveendTimer = window.setTimeout(() => {
        // Still flying: the camera will emit another moveend when it lands,
        // and that is the only viewport worth asking about.
        if (map.isMoving() || map.isZooming() || map.isRotating()) {
          handleMoveEnd();
          return;
        }
        const bounds = map.getBounds();
        const rawBbox: BoundingBox = [
          bounds.getSouth(),
          bounds.getWest(),
          bounds.getNorth(),
          bounds.getEast(),
        ];
        const clamped = clampBboxToLimit(rawBbox, 0.95);

        const prev = currentBboxRef.current;
        const unchanged =
          prev &&
          prev.every((v, i) => Math.abs(v - clamped[i]) < BBOX_EPSILON_DEG);
        if (unchanged) return;

        currentBboxRef.current = clamped;

        if (onSubscribeBboxRef.current) {
          onSubscribeBboxRef.current(clamped);
        } else {
          sendSubscribeRef.current(clamped, includeSimRef.current, false);
        }
      }, MOVEEND_DEBOUNCE_MS);
    };

    map.on("moveend", handleMoveEnd);

    map.on("error", () => {
      if (!fellBackToOffline) {
        fellBackToOffline = true;
        setTileMode("OFFLINE_VECTOR");
        try {
          map.setStyle(createFallbackVectorStyle(themeModeRef.current));
        } catch {
          // Ignore style transition errors on unmount
        }
      }
    });

    // Mount corridor milestone labels
    const milestoneMarkers: maplibregl.Marker[] = [];
    for (const ms of CORRIDOR_MILESTONES) {
      const el = document.createElement("div");
      el.className = styles.dkMilestoneMarker;

      const dot = document.createElement("span");
      dot.className = styles.dkMilestoneDot;

      const text = document.createElement("span");
      text.textContent = `${ms.kmMarker} · ${ms.label}`;

      el.appendChild(dot);
      el.appendChild(text);

      const msMarker = new maplibregl.Marker({
        element: el,
        anchor: "left",
        offset: [8, 0],
      })
        .setLngLat([ms.lng, ms.lat])
        .addTo(map);
      milestoneMarkers.push(msMarker);
    }

    milestoneMarkersRef.current = milestoneMarkers;
    mapRef.current = map;

    const vehicleRegistry = vehicleMarkersRef.current;
    const hazardRegistry = hazardMarkersRef.current;

    return () => {
      resizeObserver?.disconnect();
      if (moveendTimer !== null) {
        window.clearTimeout(moveendTimer);
      }
      for (const item of vehicleRegistry.values()) {
        item.marker.remove();
      }
      vehicleRegistry.clear();
      for (const item of hazardRegistry.values()) {
        item.marker.remove();
      }
      hazardRegistry.clear();
      for (const msMarker of milestoneMarkersRef.current) {
        msMarker.remove();
      }
      milestoneMarkersRef.current = [];
      map.remove();
      mapRef.current = null;
    };
  }, [amazonStyleUrl]);

  // Sync MapLibre GL inline offline vector & corridor cartography palette with theme mode
  useEffect(() => {
    themeModeRef.current = mode;
    const map = mapRef.current;
    if (!map) return;
    try {
      applyCorridorTheme(map, mode);
    } catch {
      // Map style may not be ready yet; mountLayers will apply latest themeModeRef
    }
  }, [mode]);

  // Real visibility readings, refreshed with every fleet frame. A cell the
  // backend reports as clear produces no feature, so an unfogged corridor
  // correctly shows nothing rather than a decorative patch.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    try {
      const source = map.getSource("dk-fog-zones") as
        | maplibregl.GeoJSONSource
        | undefined;
      if (!source?.setData) return;
      source.setData(buildFogZonesGeoJson(activeFleet?.fog ?? []));
    } catch {
      // Style not ready yet; mountLayers seeds the source on load.
    }
  }, [activeFleet]);

  // Toggle Fog Visibility layer inside MapLibre GL
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    try {
      if (map.getLayer("dk-fog-circles")) {
        map.setLayoutProperty(
          "dk-fog-circles",
          "visibility",
          showFogOverlay ? "visible" : "none"
        );
      }
    } catch {
      // Map style may not be ready yet
    }
  }, [showFogOverlay]);

  // Sync anonymous vehicle Markers with MapLibre GL
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const registry = vehicleMarkersRef.current;
    for (const [idx, entry] of registry.entries()) {
      if (idx >= vehicles.length) {
        entry.marker.remove();
        registry.delete(idx);
      }
    }

    for (let idx = 0; idx < vehicles.length; idx += 1) {
      const vehicle = vehicles[idx];
      const isSelected = idx === selectedVehicleIdx;
      const existing = registry.get(idx);
      if (existing) {
        updateVehicleMarkerRefs(existing, idx, vehicle, isSelected);
      } else {
        const created = createVehicleMarkerRefs(idx, vehicle, (clickedIdx) =>
          handleVehicleMarkerClickRef.current(clickedIdx)
        );
        updateVehicleMarkerRefs(created, idx, vehicle, isSelected);
        created.marker.addTo(map);
        registry.set(idx, created);
      }
    }
  }, [selectedVehicleIdx, vehicles]);

  // Sync pulsing hazard Markers with MapLibre GL
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const registry = hazardMarkersRef.current;
    const activeIds = new Set(hazards.map((h) => h.hazardId));

    for (const [id, entry] of registry.entries()) {
      if (!activeIds.has(id)) {
        entry.marker.remove();
        registry.delete(id);
      }
    }

    for (const hazard of hazards) {
      const isSelected = hazard.hazardId === selectedHazardId;
      const existing = registry.get(hazard.hazardId);
      if (existing) {
        updateHazardMarkerRefs(existing, hazard, isSelected);
      } else {
        const created = createHazardMarkerRefs(hazard, (clickedId) =>
          handleHazardMarkerClickRef.current(clickedId)
        );
        updateHazardMarkerRefs(created, hazard, isSelected);
        created.marker.addTo(map);
        registry.set(hazard.hazardId, created);
      }
    }
  }, [hazards, selectedHazardId]);

  const statusPill = getStatusPillDisplay(activeStatus);
  const showCachedSnapshot =
    (effectiveTelemetryHealth === "fallback" ||
      effectiveTelemetryHealth === "offline") &&
    vehicles.length > 0;

  const telemetryPill = (() => {
    switch (effectiveTelemetryHealth) {
      case "live":
        return {
          label:
            effectiveFleetAgeSec !== null
              ? `Telemetry Live · ${effectiveFleetAgeSec}s ago`
              : "Telemetry Live",
          pillClass:
            "border-emerald-200/90 bg-white/95 text-emerald-700 dark:border-emerald-500/35 dark:bg-[#101622]/90 dark:text-emerald-300",
        };
      case "stale":
        return {
          label:
            effectiveFleetAgeSec !== null
              ? `Stale Feed · ${effectiveFleetAgeSec}s ago`
              : "Stale Feed",
          pillClass:
            "border-amber-200/90 bg-amber-50/95 text-amber-800 dark:border-amber-500/40 dark:bg-[#1a160c]/90 dark:text-amber-300",
        };
      case "fallback":
        return {
          label: "Fallback · Reconnecting",
          pillClass:
            "border-amber-200/90 bg-amber-50/95 text-amber-800 dark:border-amber-500/40 dark:bg-[#1a160c]/90 dark:text-amber-300",
        };
      case "offline":
      default:
        return {
          label: "Telemetry Offline",
          pillClass:
            "border-rose-200/90 bg-rose-50/95 text-rose-700 dark:border-rose-500/40 dark:bg-[#1f1015]/90 dark:text-rose-300",
        };
    }
  })();

  return (
    <section
      ref={sectionRef}
      className="relative h-full w-full min-h-[560px] overflow-hidden bg-[#eef2f6] dark:bg-[#080d18]"
      aria-label="Dhundh Kavach Full-Screen Live Control Map"
    >
      {/* Full-Screen Edge-to-Edge MapLibre GL JS Canvas */}
      <div ref={mapContainerRef} className={styles.mapCanvasHost} />

      {/* Translucent Fog Visibility Overlay */}
      {showFogOverlay && <div className={styles.fogAtmosphere} />}

      {/* Top-Left Floating HUD Bar */}
      <div className="absolute top-3 left-3 z-20 flex flex-wrap items-center gap-2">
        <div className="inline-flex items-center gap-2 rounded-xl border border-slate-200/85 bg-white/90 px-2.5 py-1.5 shadow-md backdrop-blur-md dark:border-slate-700/75 dark:bg-[#0d1422]/88">
          <button
            type="button"
            onClick={() => setFleetPanelOpen((prev) => !prev)}
            aria-expanded={fleetPanelOpen}
            aria-label={fleetPanelOpen ? "Collapse corridor feed drawer" : "Open corridor feed drawer"}
            title={fleetPanelOpen ? "Hide Corridor Feed" : "Show Corridor Feed"}
            className={`inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg transition ${
              fleetPanelOpen
                ? "bg-sky-50 text-sky-700 dark:bg-sky-500/20 dark:text-sky-300"
                : "text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-slate-50"
            }`}
          >
            {fleetPanelOpen ? (
              <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
            ) : (
              <PanelLeft className="h-4 w-4" aria-hidden="true" />
            )}
          </button>

          <span
            className="h-4 w-px bg-slate-200 dark:bg-slate-700"
            aria-hidden="true"
          />

          <div className="flex items-center gap-3 px-0.5 text-[11px]">
            <div className="flex items-baseline gap-1 whitespace-nowrap">
              <span className="font-mono text-xs font-bold tabular-nums text-slate-900 dark:text-slate-50">
                {counts.vehicles}
              </span>
              <span className="font-semibold text-slate-500 dark:text-slate-400">
                Vehicles
              </span>
            </div>
            <div className="flex items-baseline gap-1 whitespace-nowrap">
              <span
                className={`font-mono text-xs font-bold tabular-nums ${
                  counts.hazards > 0
                    ? "text-rose-600 dark:text-rose-400"
                    : "text-slate-900 dark:text-slate-50"
                }`}
              >
                {counts.hazards}
              </span>
              <span className="font-semibold text-slate-500 dark:text-slate-400">
                Hazards
              </span>
            </div>
            <div className="hidden items-baseline gap-1 whitespace-nowrap sm:flex">
              <span className="font-mono text-xs font-bold tabular-nums text-slate-900 dark:text-slate-50">
                {counts.alertsLast60s}
              </span>
              <span className="font-semibold text-slate-500 dark:text-slate-400">
                Alerts/60s
              </span>
            </div>
          </div>

          <span
            className="h-4 w-px bg-slate-200 dark:bg-slate-700"
            aria-hidden="true"
          />

          <span
            className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] font-bold tracking-wide ${
              activeIncludeSim
                ? "border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-500/35 dark:bg-sky-500/15 dark:text-sky-300"
                : "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/35 dark:bg-emerald-500/15 dark:text-emerald-300"
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                activeIncludeSim
                  ? "bg-sky-500 dark:bg-sky-400"
                  : "bg-emerald-500 dark:bg-emerald-400"
              }`}
              aria-hidden="true"
            />
            {activeIncludeSim ? "Live + Sim" : "Live Only"}
          </span>
        </div>

        {/* Standalone Mode Floating WS Status Chip */}
        {!isExternallyManaged && (
          <div
            className="inline-flex items-center gap-2 rounded-xl border border-slate-200/85 bg-white/90 px-3 py-2 text-xs font-semibold text-slate-700 shadow-md backdrop-blur-md dark:border-slate-700/75 dark:bg-[#0d1422]/88 dark:text-slate-200"
            title={`WebSocket: ${effectiveWssUrl}`}
          >
            <Radio
              className="h-3.5 w-3.5 shrink-0 text-slate-500 dark:text-slate-400"
              aria-hidden="true"
            />
            <span className={`h-2 w-2 rounded-full ${statusPill.dotClass}`} />
            <span className="whitespace-nowrap">WS: {statusPill.label}</span>
            {statusPill.showReconnect && (
              <button
                type="button"
                onClick={handleManualReconnect}
                className="ml-0.5 inline-flex cursor-pointer items-center gap-1 rounded-md bg-sky-600 px-2 py-0.5 text-[11px] font-bold text-white transition hover:bg-sky-700 dark:bg-sky-500 dark:hover:bg-sky-400"
              >
                <RotateCcw className="h-3 w-3" aria-hidden="true" />
                <span>Reconnect</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* Top-Right Floating Map Toolbar */}
      <div className="absolute top-3 right-3 z-20 inline-flex items-center gap-1 rounded-xl border border-slate-200/85 bg-white/90 p-1 shadow-md backdrop-blur-md dark:border-slate-700/75 dark:bg-[#0d1422]/88">
        <button
          type="button"
          onClick={() => setShowFogOverlay((prev) => !prev)}
          aria-pressed={showFogOverlay}
          aria-label={showFogOverlay ? "Hide fog overlay" : "Show fog overlay"}
          title="Fog Overlay"
          className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-semibold transition ${
            showFogOverlay
              ? "bg-sky-50 text-sky-700 dark:bg-sky-500/20 dark:text-sky-300"
              : "text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-slate-50"
          }`}
        >
          <CloudFog className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="hidden md:inline">Fog Overlay</span>
        </button>

        <span
          className="h-4 w-px bg-slate-200 dark:bg-slate-700"
          aria-hidden="true"
        />

        <button
          type="button"
          onClick={handleRecenterCorridor}
          aria-label="Reset map view"
          title="Reset View"
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-100 hover:text-slate-900 dark:text-slate-200 dark:hover:bg-slate-800 dark:hover:text-slate-50"
        >
          <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="hidden xl:inline">Reset View</span>
        </button>

        <span
          className="h-4 w-px bg-slate-200 dark:bg-slate-700"
          aria-hidden="true"
        />

        <button
          type="button"
          onClick={() => setActivityPanelOpen((prev) => !prev)}
          aria-expanded={activityPanelOpen}
          aria-label={activityPanelOpen ? "Collapse activity log drawer" : "Open activity log drawer"}
          title={activityPanelOpen ? "Hide Activity Log" : "Show Activity Log"}
          className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-semibold transition ${
            activityPanelOpen
              ? "bg-sky-50 text-sky-700 dark:bg-sky-500/20 dark:text-sky-300"
              : "text-slate-700 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-200 dark:hover:bg-slate-800 dark:hover:text-slate-50"
          }`}
        >
          <Activity className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="hidden sm:inline">Activity</span>
          <span className="rounded-full bg-slate-200/80 px-1.5 py-0.5 font-mono text-[10px] font-bold leading-none tabular-nums text-slate-700 dark:bg-slate-800 dark:text-slate-200">
            {activeLogs.length}
          </span>
          {activityPanelOpen ? (
            <PanelRightClose className="hidden h-3.5 w-3.5 shrink-0 md:inline" aria-hidden="true" />
          ) : (
            <PanelRight className="hidden h-3.5 w-3.5 shrink-0 md:inline" aria-hidden="true" />
          )}
        </button>

        <span
          className="h-4 w-px bg-slate-200 dark:bg-slate-700"
          aria-hidden="true"
        />

        <button
          type="button"
          onClick={handleToggleFullscreen}
          aria-label={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
          title={isFullscreen ? "Exit Fullscreen" : "Fullscreen"}
          className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-slate-700 transition hover:bg-slate-100 hover:text-slate-900 dark:text-slate-200 dark:hover:bg-slate-800 dark:hover:text-slate-50"
        >
          {isFullscreen ? (
            <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
          )}
        </button>
      </div>

      {/* Top-Center Transient Notice */}
      {showCachedSnapshot && (
        <div className="pointer-events-none absolute top-16 left-1/2 z-20 flex -translate-x-1/2 flex-col items-center gap-2">
          <div className="inline-flex items-center gap-1.5 rounded-full border border-amber-200/90 bg-amber-50/95 px-3 py-1 text-[11px] font-semibold text-amber-800 shadow-md backdrop-blur-md dark:border-amber-500/35 dark:bg-[#1a160c]/90 dark:text-amber-200">
            <span
              className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500 dark:bg-amber-400"
              aria-hidden="true"
            />
            <span className="whitespace-nowrap">
              Showing cached telemetry snapshot
            </span>
          </div>
        </div>
      )}

      {/* Left Floating Drawer: Corridor Feed (Include Sim, Active Hazards & Vehicles) */}
      {fleetPanelOpen && (
        <aside
          className="absolute top-16 left-3 bottom-14 z-15 flex w-[276px] max-w-[calc(100%-1.5rem)] flex-col overflow-hidden rounded-2xl border border-slate-200/85 bg-white/90 shadow-lg backdrop-blur-md dark:border-slate-700/75 dark:bg-[#0d1422]/88"
          aria-label="Corridor Feed Drawer"
        >
          <div className="flex items-center justify-between border-b border-slate-200/80 px-3.5 py-2.5 dark:border-slate-800/80">
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-slate-100">
              Corridor Feed
            </h2>
            <button
              type="button"
              onClick={() => setFleetPanelOpen(false)}
              aria-label="Collapse corridor feed drawer"
              className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-lg text-slate-500 transition hover:bg-slate-200/70 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
            >
              <PanelLeftClose className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>

          {/* Include Sim Toggle */}
          <div className="flex items-center justify-between border-b border-slate-200/80 px-3.5 py-2.5 dark:border-slate-800/80">
            <div className="min-w-0 pr-2">
              <span className="block text-xs font-semibold text-slate-800 dark:text-slate-100">
                Include Sim
              </span>
              <span className="block text-[10px] text-slate-500 dark:text-slate-400">
                {activeIncludeSim
                  ? "Showing simulated + live cars"
                  : "Real deployed phones only"}
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={activeIncludeSim}
              aria-label="Include simulated vehicles"
              onClick={handleToggleIncludeSim}
              className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors ${
                activeIncludeSim
                  ? "border-sky-600 bg-sky-600 dark:border-sky-500 dark:bg-sky-500"
                  : "border-slate-300 bg-slate-200 dark:border-slate-700 dark:bg-slate-800"
              }`}
            >
              <span
                className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow-xs transition-transform dark:bg-slate-50 ${
                  activeIncludeSim ? "translate-x-4" : "translate-x-0.5"
                }`}
              />
            </button>
          </div>

          <div
            className={`${styles.customScroll} flex flex-1 flex-col gap-3 overflow-y-auto p-3`}
          >
            {/* Active Alerts & Hazards List */}
            <div>
              <div className="mb-1.5 flex items-center justify-between px-0.5">
                <h3 className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  <AlertTriangle
                    className="h-3.5 w-3.5 text-rose-500 dark:text-rose-400"
                    aria-hidden="true"
                  />
                  <span>Active Alerts &amp; Hazards</span>
                </h3>
                <span className="rounded-full bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                  {hazards.length}
                </span>
              </div>
              {hazards.length === 0 ? (
                <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/60 px-3 py-2.5 text-center text-[11px] text-slate-500 dark:border-slate-800 dark:bg-slate-900/40 dark:text-slate-400">
                  No active hazards in view
                </div>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {hazards.map((hazard) => {
                    const meta = getHazardMeta(hazard);
                    const isSelected = hazard.hazardId === selectedHazardId;
                    return (
                      <button
                        key={hazard.hazardId}
                        type="button"
                        onClick={() => handleSelectHazard(hazard, true)}
                        className={`flex w-full cursor-pointer flex-col gap-1 rounded-xl border px-3 py-2 text-left transition ${
                          isSelected
                            ? "border-rose-400 bg-rose-50/80 ring-1 ring-rose-200 dark:border-rose-500/70 dark:bg-rose-500/15 dark:ring-rose-500/30"
                            : "border-slate-200/80 bg-white/80 hover:border-slate-300 hover:bg-slate-50 dark:border-slate-800 dark:bg-slate-900/60 dark:hover:border-slate-700 dark:hover:bg-slate-800/80"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              className="h-2.5 w-2.5 shrink-0 rounded-full"
                              style={{ backgroundColor: meta.pinColor }}
                            />
                            <span className="truncate text-xs font-bold text-slate-900 dark:text-slate-50">
                              {meta.title}
                            </span>
                          </div>
                          <span
                            className={`shrink-0 rounded-full border px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${meta.badgeClass}`}
                          >
                            {formatConfidencePercent(hazard.confidence)}%
                          </span>
                        </div>
                        <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                          <span>
                            {hazard.reports}{" "}
                            {hazard.reports === 1 ? "report" : "reports"}
                          </span>
                          <span className="font-mono text-[10px] tabular-nums">
                            {formatTimeIst(hazard.expiresAt)}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Anonymous Vehicles List */}
            <div>
              <div className="mb-1.5 flex items-center justify-between px-0.5">
                <h3 className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  <Car
                    className="h-3.5 w-3.5 text-teal-600 dark:text-teal-400"
                    aria-hidden="true"
                  />
                  <span>Anonymous Vehicles</span>
                </h3>
                <span className="rounded-full bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                  {vehicles.length}
                </span>
              </div>
              {vehicles.length === 0 ? (
                <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/60 px-3 py-2.5 text-center text-[11px] text-slate-500 dark:border-slate-800 dark:bg-slate-900/40 dark:text-slate-400">
                  No vehicles in current viewport
                </div>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {vehicles.map((vehicle, idx) => {
                    const isSelected = idx === selectedVehicleIdx;
                    const hasHeading =
                      vehicle.heading !== null &&
                      Number.isFinite(vehicle.heading);
                    return (
                      <button
                        key={`veh-${idx}-${vehicle.lat.toFixed(3)}-${vehicle.lon.toFixed(3)}`}
                        type="button"
                        onClick={() => handleSelectVehicle(idx, vehicle, true)}
                        className={`flex w-full cursor-pointer items-center justify-between rounded-xl border px-3 py-2 text-left transition ${
                          isSelected
                            ? "border-sky-500 bg-sky-50/80 ring-1 ring-sky-200 dark:border-sky-400/70 dark:bg-sky-500/15 dark:ring-sky-500/30"
                            : "border-slate-200/80 bg-white/80 hover:border-slate-300 hover:bg-slate-50 dark:border-slate-800 dark:bg-slate-900/60 dark:hover:border-slate-700 dark:hover:bg-slate-800/80"
                        }`}
                      >
                        <div className="flex items-center gap-2">
                          <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-teal-700 text-white dark:bg-teal-600">
                            {hasHeading ? (
                              <Navigation
                                className="h-3 w-3"
                                fill="currentColor"
                                aria-hidden="true"
                                style={{
                                  transform: `rotate(${Math.round(vehicle.heading as number) - 45}deg)`,
                                }}
                              />
                            ) : (
                              <span className="h-2 w-2 rounded-full bg-white" />
                            )}
                          </span>
                          <span className="font-mono text-xs font-bold tabular-nums text-slate-900 dark:text-slate-50">
                            #{idx + 1}
                          </span>
                        </div>
                        <div className="flex items-center gap-2 text-xs">
                          <span className="font-mono font-semibold tabular-nums text-slate-800 dark:text-slate-200">
                            {msToKmh(vehicle.speed)} km/h
                          </span>
                          <span className="w-8 text-right font-mono text-[10px] text-slate-500 dark:text-slate-400">
                            {hasHeading
                              ? formatCardinalHeading(vehicle.heading as number)
                              : "—"}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </aside>
      )}

      {/* Right Floating Activity Log Drawer (bottom-36 clears MapLibre zoom +/- & telemetry pill) */}
      {activityPanelOpen && (
        <aside
          className="absolute top-16 right-3 bottom-36 z-15 flex w-[276px] max-w-[calc(100%-1.5rem)] flex-col overflow-hidden rounded-2xl border border-slate-200/85 bg-white/90 shadow-lg backdrop-blur-md dark:border-slate-700/75 dark:bg-[#0d1422]/88"
          aria-label="Activity Log Drawer"
        >
          <div className="flex items-center justify-between border-b border-slate-200/80 px-3.5 py-2.5 dark:border-slate-800/80">
            <div className="flex min-w-0 items-center gap-2">
              <Activity
                className="h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400"
                aria-hidden="true"
              />
              <h2 className="truncate text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-slate-100">
                Activity Log
              </h2>
              {hazards.length > 0 && (
                <span className="shrink-0 rounded-full border border-rose-200 bg-rose-50 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/15 dark:text-rose-300">
                  {hazards.length}
                </span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <span className="rounded-full bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                {activeLogs.length}
              </span>
              <button
                type="button"
                onClick={() => setActivityPanelOpen(false)}
                aria-label="Collapse activity log drawer"
                className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-lg text-slate-500 transition hover:bg-slate-200/70 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
              >
                <PanelRightClose className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>

          <div
            className={`${styles.customScroll} flex flex-1 flex-col gap-2 overflow-y-auto p-3`}
          >
            {activeLogs.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/50 p-4 text-center text-xs text-slate-500 dark:border-slate-800 dark:bg-slate-900/40 dark:text-slate-400">
                Waiting for corridor activity…
              </div>
            ) : (
              activeLogs.map((entry) => {
                const accent = getLogAccent(entry);
                return (
                  <article
                    key={entry.id}
                    className={`flex flex-col gap-1 rounded-xl border px-3 py-2.5 text-xs ${
                      accent.isAlert
                        ? "border-rose-200/80 bg-rose-50/50 dark:border-rose-500/30 dark:bg-rose-500/10"
                        : "border-slate-100 bg-slate-50/70 dark:border-slate-800/90 dark:bg-slate-900/50"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${accent.dotClass}`}
                        />
                        <span
                          className={`truncate text-xs font-semibold ${accent.titleClass}`}
                        >
                          {entry.title}
                        </span>
                      </div>
                      <span className="shrink-0 font-mono text-[10px] tabular-nums text-slate-400 dark:text-slate-500">
                        {formatTimeIst(entry.timestamp)}
                      </span>
                    </div>

                    <p className="text-[11px] leading-relaxed text-slate-600 dark:text-slate-300">
                      {entry.summary}
                    </p>
                  </article>
                );
              })
            )}
          </div>
        </aside>
      )}

      {/* Bottom-Center Floating Hazard Inspector Popover */}
      {selectedHazard && (() => {
        const meta = getHazardMeta(selectedHazard);
        return (
          <div
            role="dialog"
            aria-label={`Hazard details for ${meta.title}`}
            className="absolute bottom-4 left-1/2 z-20 w-[296px] max-w-[calc(100%-1.5rem)] -translate-x-1/2 rounded-2xl border border-slate-200/90 bg-white/95 p-3.5 text-slate-900 shadow-xl backdrop-blur-md dark:border-slate-700/85 dark:bg-[#0d1422]/95 dark:text-slate-50 dark:shadow-2xl"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <AlertTriangle
                  className="h-4 w-4 shrink-0"
                  style={{ color: meta.pinColor }}
                  aria-hidden="true"
                />
                <span className="truncate text-sm font-bold text-slate-900 dark:text-slate-50">
                  {meta.title}
                </span>
              </div>
              <button
                type="button"
                onClick={() => handleSelectHazard(null)}
                aria-label="Close hazard details"
                className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-lg text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 dark:text-slate-500 dark:hover:bg-slate-800 dark:hover:text-slate-200"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            <div className="mt-2.5 grid grid-cols-2 gap-2 rounded-xl bg-slate-50 p-2.5 text-xs dark:bg-slate-900/70 dark:ring-1 dark:ring-slate-800/80">
              <div>
                <span className="block text-[10px] font-medium text-slate-500 dark:text-slate-400">
                  Confidence
                </span>
                <span className="font-mono font-bold tabular-nums text-slate-900 dark:text-slate-50">
                  {formatConfidencePercent(selectedHazard.confidence)}%
                </span>
              </div>
              <div>
                <span className="block text-[10px] font-medium text-slate-500 dark:text-slate-400">
                  Reports
                </span>
                <span className="font-mono font-bold tabular-nums text-slate-900 dark:text-slate-50">
                  {selectedHazard.reports}
                </span>
              </div>
              <div>
                <span className="block text-[10px] font-medium text-slate-500 dark:text-slate-400">
                  Expires
                </span>
                <span className="font-mono text-[11px] font-semibold tabular-nums text-slate-900 dark:text-slate-50">
                  {formatExpiryRemaining(selectedHazard.expiresAt, nowMs)}
                </span>
              </div>
              <div>
                <span className="block text-[10px] font-medium text-slate-500 dark:text-slate-400">
                  Position
                </span>
                <span className="font-mono text-[11px] font-semibold tabular-nums text-slate-900 dark:text-slate-50">
                  {selectedHazard.lat.toFixed(4)}, {selectedHazard.lon.toFixed(4)}
                </span>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Bottom-Center Floating Anonymous Vehicle Inspector Popover */}
      {!selectedHazard && selectedVehicle && selectedVehicleIdx !== null && (
        <div
          role="dialog"
          aria-label={`Details for vehicle #${selectedVehicleIdx + 1}`}
          className="absolute bottom-4 left-1/2 z-20 w-[290px] max-w-[calc(100%-1.5rem)] -translate-x-1/2 rounded-2xl border border-slate-200/90 bg-white/95 p-3.5 text-slate-900 shadow-xl backdrop-blur-md dark:border-slate-700/85 dark:bg-[#0d1422]/95 dark:text-slate-50 dark:shadow-2xl"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-teal-700 text-white dark:bg-teal-600">
                {selectedVehicle.heading !== null &&
                Number.isFinite(selectedVehicle.heading) ? (
                  <Navigation
                    className="h-3 w-3"
                    fill="currentColor"
                    aria-hidden="true"
                    style={{
                      transform: `rotate(${Math.round(selectedVehicle.heading) - 45}deg)`,
                    }}
                  />
                ) : (
                  <span className="h-1.5 w-1.5 rounded-full bg-white" />
                )}
              </span>
              <span className="font-mono text-sm font-bold tabular-nums text-slate-900 dark:text-slate-50">
                Vehicle #{selectedVehicleIdx + 1}
              </span>
            </div>
            <button
              type="button"
              onClick={() => handleSelectVehicle(null, null)}
              aria-label="Close vehicle details"
              className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-lg text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 dark:text-slate-500 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>

          <div className="mt-2.5 grid grid-cols-2 gap-2 rounded-xl bg-slate-50 p-2.5 text-xs dark:bg-slate-900/70 dark:ring-1 dark:ring-slate-800/80">
            <div>
              <span className="block text-[10px] font-medium text-slate-500 dark:text-slate-400">
                Speed
              </span>
              <span className="font-mono font-bold tabular-nums text-slate-900 dark:text-slate-50">
                {msToKmh(selectedVehicle.speed)} km/h
              </span>
            </div>
            <div>
              <span className="block text-[10px] font-medium text-slate-500 dark:text-slate-400">
                Heading
              </span>
              <span className="font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-50">
                {selectedVehicle.heading !== null &&
                Number.isFinite(selectedVehicle.heading)
                  ? `${Math.round(selectedVehicle.heading)}° ${formatCardinalHeading(selectedVehicle.heading)}`
                  : "—"}
              </span>
            </div>
            <div className="col-span-2">
              <span className="block text-[10px] font-medium text-slate-500 dark:text-slate-400">
                Coordinates
              </span>
              <span className="font-mono text-[11px] font-semibold tabular-nums text-slate-900 dark:text-slate-50">
                {selectedVehicle.lat.toFixed(5)},{" "}
                {selectedVehicle.lon.toFixed(5)}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Bottom-Left Compact Tile Source Chip */}
      <div className="pointer-events-none absolute bottom-3 left-3 z-10 inline-flex items-center gap-2 rounded-full border border-slate-200/85 bg-white/90 px-3 py-1 text-[11px] font-semibold text-slate-700 shadow-md backdrop-blur-md dark:border-slate-700/75 dark:bg-[#0d1422]/88 dark:text-slate-200">
        <Layers
          className="h-3.5 w-3.5 shrink-0 text-slate-500 dark:text-slate-400"
          aria-hidden="true"
        />
        <span
          className={`h-2 w-2 rounded-full ${
            tileMode === "AWS_LIVE" ? "bg-sky-500" : "bg-amber-500"
          }`}
        />
        <span className="whitespace-nowrap">
          {tileMode === "AWS_LIVE"
            ? "Amazon Location Service · © OpenStreetMap contributors"
            : "Corridor Vector Map · © OpenStreetMap contributors"}
        </span>
      </div>

      {/* Bottom-Right Telemetry Signal Pill */}
      <div
        className={`absolute bottom-3 right-3 z-10 inline-flex items-center gap-2 rounded-full border px-3 py-1 text-[11px] font-semibold shadow-md backdrop-blur-md transition-colors ${telemetryPill.pillClass}`}
      >
        <SignalStrengthBars
          bars={effectiveSignalBars}
          size="sm"
          label={telemetryPill.label}
        />
        <span className="whitespace-nowrap tabular-nums">
          {telemetryPill.label}
        </span>
        {effectiveTelemetryHealth === "offline" && (
          <button
            type="button"
            onClick={handleManualReconnect}
            className="ml-0.5 cursor-pointer rounded-full bg-rose-600 px-2 py-0.5 text-[10px] font-bold text-white transition hover:bg-rose-700 dark:bg-rose-500 dark:hover:bg-rose-400"
          >
            Retry
          </button>
        )}
      </div>
    </section>
  );
}

export default LiveMapView;
