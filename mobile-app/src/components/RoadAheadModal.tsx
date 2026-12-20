import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { LinearGradient } from "expo-linear-gradient";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import type {
  HazardKind,
  HazardSnapshotItem,
  TrafficVehicle,
  VehicleClass,
} from "@dhundh-kavach/shared";
import {
  MAP_PROVIDER,
  MAPLIBRE_DARK_STYLE_URL,
  MAPLIBRE_LIGHT_STYLE_URL,
  getMobileMapStyleUrl,
} from "../config/env";
import { usePreferences } from "../context/PreferencesContext";
import type { TranslationStrings, UiLanguage } from "../i18n/translations";
import type { BackgroundLocationState } from "../services/backgroundLocationService";
import type { AppTheme } from "../theme/theme";

type IoniconName = React.ComponentProps<typeof Ionicons>["name"];

const CLOSE_VEHICLE_RADIUS_M = 300;
const MAX_TRAFFIC_RADIUS_M = 900;

export interface RoadAheadModalProps {
  visible: boolean;
  onClose: () => void;
  serviceState: BackgroundLocationState;
}

interface HazardVisualMeta {
  color: string;
  glow: string;
  icon: IoniconName;
}

interface MapPayloadHazard {
  hazardId: string;
  kind: HazardKind;
  lat: number;
  lon: number;
  distanceM: number;
  color: string;
  label: string;
  selected: boolean;
}

interface MapPayloadVehicle {
  lat: number;
  lon: number;
  heading: number | null;
  distanceM: number;
  ahead: boolean;
  cls: VehicleClass;
  code: string;
  speed: number;
}

interface MapPayload {
  isDark: boolean;
  lat: number;
  lon: number;
  heading: number | null;
  maxRangeM: number;
  closeVehicles: MapPayloadVehicle[];
  heatVehicles: Array<{
    lat: number;
    lon: number;
    distanceM: number;
    ahead: boolean;
  }>;
  hazards: MapPayloadHazard[];
  youLabel: string;
}

function triggerSelectionHaptic(): void {
  try {
    void Haptics.selectionAsync().catch(() => {});
  } catch {
    // Ignore on unsupported web/runtime environments
  }
}

function computeBearingDeg(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const toDeg = (rad: number) => (rad * 180) / Math.PI;
  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const dLambda = toRad(lon2 - lon1);
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x =
    Math.cos(phi1) * Math.sin(phi2) -
    Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  return ((toDeg(Math.atan2(y, x)) % 360) + 360) % 360;
}

function getHazardVisual(hz: HazardSnapshotItem): HazardVisualMeta {
  const byKind: Record<HazardKind, HazardVisualMeta> = {
    crash: {
      color: "#EF4444",
      glow: "rgba(239, 68, 68, 0.28)",
      icon: "alert",
    },
    stopped: {
      color: "#F59E0B",
      glow: "rgba(245, 158, 11, 0.28)",
      icon: "hand-left",
    },
    brake: {
      color: "#F97316",
      glow: "rgba(249, 115, 22, 0.28)",
      icon: "warning",
    },
    manual: {
      color: "#3B82F6",
      glow: "rgba(59, 130, 246, 0.28)",
      icon:
        hz.manualKind === "fog"
          ? "cloud"
          : hz.manualKind === "accident"
            ? "alert"
            : hz.manualKind === "stopped"
              ? "hand-left"
              : "alert-circle",
    },
  };
  return byKind[hz.kind];
}

function getHazardLabel(
  hz: HazardSnapshotItem,
  t: TranslationStrings,
  uiLang: UiLanguage
): string {
  if (hz.kind === "crash") return t.hazards.accident;
  if (hz.kind === "stopped") return t.hazards.stoppedVehicle;
  if (hz.kind === "brake") {
    return uiLang === "hi" ? "अचानक ब्रेक" : "Hard Brake";
  }
  if (hz.manualKind === "accident") return t.hazards.accident;
  if (hz.manualKind === "stopped") return t.hazards.stoppedVehicle;
  if (hz.manualKind === "fog") return t.hazards.thickFog;
  return t.hazards.roadObject;
}

function getVehicleClassCode(cls: VehicleClass): string {
  if (cls === "truck") return "T";
  if (cls === "bus") return "B";
  if (cls === "motorcycle") return "M";
  return "C";
}

function getVehicleClassLabel(
  cls: VehicleClass,
  t: TranslationStrings
): string {
  if (cls === "truck") return t.settings.vehicleTruck;
  if (cls === "bus") return t.settings.vehicleBus;
  if (cls === "motorcycle") return t.settings.vehicleMoto;
  return t.settings.vehicleCar;
}

function getVehicleClassIcon(cls: VehicleClass): IoniconName {
  if (cls === "truck") return "cube-outline";
  if (cls === "bus") return "bus-outline";
  if (cls === "motorcycle") return "bicycle-outline";
  return "car-outline";
}

function escapeForInject(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function buildMapHtml(
  initialStyleUrl: string | null,
  initialIsDark: boolean,
  initialLat: number,
  initialLon: number
): string {
  const safeStyleUrl = JSON.stringify(initialStyleUrl);
  const safeIsDark = JSON.stringify(initialIsDark);
  const safeLat = JSON.stringify(initialLat);
  const safeLon = JSON.stringify(initialLon);
  const safeIsPublicMapLibre = JSON.stringify(MAP_PROVIDER === "maplibre");
  const safeLightUrl = JSON.stringify(MAPLIBRE_LIGHT_STYLE_URL);
  const safeDarkUrl = JSON.stringify(MAPLIBRE_DARK_STYLE_URL);

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no" />
<link rel="stylesheet" href="https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css" />
<script src="https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js"></script>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body, #map, #fallback {
    width: 100%; height: 100%; overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  body.dark { background: #0B111E; color: #F1F5F9; }
  body.light { background: #EEF4F2; color: #0F172A; }
  .maplibregl-ctrl-bottom-left,
  .maplibregl-ctrl-bottom-right,
  .maplibregl-ctrl-top-left,
  .maplibregl-ctrl-top-right { display: none !important; }
  #fallback {
    position: absolute; inset: 0; display: none;
    align-items: center; justify-content: center;
  }
  #fallback canvas { width: 100%; height: 100%; display: block; }
  .dk-driver {
    width: 28px; height: 28px; position: relative;
    display: flex; align-items: center; justify-content: center;
  }
  .dk-driver-halo {
    position: absolute; inset: -7px; border-radius: 999px;
    background: rgba(16, 185, 129, 0.24);
    border: 1.5px solid rgba(16, 185, 129, 0.45);
  }
  .dk-driver-core {
    width: 24px; height: 24px; border-radius: 999px;
    background: #059669; border: 2px solid #FFFFFF;
    box-shadow: 0 3px 10px rgba(4, 120, 87, 0.55);
    display: flex; align-items: center; justify-content: center;
    transform-origin: center center;
  }
  .dk-veh {
    display: flex; flex-direction: column; align-items: center;
    pointer-events: none;
  }
  .dk-veh-dot {
    width: 20px; height: 20px; border-radius: 999px;
    border: 2px solid #FFFFFF;
    color: #FFFFFF; font-size: 9.5px; font-weight: 800;
    display: flex; align-items: center; justify-content: center;
    box-shadow: 0 2px 6px rgba(0,0,0,0.35);
  }
  .dk-veh-dist {
    margin-top: 2px; padding: 1px 4px; border-radius: 999px;
    font-size: 9px; font-weight: 800; line-height: 11px;
    background: rgba(255,255,255,0.94); color: #0F172A;
    border: 1px solid rgba(15,23,42,0.18);
    font-variant-numeric: tabular-nums;
  }
  body.dark .dk-veh-dist {
    background: rgba(11,18,32,0.92); color: #F8FAFC;
    border-color: rgba(148,163,184,0.35);
  }
  .dk-hz {
    display: flex; flex-direction: column; align-items: center;
    cursor: pointer;
  }
  .dk-hz-wrap {
    position: relative; width: 26px; height: 26px;
    display: flex; align-items: center; justify-content: center;
  }
  .dk-hz-pulse {
    position: absolute; inset: -3px; border-radius: 999px;
    animation: dkPulse 1.5s ease-out infinite;
  }
  @keyframes dkPulse {
    0% { transform: scale(0.8); opacity: 0.75; }
    100% { transform: scale(1.75); opacity: 0; }
  }
  .dk-hz-core {
    width: 20px; height: 20px; border-radius: 999px;
    border: 2px solid #FFFFFF; color: #FFFFFF;
    font-size: 11px; font-weight: 900;
    display: flex; align-items: center; justify-content: center;
    box-shadow: 0 2px 8px rgba(0,0,0,0.4);
  }
  .dk-hz-core.sel { transform: scale(1.2); box-shadow: 0 0 0 3px rgba(255,255,255,0.85), 0 3px 10px rgba(0,0,0,0.45); }
  .dk-hz-dist {
    margin-top: 2px; padding: 1px 5px; border-radius: 999px;
    font-size: 9px; font-weight: 800; line-height: 11px;
    background: rgba(15,23,42,0.88); color: #FFFFFF;
    font-variant-numeric: tabular-nums;
  }
</style>
</head>
<body class="${initialIsDark ? "dark" : "light"}">
<div id="map"></div>
<div id="fallback"><canvas id="fbCanvas"></canvas></div>
<script>
(function() {
  var STYLE_URL = ${safeStyleUrl};
  var PUBLIC_MAPLIBRE = ${safeIsPublicMapLibre};
  var LIGHT_STYLE_URL = ${safeLightUrl};
  var DARK_STYLE_URL = ${safeDarkUrl};
  var appliedStyleUrl = STYLE_URL;
  var isDark = ${safeIsDark};
  var centerLat = ${safeLat};
  var centerLon = ${safeLon};
  var latestPayload = null;
  var map = null;
  var mapReady = false;
  var usingFallbackStyle = false;
  var usingCanvasFallback = false;
  var driverMarker = null;
  var vehicleMarkers = [];
  var hazardMarkers = [];

  function makeInlineStyle(dark) {
    return {
      version: 8,
      sources: {},
      layers: [
        {
          id: "dk-bg",
          type: "background",
          paint: {
            "background-color": dark ? "#0B111E" : "#EEF4F2"
          }
        }
      ]
    };
  }

  function makeHeatGeoJson(vehicles) {
    return {
      type: "FeatureCollection",
      features: (vehicles || []).map(function(v) {
        return {
          type: "Feature",
          geometry: { type: "Point", coordinates: [v.lon, v.lat] },
          properties: {
            weight: v.ahead ? 1.0 : 0.65
          }
        };
      })
    };
  }

  function makeRingsGeoJson(lat, lon, maxM) {
    var radii = [300, 600, maxM || 900];
    var features = [];
    var R = 6371000;
    for (var i = 0; i < radii.length; i++) {
      var r = radii[i];
      var coords = [];
      for (var deg = 0; deg <= 360; deg += 10) {
        var rad = (deg * Math.PI) / 180;
        var dLat = (r * Math.cos(rad)) / R;
        var dLon = (r * Math.sin(rad)) / (R * Math.cos((lat * Math.PI) / 180));
        coords.push([lon + (dLon * 180) / Math.PI, lat + (dLat * 180) / Math.PI]);
      }
      features.push({
        type: "Feature",
        geometry: { type: "LineString", coordinates: coords },
        properties: { radius: r, close: r === 300 ? 1 : 0 }
      });
    }
    return { type: "FeatureCollection", features: features };
  }

  function ensureDataLayers() {
    if (!map) return;
    var emptyFC = { type: "FeatureCollection", features: [] };

    if (!map.getSource("dk-rings-src")) {
      map.addSource("dk-rings-src", { type: "geojson", data: emptyFC });
    }
    if (!map.getLayer("dk-rings-layer")) {
      map.addLayer({
        id: "dk-rings-layer",
        type: "line",
        source: "dk-rings-src",
        paint: {
          "line-color": [
            "case",
            ["==", ["get", "close"], 1],
            isDark ? "rgba(16,185,129,0.45)" : "rgba(5,150,105,0.42)",
            isDark ? "rgba(148,163,184,0.22)" : "rgba(15,23,42,0.16)"
          ],
          "line-width": ["case", ["==", ["get", "close"], 1], 1.5, 1],
          "line-dasharray": [2, 2]
        }
      });
    }

    if (!map.getSource("dk-heat-src")) {
      map.addSource("dk-heat-src", { type: "geojson", data: emptyFC });
    }
    if (!map.getLayer("dk-traffic-heat")) {
      map.addLayer({
        id: "dk-traffic-heat",
        type: "heatmap",
        source: "dk-heat-src",
        maxzoom: 19,
        paint: {
          "heatmap-weight": ["coalesce", ["get", "weight"], 0.8],
          "heatmap-intensity": ["interpolate", ["linear"], ["zoom"], 11, 0.8, 16, 1.8],
          "heatmap-radius": ["interpolate", ["linear"], ["zoom"], 11, 18, 15, 34, 17, 48],
          "heatmap-opacity": 0.78,
          "heatmap-color": [
            "interpolate", ["linear"], ["heatmap-density"],
            0, "rgba(14,165,233,0)",
            0.25, "rgba(56,189,248,0.45)",
            0.55, "rgba(251,191,36,0.72)",
            0.8, "rgba(249,115,22,0.85)",
            1, "rgba(239,68,68,0.92)"
          ]
        }
      });
    }
  }

  function clearMarkers(list) {
    while (list.length) {
      try { list.pop().remove(); } catch (e) {}
    }
  }

  function drawCanvasFallback(payload) {
    var fb = document.getElementById("fallback");
    var mapEl = document.getElementById("map");
    if (mapEl) mapEl.style.display = "none";
    if (fb) fb.style.display = "flex";
    var canvas = document.getElementById("fbCanvas");
    if (!canvas) return;
    var dpr = window.devicePixelRatio || 1;
    var w = fb.clientWidth || 320;
    var h = fb.clientHeight || 260;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    var ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.scale(dpr, dpr);

    ctx.fillStyle = payload.isDark ? "#0B111E" : "#EEF4F2";
    ctx.fillRect(0, 0, w, h);

    var cx = w / 2;
    var cy = h / 2;
    var maxR = Math.min(w, h) * 0.44;
    var range = Math.max(payload.maxRangeM || 900, 600);
    var hdg = payload.heading || 0;

    function project(lat, lon, distM) {
      var toRad = Math.PI / 180;
      var dLat = (lat - payload.lat) * toRad;
      var dLon = (lon - payload.lon) * toRad;
      var y = Math.sin(dLon) * Math.cos(lat * toRad);
      var x = Math.cos(payload.lat * toRad) * Math.sin(lat * toRad) - Math.sin(payload.lat * toRad) * Math.cos(lat * toRad) * Math.cos(dLon);
      var brg = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
      var rel = ((brg - hdg) % 360 + 360) % 360;
      var rad = rel * toRad;
      var r = Math.min(Math.max(distM / range, 0.1), 0.96) * maxR;
      return { x: cx + Math.sin(rad) * r, y: cy - Math.cos(rad) * r };
    }

    [300, 600, range].forEach(function(rm, idx) {
      var r = (rm / range) * maxR;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.strokeStyle = idx === 0
        ? (payload.isDark ? "rgba(16,185,129,0.45)" : "rgba(5,150,105,0.4)")
        : (payload.isDark ? "rgba(148,163,184,0.22)" : "rgba(15,23,42,0.14)");
      ctx.lineWidth = idx === 0 ? 1.5 : 1;
      ctx.setLineDash([4, 4]);
      ctx.stroke();
      ctx.setLineDash([]);
    });

    (payload.heatVehicles || []).forEach(function(v) {
      var p = project(v.lat, v.lon, v.distanceM);
      var grad = ctx.createRadialGradient(p.x, p.y, 2, p.x, p.y, 32);
      grad.addColorStop(0, "rgba(249,115,22,0.45)");
      grad.addColorStop(0.5, "rgba(251,191,36,0.25)");
      grad.addColorStop(1, "rgba(14,165,233,0)");
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 32, 0, Math.PI * 2);
      ctx.fill();
    });

    ctx.beginPath();
    ctx.arc(cx, cy, 10, 0, Math.PI * 2);
    ctx.fillStyle = "#059669";
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#FFFFFF";
    ctx.stroke();

    (payload.closeVehicles || []).forEach(function(v) {
      var p = project(v.lat, v.lon, v.distanceM);
      ctx.beginPath();
      ctx.arc(p.x, p.y, 9, 0, Math.PI * 2);
      ctx.fillStyle = v.ahead ? "#059669" : "#64748B";
      ctx.fill();
      ctx.strokeStyle = "#FFFFFF";
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.fillStyle = "#FFFFFF";
      ctx.font = "bold 9px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(v.code, p.x, p.y + 0.5);
    });

    (payload.hazards || []).forEach(function(hz) {
      var p = project(hz.lat, hz.lon, hz.distanceM);
      ctx.beginPath();
      ctx.arc(p.x, p.y, 10, 0, Math.PI * 2);
      ctx.fillStyle = hz.color;
      ctx.fill();
      ctx.strokeStyle = "#FFFFFF";
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = "#FFFFFF";
      ctx.font = "bold 11px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("!", p.x, p.y + 0.5);
    });
  }

  function applyPayload(payload) {
    latestPayload = payload;
    isDark = !!payload.isDark;
    document.body.className = isDark ? "dark" : "light";

    if (usingCanvasFallback) {
      drawCanvasFallback(payload);
      return;
    }

    if (!map || !mapReady) {
      return;
    }

    ensureDataLayers();

    if (usingFallbackStyle && map.getLayer("dk-bg")) {
      map.setPaintProperty("dk-bg", "background-color", isDark ? "#0B111E" : "#EEF4F2");
    } else if (PUBLIC_MAPLIBRE) {
      var targetStyle = isDark ? DARK_STYLE_URL : LIGHT_STYLE_URL;
      if (targetStyle !== appliedStyleUrl) {
        appliedStyleUrl = targetStyle;
        try { map.setStyle(targetStyle); } catch (e) {}
      }
    }

    var ringsSrc = map.getSource("dk-rings-src");
    if (ringsSrc) {
      ringsSrc.setData(makeRingsGeoJson(payload.lat, payload.lon, payload.maxRangeM));
    }

    var heatSrc = map.getSource("dk-heat-src");
    if (heatSrc) {
      heatSrc.setData(makeHeatGeoJson(payload.heatVehicles));
    }

    // Center smoothly if driver moved
    var distMoved = Math.abs(payload.lat - centerLat) + Math.abs(payload.lon - centerLon);
    if (distMoved > 0.00008) {
      centerLat = payload.lat;
      centerLon = payload.lon;
      map.easeTo({ center: [payload.lon, payload.lat], duration: 450 });
    }

    // Driver marker
    var rot = payload.heading === null ? 0 : payload.heading;
    if (!driverMarker) {
      var el = document.createElement("div");
      el.className = "dk-driver";
      el.innerHTML = '<div class="dk-driver-halo"></div><div class="dk-driver-core" id="dk-driver-arrow"><svg width="13" height="13" viewBox="0 0 24 24" fill="none"><path d="M12 3L20 20L12 16L4 20L12 3Z" fill="#FFFFFF"/></svg></div>';
      driverMarker = new maplibregl.Marker({ element: el, anchor: "center" })
        .setLngLat([payload.lon, payload.lat])
        .addTo(map);
    } else {
      driverMarker.setLngLat([payload.lon, payload.lat]);
    }
    var arrow = document.getElementById("dk-driver-arrow");
    if (arrow) {
      arrow.style.transform = "rotate(" + rot + "deg)";
    }

    // Close moving vehicles (<=300m)
    clearMarkers(vehicleMarkers);
    var closeList = payload.closeVehicles || [];
    for (var i = 0; i < closeList.length; i++) {
      var v = closeList[i];
      var vel = document.createElement("div");
      vel.className = "dk-veh";
      var bg = v.ahead ? "#059669" : "#64748B";
      vel.innerHTML =
        '<div class="dk-veh-dot" style="background:' + bg + ';">' + v.code + '</div>' +
        '<div class="dk-veh-dist">' + Math.round(v.distanceM) + 'm</div>';
      vehicleMarkers.push(
        new maplibregl.Marker({ element: vel, anchor: "center" })
          .setLngLat([v.lon, v.lat])
          .addTo(map)
      );
    }

    // Active hazards
    clearMarkers(hazardMarkers);
    var hzList = payload.hazards || [];
    for (var j = 0; j < hzList.length; j++) {
      (function(hz) {
        var hel = document.createElement("div");
        hel.className = "dk-hz";
        hel.innerHTML =
          '<div class="dk-hz-wrap">' +
          '<div class="dk-hz-pulse" style="background:' + hz.color + '55;"></div>' +
          '<div class="dk-hz-core' + (hz.selected ? " sel" : "") + '" style="background:' + hz.color + ';">!</div>' +
          '</div>' +
          '<div class="dk-hz-dist">' + Math.round(hz.distanceM) + 'm</div>';
        hel.addEventListener("click", function() {
          if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
            window.ReactNativeWebView.postMessage(JSON.stringify({ type: "selectHazard", hazardId: hz.hazardId }));
          }
        });
        hazardMarkers.push(
          new maplibregl.Marker({ element: hel, anchor: "center" })
            .setLngLat([hz.lon, hz.lat])
            .addTo(map)
        );
      })(hzList[j]);
    }
  }

  window.__dkUpdate = applyPayload;

  if (typeof maplibregl === "undefined") {
    usingCanvasFallback = true;
    drawCanvasFallback({
      isDark: isDark,
      lat: centerLat,
      lon: centerLon,
      heading: 0,
      maxRangeM: 900,
      closeVehicles: [],
      heatVehicles: [],
      hazards: []
    });
    return;
  }

  try {
    var startStyle = STYLE_URL ? STYLE_URL : makeInlineStyle(isDark);
    usingFallbackStyle = !STYLE_URL;

    map = new maplibregl.Map({
      container: "map",
      style: startStyle,
      center: [centerLon, centerLat],
      zoom: 14.3,
      attributionControl: false,
      pitchWithRotate: false,
      dragRotate: false
    });

    map.on("load", function() {
      mapReady = true;
      ensureDataLayers();
      if (latestPayload) applyPayload(latestPayload);
    });

    map.on("styledata", function() {
      if (mapReady) ensureDataLayers();
    });

    map.on("error", function() {
      if (!usingFallbackStyle && !mapReady) {
        usingFallbackStyle = true;
        try {
          map.setStyle(makeInlineStyle(isDark));
          map.once("style.load", function() {
            mapReady = true;
            ensureDataLayers();
            if (latestPayload) applyPayload(latestPayload);
          });
        } catch (err) {
          usingCanvasFallback = true;
          if (latestPayload) drawCanvasFallback(latestPayload);
        }
      }
    });
  } catch (e) {
    usingCanvasFallback = true;
    if (latestPayload) drawCanvasFallback(latestPayload);
  }
})();
</script>
</body>
</html>`;
}

export function RoadAheadModal({
  visible,
  onClose,
  serviceState,
}: RoadAheadModalProps): React.JSX.Element {
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const { theme, uiLang, t } = usePreferences();
  const isDark = theme.mode === "dark";

  const webViewRef = useRef<WebView<{}> | null>(null);
  const initialThemeRef = useRef(isDark);
  const initialCenterRef = useRef({
    lat: serviceState.telemetry.lat,
    lon: serviceState.telemetry.lon,
  });

  const mapHeight = Math.round(
    Math.max(220, Math.min(height * 0.42, 320))
  );
  const webRadarSize = Math.round(
    Math.max(210, Math.min(width - 48, mapHeight, 300))
  );

  const styles = useMemo(
    () => createStyles(theme, mapHeight, webRadarSize),
    [theme, mapHeight, webRadarSize]
  );

  const sortedHazards = useMemo(
    () => [...serviceState.hazards].sort((a, b) => a.distanceM - b.distanceM),
    [serviceState.hazards]
  );

  const closeVehicles = useMemo(
    () =>
      serviceState.traffic
        .filter((v) => v.distanceM <= CLOSE_VEHICLE_RADIUS_M)
        .sort((a, b) => a.distanceM - b.distanceM),
    [serviceState.traffic]
  );

  const heatVehicles = useMemo(
    () =>
      serviceState.traffic.filter(
        (v) =>
          v.distanceM > CLOSE_VEHICLE_RADIUS_M &&
          v.distanceM <= MAX_TRAFFIC_RADIUS_M
      ),
    [serviceState.traffic]
  );

  const [selectedHazardId, setSelectedHazardId] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) {
      setSelectedHazardId(null);
      return;
    }
    if (sortedHazards.length === 0) {
      setSelectedHazardId(null);
      return;
    }
    setSelectedHazardId((prev) => {
      if (prev && sortedHazards.some((h) => h.hazardId === prev)) {
        return prev;
      }
      return sortedHazards[0].hazardId;
    });
  }, [visible, sortedHazards]);

  const maxRangeM = Math.max(
    serviceState.config.trafficRadiusM ?? MAX_TRAFFIC_RADIUS_M,
    serviceState.config.alertRadiusM || 900,
    600
  );
  const driverHeading = serviceState.telemetry.heading;
  const headingKnown = driverHeading !== null;
  const headingOffset = driverHeading ?? 0;

  const selectedHazard = useMemo(
    () =>
      sortedHazards.find((h) => h.hazardId === selectedHazardId) ??
      sortedHazards[0] ??
      null,
    [sortedHazards, selectedHazardId]
  );

  const mapHtml = useMemo(
    () =>
      buildMapHtml(
        getMobileMapStyleUrl(initialThemeRef.current),
        initialThemeRef.current,
        initialCenterRef.current.lat,
        initialCenterRef.current.lon
      ),
    []
  );

  const mapPayload = useMemo<MapPayload>(
    () => ({
      isDark,
      lat: serviceState.telemetry.lat,
      lon: serviceState.telemetry.lon,
      heading: serviceState.telemetry.heading,
      maxRangeM,
      closeVehicles: closeVehicles.map((v) => ({
        lat: v.lat,
        lon: v.lon,
        heading: v.heading,
        distanceM: v.distanceM,
        ahead: v.ahead,
        cls: v.cls,
        code: getVehicleClassCode(v.cls),
        speed: v.speed,
      })),
      heatVehicles: heatVehicles.map((v) => ({
        lat: v.lat,
        lon: v.lon,
        distanceM: v.distanceM,
        ahead: v.ahead,
      })),
      hazards: sortedHazards.map((hz) => ({
        hazardId: hz.hazardId,
        kind: hz.kind,
        lat: hz.lat,
        lon: hz.lon,
        distanceM: hz.distanceM,
        color: getHazardVisual(hz).color,
        label: getHazardLabel(hz, t, uiLang),
        selected: selectedHazard?.hazardId === hz.hazardId,
      })),
      youLabel: t.radar.you,
    }),
    [
      isDark,
      serviceState.telemetry.lat,
      serviceState.telemetry.lon,
      serviceState.telemetry.heading,
      maxRangeM,
      closeVehicles,
      heatVehicles,
      sortedHazards,
      selectedHazard,
      t,
      uiLang,
    ]
  );

  const pushPayloadToWebView = useCallback(
    (payload: MapPayload) => {
      if (Platform.OS === "web" || !webViewRef.current) {
        return;
      }
      const js = `window.__dkUpdate && window.__dkUpdate(${escapeForInject(payload)}); true;`;
      webViewRef.current.injectJavaScript(js);
    },
    []
  );

  useEffect(() => {
    if (!visible || Platform.OS === "web") {
      return;
    }
    pushPayloadToWebView(mapPayload);
  }, [visible, mapPayload, pushPayloadToWebView]);

  const handleWebViewMessage = useCallback((event: WebViewMessageEvent) => {
    try {
      const msg = JSON.parse(event.nativeEvent.data) as {
        type?: unknown;
        hazardId?: unknown;
      };
      if (msg.type === "selectHazard" && typeof msg.hazardId === "string") {
        triggerSelectionHaptic();
        setSelectedHazardId(msg.hazardId);
      }
    } catch {
      // Ignore malformed WebView messages
    }
  }, []);

  const handleSelectHazard = (hazardId: string) => {
    triggerSelectionHaptic();
    setSelectedHazardId(hazardId);
  };

  // Polar positions for the web fallback preview panel
  const webPlot = useMemo(() => {
    const center = webRadarSize / 2;
    const project = (lat: number, lon: number, distM: number) => {
      const trueBearing = computeBearingDeg(
        serviceState.telemetry.lat,
        serviceState.telemetry.lon,
        lat,
        lon
      );
      const rel = ((trueBearing - headingOffset) % 360 + 360) % 360;
      const rad = (rel * Math.PI) / 180;
      const normDist = Math.min(Math.max(distM / maxRangeM, 0.12), 0.92);
      const r = normDist * center;
      return {
        x: center + Math.sin(rad) * r,
        y: center - Math.cos(rad) * r,
      };
    };

    return {
      heat: heatVehicles.map((v, idx) => ({
        key: `heat-${idx}`,
        ...project(v.lat, v.lon, v.distanceM),
      })),
      vehicles: closeVehicles.map((v, idx) => ({
        key: `veh-${idx}`,
        vehicle: v,
        ...project(v.lat, v.lon, v.distanceM),
      })),
      hazards: sortedHazards.map((hz) => ({
        hazard: hz,
        visual: getHazardVisual(hz),
        ...project(hz.lat, hz.lon, hz.distanceM),
      })),
    };
  }, [
    webRadarSize,
    serviceState.telemetry.lat,
    serviceState.telemetry.lon,
    headingOffset,
    maxRangeM,
    heatVehicles,
    closeVehicles,
    sortedHazards,
  ]);

  const hasListContent = sortedHazards.length > 0 || closeVehicles.length > 0;

  return (
    <Modal
      visible={visible}
      animationType="slide"
      transparent
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View style={styles.modalRoot}>
        <Pressable
          style={styles.backdrop}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel={t.radar.close}
        />

        <View
          style={[
            styles.sheet,
            { paddingBottom: Math.max(insets.bottom + 14, 22) },
          ]}
        >
          {/* Grab Handle */}
          <View style={styles.handleRow}>
            <View style={styles.handleBar} />
          </View>

          {/* Header */}
          <View style={styles.header}>
            <View style={styles.headerLeft}>
              <Text style={styles.title} numberOfLines={1}>
                {t.radar.title}
              </Text>
              <View style={styles.countPill}>
                <Ionicons name="car-outline" size={13} color={theme.accent} />
                <Text style={styles.countPillText}>
                  {serviceState.vehiclesAhead} {t.radar.vehiclesAheadPill}
                </Text>
              </View>
            </View>

            <Pressable
              onPress={onClose}
              style={({ pressed }) => [
                styles.closeButton,
                pressed && styles.pressed,
              ]}
              accessibilityRole="button"
              accessibilityLabel={t.radar.close}
              hitSlop={8}
            >
              <Ionicons name="close" size={20} color={theme.textPrimary} />
            </Pressable>
          </View>

          {/* Protocol v1.2 Honest Privacy Strip */}
          <View style={styles.privacyStrip}>
            <Ionicons
              name="shield-checkmark-outline"
              size={16}
              color={theme.accent}
              style={styles.privacyIcon}
            />
            <Text style={styles.privacyText}>{t.radar.privacyNote}</Text>
          </View>

          {/* Hybrid Real Map + Density Heatmap Container */}
          <View style={styles.mapFrame}>
            {Platform.OS !== "web" ? (
              <WebView<{}>
                ref={webViewRef}
                originWhitelist={["*"]}
                source={{ html: mapHtml }}
                style={styles.webView}
                javaScriptEnabled
                domStorageEnabled
                scrollEnabled={false}
                overScrollMode="never"
                showsHorizontalScrollIndicator={false}
                showsVerticalScrollIndicator={false}
                onLoadEnd={() => pushPayloadToWebView(mapPayload)}
                onMessage={handleWebViewMessage}
              />
            ) : (
              <View style={styles.webFallbackWrap}>
                <View style={styles.radarCircle}>
                  <View
                    style={[
                      styles.radarRing,
                      {
                        width: webRadarSize * 0.66,
                        height: webRadarSize * 0.66,
                        borderRadius: webRadarSize * 0.33,
                        borderColor: isDark
                          ? "rgba(148, 163, 184, 0.18)"
                          : "rgba(15, 23, 42, 0.12)",
                      },
                    ]}
                  />
                  <View
                    style={[
                      styles.radarRing,
                      {
                        width: webRadarSize * 0.34,
                        height: webRadarSize * 0.34,
                        borderRadius: webRadarSize * 0.17,
                        borderColor: isDark
                          ? "rgba(16, 185, 129, 0.42)"
                          : "rgba(5, 150, 105, 0.36)",
                      },
                    ]}
                  />
                  <View style={styles.axisVertical} />
                  <View style={styles.axisHorizontal} />

                  {/* Heatmap Density Glows (300-900m) */}
                  {webPlot.heat.map((h) => (
                    <View
                      key={h.key}
                      pointerEvents="none"
                      style={[
                        styles.webHeatBlob,
                        { left: h.x - 24, top: h.y - 24 },
                      ]}
                    />
                  ))}

                  {/* Driver Arrow */}
                  <View style={styles.driverAnchor}>
                    <View style={styles.driverCore}>
                      <Ionicons name="arrow-up" size={13} color="#FFFFFF" />
                    </View>
                  </View>

                  {/* Close Moving Vehicles (<=300m) */}
                  {webPlot.vehicles.map(({ key, vehicle, x, y }) => (
                    <View
                      key={key}
                      style={[
                        styles.webVehicleSlot,
                        { left: x - 18, top: y - 10 },
                      ]}
                    >
                      <View
                        style={[
                          styles.webVehicleDot,
                          {
                            backgroundColor: vehicle.ahead
                              ? "#059669"
                              : "#64748B",
                          },
                        ]}
                      >
                        <Text style={styles.webVehicleCode}>
                          {getVehicleClassCode(vehicle.cls)}
                        </Text>
                      </View>
                      <Text style={styles.webMiniDist}>
                        {Math.round(vehicle.distanceM)}m
                      </Text>
                    </View>
                  ))}

                  {/* Active Hazard Pins */}
                  {webPlot.hazards.map(({ hazard, visual, x, y }) => {
                    const isSelected =
                      selectedHazard?.hazardId === hazard.hazardId;
                    return (
                      <Pressable
                        key={hazard.hazardId}
                        onPress={() => handleSelectHazard(hazard.hazardId)}
                        style={[
                          styles.hazardPinSlot,
                          {
                            left: x - 26,
                            top: y - 14,
                            zIndex: isSelected ? 20 : 10,
                          },
                        ]}
                      >
                        <View
                          style={[
                            styles.pinCore,
                            {
                              backgroundColor: visual.color,
                              borderColor: "#FFFFFF",
                              borderWidth: isSelected ? 2.5 : 1.5,
                            },
                          ]}
                        >
                          <Ionicons
                            name={visual.icon}
                            size={12}
                            color="#FFFFFF"
                          />
                        </View>
                        <View style={styles.pinDistPill}>
                          <Text style={styles.pinDistText}>
                            {Math.round(hazard.distanceM)}
                            {t.driving.metersUnit}
                          </Text>
                        </View>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            )}

            {/* Mandatory Map Attribution Badge */}
            <View pointerEvents="none" style={styles.attributionBadge}>
              <Text style={styles.attributionText} numberOfLines={1}>
                {MAP_PROVIDER === "maplibre"
                  ? "© OpenStreetMap contributors · © CARTO"
                  : t.radar.attribution}
              </Text>
            </View>
          </View>

          {/* Compact Hybrid Legend Strip */}
          <View style={styles.legendStrip}>
            <View style={styles.legendItem}>
              <View style={[styles.legendDot, { backgroundColor: "#059669" }]} />
              <Text style={styles.legendText} numberOfLines={1}>
                {t.radar.closeVehicles}
              </Text>
            </View>

            <View style={styles.legendItem}>
              <LinearGradient
                colors={["#38BDF8", "#FBBF24", "#EF4444"]}
                start={{ x: 0, y: 0.5 }}
                end={{ x: 1, y: 0.5 }}
                style={styles.legendHeatBar}
              />
              <Text style={styles.legendText} numberOfLines={1}>
                {t.radar.heatmapLegend}
              </Text>
            </View>

            <View style={styles.legendItem}>
              <View style={[styles.legendDot, { backgroundColor: "#EF4444" }]} />
              <Text style={styles.legendText} numberOfLines={1}>
                {uiLang === "hi" ? "खतरे" : "Hazards"}
              </Text>
            </View>
          </View>

          {/* Selected Hazard & Compact Nearest Vehicles / Hazards List */}
          {hasListContent ? (
            <View style={styles.listSection}>
              {selectedHazard && (
                <View style={styles.detailCard}>
                  <View style={styles.detailTopRow}>
                    <View style={styles.detailLabelRow}>
                      <View
                        style={[
                          styles.detailDot,
                          {
                            backgroundColor:
                              getHazardVisual(selectedHazard).color,
                          },
                        ]}
                      />
                      <Text style={styles.detailTitle} numberOfLines={1}>
                        {getHazardLabel(selectedHazard, t, uiLang)}
                      </Text>
                    </View>
                    <Text style={styles.detailDistance}>
                      {Math.round(selectedHazard.distanceM)}
                      {t.driving.metersUnit}
                    </Text>
                  </View>

                  <View style={styles.detailMetaRow}>
                    <Text style={styles.detailMetaText}>
                      {selectedHazard.reports} {t.radar.reports} ·{" "}
                      {Math.round(selectedHazard.confidence * 100)}%{" "}
                      {t.radar.confidence}
                    </Text>
                    {!headingKnown && (
                      <View style={styles.bearingChip}>
                        <Ionicons
                          name="compass-outline"
                          size={12}
                          color={theme.textSecondary}
                        />
                        <Text style={styles.bearingChipText}>
                          {t.radar.unknownBearing}
                        </Text>
                      </View>
                    )}
                  </View>
                </View>
              )}

              <ScrollView
                style={styles.hazardList}
                contentContainerStyle={styles.hazardListContent}
                showsVerticalScrollIndicator={false}
                bounces={false}
              >
                {sortedHazards.map((hz) => {
                  const visual = getHazardVisual(hz);
                  const isSelected = selectedHazard?.hazardId === hz.hazardId;
                  return (
                    <Pressable
                      key={hz.hazardId}
                      onPress={() => handleSelectHazard(hz.hazardId)}
                      style={({ pressed }) => [
                        styles.hazardRow,
                        isSelected && styles.hazardRowSelected,
                        pressed && styles.pressed,
                      ]}
                      accessibilityRole="button"
                    >
                      <View
                        style={[
                          styles.hazardRowDot,
                          { backgroundColor: visual.color },
                        ]}
                      />
                      <View style={styles.hazardRowTextCol}>
                        <Text style={styles.hazardRowTitle} numberOfLines={1}>
                          {getHazardLabel(hz, t, uiLang)}
                        </Text>
                        <Text style={styles.hazardRowMeta} numberOfLines={1}>
                          {hz.reports} {t.radar.reports} ·{" "}
                          {Math.round(hz.confidence * 100)}%{" "}
                          {t.radar.confidence}
                        </Text>
                      </View>
                      <Text style={styles.hazardRowDist}>
                        {Math.round(hz.distanceM)}
                        {t.driving.metersUnit}
                      </Text>
                    </Pressable>
                  );
                })}

                {closeVehicles.slice(0, 6).map((v: TrafficVehicle, idx) => (
                  <View key={`close-${idx}`} style={styles.vehicleRow}>
                    <View
                      style={[
                        styles.vehicleRowBadge,
                        {
                          backgroundColor: v.ahead
                            ? theme.accentBg
                            : theme.surfaceMuted,
                        },
                      ]}
                    >
                      <Ionicons
                        name={getVehicleClassIcon(v.cls)}
                        size={14}
                        color={v.ahead ? theme.accent : theme.textSecondary}
                      />
                    </View>
                    <View style={styles.hazardRowTextCol}>
                      <Text style={styles.hazardRowTitle} numberOfLines={1}>
                        {getVehicleClassLabel(v.cls, t)}
                        {v.ahead ? ` · ${t.radar.aheadLabel}` : ""}
                      </Text>
                      <Text style={styles.hazardRowMeta} numberOfLines={1}>
                        {Math.round(v.speed * 3.6)} {t.driving.kmh}
                      </Text>
                    </View>
                    <Text style={styles.hazardRowDist}>
                      {Math.round(v.distanceM)}
                      {t.driving.metersUnit}
                    </Text>
                  </View>
                ))}
              </ScrollView>
            </View>
          ) : (
            <View style={styles.clearFooterNote}>
              <Ionicons
                name="checkmark-circle-outline"
                size={18}
                color={theme.accent}
              />
              <Text style={styles.clearFooterText}>{t.radar.noHazards}</Text>
            </View>
          )}
        </View>
      </View>
    </Modal>
  );
}

function createStyles(
  theme: AppTheme,
  mapHeight: number,
  webRadarSize: number
) {
  const isDark = theme.mode === "dark";
  const center = webRadarSize / 2;

  return StyleSheet.create({
    modalRoot: {
      flex: 1,
      justifyContent: "flex-end",
    },
    backdrop: {
      position: "absolute",
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      backgroundColor: theme.overlayBackdrop,
    },
    sheet: {
      backgroundColor: theme.surface,
      borderTopLeftRadius: 28,
      borderTopRightRadius: 28,
      maxHeight: "92%",
      borderTopWidth: isDark ? 1 : 0,
      borderColor: theme.border,
      paddingHorizontal: 20,
      gap: 10,
      ...Platform.select({
        ios: {
          shadowColor: "#000000",
          shadowOffset: { width: 0, height: -8 },
          shadowOpacity: isDark ? 0.5 : 0.16,
          shadowRadius: 24,
        },
        android: {
          elevation: 20,
        },
        default: {},
      }),
    },
    handleRow: {
      alignItems: "center",
      paddingTop: 10,
    },
    handleBar: {
      width: 38,
      height: 4,
      borderRadius: 2,
      backgroundColor: theme.borderStrong,
    },
    header: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 10,
    },
    headerLeft: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      flex: 1,
      minWidth: 0,
      flexWrap: "wrap",
    },
    title: {
      fontSize: 20,
      fontWeight: "800",
      letterSpacing: -0.4,
      color: theme.textPrimary,
    },
    countPill: {
      flexDirection: "row",
      alignItems: "center",
      gap: 5,
      paddingHorizontal: 10,
      paddingVertical: 5,
      borderRadius: 999,
      backgroundColor: theme.accentBg,
      borderWidth: 1,
      borderColor: isDark
        ? "rgba(16, 185, 129, 0.35)"
        : "rgba(5, 150, 105, 0.25)",
    },
    countPillText: {
      fontSize: 12,
      fontWeight: "700",
      color: theme.accent,
      fontVariant: ["tabular-nums"],
    },
    closeButton: {
      width: 34,
      height: 34,
      borderRadius: 17,
      backgroundColor: theme.surfaceMuted,
      alignItems: "center",
      justifyContent: "center",
    },
    privacyStrip: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      backgroundColor: theme.surfaceMuted,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: theme.border,
      paddingHorizontal: 11,
      paddingVertical: 7,
    },
    privacyIcon: {
      flexShrink: 0,
    },
    privacyText: {
      flex: 1,
      fontSize: 11.5,
      lineHeight: 15,
      fontWeight: "500",
      color: theme.textSecondary,
    },
    mapFrame: {
      height: mapHeight,
      borderRadius: 18,
      overflow: "hidden",
      borderWidth: 1,
      borderColor: theme.borderStrong,
      backgroundColor: isDark ? "#0B111E" : "#EEF4F2",
      position: "relative",
    },
    webView: {
      flex: 1,
      backgroundColor: "transparent",
    },
    attributionBadge: {
      position: "absolute",
      left: 8,
      bottom: 8,
      paddingHorizontal: 7,
      paddingVertical: 3,
      borderRadius: 6,
      backgroundColor: isDark
        ? "rgba(11, 18, 32, 0.78)"
        : "rgba(255, 255, 255, 0.86)",
      borderWidth: 1,
      borderColor: isDark
        ? "rgba(148, 163, 184, 0.25)"
        : "rgba(15, 23, 42, 0.12)",
      maxWidth: "90%",
    },
    attributionText: {
      fontSize: 9,
      fontWeight: "600",
      color: isDark ? "#CBD5E1" : "#334155",
    },
    legendStrip: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      flexWrap: "wrap",
      gap: 8,
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderRadius: 10,
      backgroundColor: theme.surfaceMuted,
      borderWidth: 1,
      borderColor: theme.border,
    },
    legendItem: {
      flexDirection: "row",
      alignItems: "center",
      gap: 5,
    },
    legendDot: {
      width: 9,
      height: 9,
      borderRadius: 4.5,
      borderWidth: 1.5,
      borderColor: "#FFFFFF",
    },
    legendHeatBar: {
      width: 22,
      height: 7,
      borderRadius: 4,
    },
    legendText: {
      fontSize: 10.5,
      fontWeight: "700",
      color: theme.textSecondary,
    },
    webFallbackWrap: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
    },
    radarCircle: {
      width: webRadarSize,
      height: webRadarSize,
      borderRadius: webRadarSize / 2,
      backgroundColor: isDark ? "#0B111E" : "#EEF4F2",
      borderWidth: 1.5,
      borderColor: isDark
        ? "rgba(16, 185, 129, 0.30)"
        : "rgba(5, 150, 105, 0.24)",
      alignItems: "center",
      justifyContent: "center",
      overflow: "hidden",
      position: "relative",
    },
    radarRing: {
      position: "absolute",
      borderWidth: 1,
    },
    axisVertical: {
      position: "absolute",
      top: 0,
      bottom: 0,
      width: 1,
      backgroundColor: isDark
        ? "rgba(148, 163, 184, 0.14)"
        : "rgba(15, 23, 42, 0.08)",
    },
    axisHorizontal: {
      position: "absolute",
      left: 0,
      right: 0,
      height: 1,
      backgroundColor: isDark
        ? "rgba(148, 163, 184, 0.14)"
        : "rgba(15, 23, 42, 0.08)",
    },
    webHeatBlob: {
      position: "absolute",
      width: 48,
      height: 48,
      borderRadius: 24,
      backgroundColor: "rgba(249, 115, 22, 0.26)",
    },
    driverAnchor: {
      position: "absolute",
      left: center - 14,
      top: center - 14,
      width: 28,
      height: 28,
      alignItems: "center",
      justifyContent: "center",
      zIndex: 5,
    },
    driverCore: {
      width: 26,
      height: 26,
      borderRadius: 13,
      backgroundColor: theme.accent,
      borderWidth: 2,
      borderColor: "#FFFFFF",
      alignItems: "center",
      justifyContent: "center",
    },
    webVehicleSlot: {
      position: "absolute",
      width: 36,
      alignItems: "center",
      zIndex: 8,
    },
    webVehicleDot: {
      width: 18,
      height: 18,
      borderRadius: 9,
      borderWidth: 1.5,
      borderColor: "#FFFFFF",
      alignItems: "center",
      justifyContent: "center",
    },
    webVehicleCode: {
      fontSize: 9,
      fontWeight: "800",
      color: "#FFFFFF",
    },
    webMiniDist: {
      fontSize: 8.5,
      fontWeight: "700",
      color: theme.textPrimary,
      fontVariant: ["tabular-nums"],
    },
    hazardPinSlot: {
      position: "absolute",
      width: 52,
      alignItems: "center",
    },
    pinCore: {
      width: 22,
      height: 22,
      borderRadius: 11,
      alignItems: "center",
      justifyContent: "center",
    },
    pinDistPill: {
      marginTop: 1,
      paddingHorizontal: 4,
      paddingVertical: 1,
      borderRadius: 999,
      backgroundColor: isDark
        ? "rgba(11, 18, 32, 0.9)"
        : "rgba(255, 255, 255, 0.94)",
      borderWidth: 1,
      borderColor: theme.borderStrong,
    },
    pinDistText: {
      fontSize: 9,
      fontWeight: "800",
      color: theme.textPrimary,
      fontVariant: ["tabular-nums"],
    },
    listSection: {
      gap: 7,
    },
    detailCard: {
      backgroundColor: isDark ? theme.surfaceMuted : "#F7F9FB",
      borderRadius: 13,
      borderWidth: 1,
      borderColor: theme.borderStrong,
      paddingHorizontal: 12,
      paddingVertical: 8,
      gap: 3,
    },
    detailTopRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 10,
    },
    detailLabelRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      flex: 1,
      minWidth: 0,
    },
    detailDot: {
      width: 10,
      height: 10,
      borderRadius: 5,
    },
    detailTitle: {
      fontSize: 14,
      fontWeight: "800",
      color: theme.textPrimary,
      flexShrink: 1,
    },
    detailDistance: {
      fontSize: 15,
      fontWeight: "800",
      color: theme.textPrimary,
      fontVariant: ["tabular-nums"],
    },
    detailMetaRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      flexWrap: "wrap",
      gap: 8,
    },
    detailMetaText: {
      fontSize: 11.5,
      fontWeight: "600",
      color: theme.textSecondary,
      fontVariant: ["tabular-nums"],
    },
    bearingChip: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      paddingHorizontal: 8,
      paddingVertical: 2,
      borderRadius: 999,
      backgroundColor: theme.surface,
      borderWidth: 1,
      borderColor: theme.border,
    },
    bearingChipText: {
      fontSize: 10.5,
      fontWeight: "600",
      color: theme.textSecondary,
    },
    hazardList: {
      maxHeight: 130,
    },
    hazardListContent: {
      gap: 6,
    },
    hazardRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      paddingHorizontal: 12,
      paddingVertical: 7,
      borderRadius: 12,
      backgroundColor: theme.surface,
      borderWidth: 1,
      borderColor: theme.border,
    },
    hazardRowSelected: {
      borderColor: theme.accent,
      backgroundColor: theme.accentBg,
    },
    hazardRowDot: {
      width: 9,
      height: 9,
      borderRadius: 4.5,
    },
    vehicleRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      paddingHorizontal: 12,
      paddingVertical: 7,
      borderRadius: 12,
      backgroundColor: theme.surface,
      borderWidth: 1,
      borderColor: theme.border,
    },
    vehicleRowBadge: {
      width: 24,
      height: 24,
      borderRadius: 8,
      alignItems: "center",
      justifyContent: "center",
    },
    hazardRowTextCol: {
      flex: 1,
      minWidth: 0,
      gap: 1,
    },
    hazardRowTitle: {
      fontSize: 12.5,
      fontWeight: "700",
      color: theme.textPrimary,
    },
    hazardRowMeta: {
      fontSize: 10.5,
      color: theme.textSecondary,
      fontVariant: ["tabular-nums"],
    },
    hazardRowDist: {
      fontSize: 13,
      fontWeight: "800",
      color: theme.textPrimary,
      fontVariant: ["tabular-nums"],
    },
    clearFooterNote: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 7,
      paddingVertical: 9,
      paddingHorizontal: 14,
      borderRadius: 14,
      backgroundColor: theme.accentBg,
      borderWidth: 1,
      borderColor: isDark
        ? "rgba(16, 185, 129, 0.3)"
        : "rgba(5, 150, 105, 0.22)",
    },
    clearFooterText: {
      fontSize: 12.5,
      fontWeight: "700",
      color: theme.successText,
    },
    pressed: {
      opacity: 0.78,
    },
  });
}
