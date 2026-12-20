"use client";

import maplibregl from "maplibre-gl";
import {
  DEFAULT_SERVER_CONFIG,
  PROTOCOL_VERSION,
  buildWsUrl,
  generateUuidV4,
  isConfigFrame,
  isConnectedFrame,
  isErrorFrame,
  isFleetFrame,
  isLangChangedFrame,
  isPongFrame,
} from "@dhundh-kavach/shared";
import {
  AMAZON_LOCATION_API_KEY,
  AMAZON_LOCATION_MAP_NAME,
  AMAZON_LOCATION_REGION,
  CORRIDOR_CENTER,
  CORRIDOR_DEFAULT_ZOOM,
  DEFAULT_CONTROL_BBOX,
  HAS_EXPLICIT_MAP_STYLE_URL,
  HAS_EXPLICIT_REST_BASE_URL,
  HAS_EXPLICIT_WSS_URL,
  MAP_PROVIDER,
  MAP_STYLE_URL,
  REST_BASE_URL,
  WSS_URL,
  getActiveMapStyleUrl,
} from "@/components/map/config";

export type CheckId =
  | "env"
  | "rest"
  | "map"
  | "ws_control"
  | "ws_driver"
  | "ws_sim"
  | "audio";

export type CheckStatus = "idle" | "running" | "pass" | "warn" | "fail";

export type LogLevel = "info" | "ok" | "warn" | "error";

export type DiagnosticErrorType =
  | "CORS"
  | "NETWORK"
  | "HTTP"
  | "WS"
  | "CONFIG"
  | "MAP_RUNTIME"
  | "WEBGL"
  | "AUDIO";

export interface DiagnosticLogEntry {
  id: string;
  timestamp: number;
  scope: string;
  level: LogLevel;
  message: string;
  latencyMs?: number;
  detail?: unknown;
}

export interface DiagnosticIssue {
  checkId: CheckId;
  severity: "warn" | "fail";
  errorType?: DiagnosticErrorType;
  url?: string;
  title: string;
  cause: string;
  fix: string;
}

export interface DiagnosticMetric {
  label: string;
  value: string;
  tone?: "default" | "ok" | "warn" | "fail";
}

export interface DiagnosticCheckResult {
  id: CheckId;
  title: string;
  subtitle: string;
  status: CheckStatus;
  summary: string;
  endpoint?: string;
  latencyMs?: number;
  checkedAt?: number;
  metrics: DiagnosticMetric[];
  issues: DiagnosticIssue[];
  raw?: unknown;
}

export type DiagnosticLogger = (
  entry: Omit<DiagnosticLogEntry, "id" | "timestamp">
) => void;

export const CHECK_ORDER: CheckId[] = [
  "env",
  "rest",
  "map",
  "ws_control",
  "ws_driver",
  "ws_sim",
  "audio",
];

const FETCH_TIMEOUT_MS = 8_000;
const NO_CORS_PROBE_TIMEOUT_MS = 3_000;
const WS_HELLO_NUDGE_MS = 1_500;
const WS_CONTROL_TIMEOUT_MS = 10_000;
const WS_FLEET_WAIT_MS = 4_000;
const WS_DRIVER_TIMEOUT_MS = 10_000;
const WS_SIM_TIMEOUT_MS = 8_000;
const MAPLIBRE_IDLE_TIMEOUT_MS = 6_000;
const MAPLIBRE_POST_LOAD_WAIT_MS = 1_500;
const SAMPLE_TILE_COORDS = { z: 11, x: 1464, y: 855 } as const;

const CHECK_META: Record<
  CheckId,
  { title: string; subtitle: string; scope: string }
> = {
  env: {
    title: "Environment & Browser Config",
    subtitle: "Endpoints, AWS region, protocol flags, and network state",
    scope: "ENV",
  },
  rest: {
    title: "REST API, Redis & CORS",
    subtitle: "Strict CORS-aware checks against /health, /config, and /fog",
    scope: "REST",
  },
  map: {
    title: "Map Proxy, Assets & MapLibre Runtime",
    subtitle: "Style, tile, all sprites (.json/@2x/.png), glyphs, CORS & live load",
    scope: "MAP",
  },
  ws_control: {
    title: "WebSocket · control",
    subtitle: "Handshake, hb→pong RTT, and subscribe→fleet stream",
    scope: "WS:CONTROL",
  },
  ws_driver: {
    title: "WebSocket · driver",
    subtitle:
      "Read-only handshake, getConfig, and in-place setLang (no ping/hazard)",
    scope: "WS:DRIVER",
  },
  ws_sim: {
    title: "WebSocket · sim",
    subtitle: "Simulator socket open latency and protocol handshake",
    scope: "WS:SIM",
  },
  audio: {
    title: "Voice Clips & Audio API",
    subtitle: "Local MP3 alert clips and browser AudioContext availability",
    scope: "AUDIO",
  },
};

export function createPendingChecks(): Record<CheckId, DiagnosticCheckResult> {
  return CHECK_ORDER.reduce(
    (acc, id) => {
      acc[id] = {
        id,
        title: CHECK_META[id].title,
        subtitle: CHECK_META[id].subtitle,
        status: "idle",
        summary: "Waiting to run diagnostic check…",
        metrics: [],
        issues: [],
      };
      return acc;
    },
    {} as Record<CheckId, DiagnosticCheckResult>
  );
}

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function elapsedMs(start: number): number {
  return Math.max(0, Math.round(nowMs() - start));
}

function isAwsExecuteApiUrl(url: string): boolean {
  return /execute-api\.[a-z0-9-]+\.amazonaws\.com/i.test(url);
}

function isLocalhostUrl(url: string): boolean {
  return (
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(url) ||
    /^wss?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(url)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function maskUrlHost(url: string): string {
  try {
    const parsed = new URL(url, typeof window !== "undefined" ? window.location.origin : undefined);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return url;
  }
}

function isCrossOriginUrl(url: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    const resolved = new URL(url, window.location.origin);
    return resolved.origin !== window.location.origin;
  } catch {
    return false;
  }
}

function deriveOverallStatus(issues: DiagnosticIssue[]): CheckStatus {
  if (issues.some((i) => i.severity === "fail")) return "fail";
  if (issues.some((i) => i.severity === "warn")) return "warn";
  return "pass";
}

function buildSpriteUrl(spriteBase: string, suffix: string): string {
  const qIndex = spriteBase.indexOf("?");
  if (qIndex === -1) return `${spriteBase}${suffix}`;
  return `${spriteBase.slice(0, qIndex)}${suffix}${spriteBase.slice(qIndex)}`;
}

// ---------------------------------------------------------------------------
// CORS-aware fetch helper (distinguishes CORS block vs network/DNS/timeout)
// ---------------------------------------------------------------------------

type CorsFetchOutcome =
  | {
      kind: "response";
      response: Response;
      status: number;
      ok: boolean;
      latencyMs: number;
      acao: string | null;
      contentType: string;
      isCrossOrigin: boolean;
    }
  | {
      kind: "cors" | "timeout" | "network";
      message: string;
      latencyMs: number;
      isCrossOrigin: boolean;
    };

async function corsAwareFetch(
  url: string,
  timeoutMs = FETCH_TIMEOUT_MS
): Promise<CorsFetchOutcome> {
  const crossOrigin = isCrossOriginUrl(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = nowMs();

  try {
    const response = await fetch(url, {
      method: "GET",
      mode: "cors",
      cache: "no-store",
      signal: controller.signal,
    });
    const latencyMs = elapsedMs(start);
    return {
      kind: "response",
      response,
      status: response.status,
      ok: response.ok,
      latencyMs,
      acao: response.headers.get("access-control-allow-origin"),
      contentType: response.headers.get("content-type") || "unknown",
      isCrossOrigin: crossOrigin,
    };
  } catch (err) {
    const latencyMs = elapsedMs(start);
    if (err instanceof DOMException && err.name === "AbortError") {
      return {
        kind: "timeout",
        message: `Timed out after ${Math.round(timeoutMs / 1000)}s`,
        latencyMs,
        isCrossOrigin: crossOrigin,
      };
    }

    const isTypeError =
      err instanceof TypeError ||
      (err instanceof Error && /failed to fetch|networkerror|load failed/i.test(err.message));

    if (
      crossOrigin &&
      isTypeError &&
      (typeof navigator === "undefined" || navigator.onLine !== false)
    ) {
      // Tie-breaker: a no-cors request succeeds with an opaque response if the
      // server is actually reachable over TCP/TLS, proving the browser blocked
      // reading the response because of missing CORS headers.
      const probeController = new AbortController();
      const probeTimer = setTimeout(
        () => probeController.abort(),
        NO_CORS_PROBE_TIMEOUT_MS
      );
      try {
        await fetch(url, {
          method: "GET",
          mode: "no-cors",
          cache: "no-store",
          signal: probeController.signal,
        });
        return {
          kind: "cors",
          message:
            "Blocked by CORS policy — server is reachable, but response is missing Access-Control-Allow-Origin (commonly caused by an unmatched API Gateway 404/403/500 or missing HTTP API CorsConfiguration).",
          latencyMs,
          isCrossOrigin: crossOrigin,
        };
      } catch {
        return {
          kind: "network",
          message:
            "Network/DNS/TLS error — server unreachable or blocked before response.",
          latencyMs,
          isCrossOrigin: crossOrigin,
        };
      } finally {
        clearTimeout(probeTimer);
      }
    }

    return {
      kind: "network",
      message: err instanceof Error ? err.message : String(err),
      latencyMs,
      isCrossOrigin: crossOrigin,
    };
  } finally {
    clearTimeout(timer);
  }
}

function describeWsCloseCode(
  code: number,
  reason: string
): {
  cause: string;
  fix: string;
} {
  if (code === 4400) {
    return {
      cause: `Backend rejected handshake parameters (close code 4400${reason ? `: ${reason}` : ""}).`,
      fix: "Verify pv=1, a valid UUID v4 sid, and role (driver/control/sim) on the WebSocket URL.",
    };
  }
  if (code === 4429) {
    return {
      cause: "Connection-level rate limit tripped (close code 4429).",
      fix: "Wait at least 30 seconds before retrying and ensure no extra tabs are reconnect-looping.",
    };
  }
  if (code === 1006) {
    return {
      cause:
        "Abnormal socket closure (1006) — usually DNS, TLS, blocked port, offline server, or wrong API Gateway URL/stage.",
      fix: "Confirm WSS_URL is running and reachable, includes /v1 for AWS API Gateway, and is not blocked by mixed-content rules.",
    };
  }
  return {
    cause: `Socket closed with code ${code}${reason ? ` (${reason})` : ""}.`,
    fix: "Inspect backend CloudWatch / local mock server logs and retry the check.",
  };
}

function safeCloseWs(ws: WebSocket | null): void {
  if (!ws) return;
  ws.onopen = null;
  ws.onmessage = null;
  ws.onerror = null;
  ws.onclose = null;
  if (
    ws.readyState === WebSocket.OPEN ||
    ws.readyState === WebSocket.CONNECTING
  ) {
    try {
      ws.close(1000);
    } catch {
      // Ignore close race errors
    }
  }
}

// ---------------------------------------------------------------------------
// 1. Environment & Browser Config Check
// ---------------------------------------------------------------------------

export async function runEnvCheck(
  onLog: DiagnosticLogger
): Promise<DiagnosticCheckResult> {
  const start = nowMs();
  const issues: DiagnosticIssue[] = [];
  const origin =
    typeof window !== "undefined" ? window.location.origin : "SSR";
  const isHttpsPage = origin.startsWith("https://");
  const isLocalPage =
    typeof window !== "undefined" &&
    (window.location.hostname === "localhost" ||
      window.location.hostname === "127.0.0.1");
  const online = typeof navigator !== "undefined" ? navigator.onLine : true;
  const trimmedApiKey = AMAZON_LOCATION_API_KEY.trim();
  const hasApiKey =
    trimmedApiKey.length > 0 && trimmedApiKey !== "your-amazon-location-api-key";
  const resolvedStyleUrl = getActiveMapStyleUrl("light");

  onLog({
    scope: CHECK_META.env.scope,
    level: "info",
    message: `Inspecting runtime configuration on ${origin}`,
  });

  if (!online) {
    issues.push({
      checkId: "env",
      severity: "fail",
      errorType: "NETWORK",
      title: "Browser reports offline",
      cause: "navigator.onLine returned false.",
      fix: "Restore network connectivity and click Run All Checks.",
    });
  }

  if (!WSS_URL || !HAS_EXPLICIT_WSS_URL) {
    issues.push({
      checkId: "env",
      severity: "fail",
      errorType: "CONFIG",
      title: "NEXT_PUBLIC_WSS_URL is not configured",
      cause: WSS_URL
        ? `WSS_URL is not explicitly configured (${WSS_URL}).`
        : "NEXT_PUBLIC_WSS_URL is empty. No WebSocket connection will be opened.",
      fix: "Set NEXT_PUBLIC_WSS_URL=wss://{wsApiId}.execute-api.ap-southeast-2.amazonaws.com/v1 in web-dashboard/.env.local or your deployment environment variables and rebuild/restart.",
    });
  }

  if (isAwsExecuteApiUrl(WSS_URL)) {
    try {
      const parsed = new URL(WSS_URL);
      const cleanPath = parsed.pathname.replace(/\/+$/, "");
      if (!cleanPath || cleanPath === "/") {
        issues.push({
          checkId: "env",
          severity: "fail",
          errorType: "CONFIG",
          url: WSS_URL,
          title: "AWS WebSocket URL is missing stage path (/v1)",
          cause: `${WSS_URL} points to execute-api without a stage suffix.`,
          fix: "Append /v1 (e.g. wss://{wsApiId}.execute-api.ap-southeast-2.amazonaws.com/v1).",
        });
      }
    } catch {
      issues.push({
        checkId: "env",
        severity: "fail",
        errorType: "CONFIG",
        url: WSS_URL,
        title: "WSS_URL is not a valid URL",
        cause: `Unable to parse "${WSS_URL}".`,
        fix: "Provide a valid ws:// or wss:// URL in NEXT_PUBLIC_WSS_URL.",
      });
    }
  } else if (isHttpsPage && WSS_URL.startsWith("ws://")) {
    issues.push({
      checkId: "env",
      severity: "fail",
      errorType: "CONFIG",
      url: WSS_URL,
      title: "Insecure ws:// endpoint on HTTPS origin",
      cause: `Modern browsers block ws:// connections from ${origin}.`,
      fix: "Use a TLS wss:// endpoint in NEXT_PUBLIC_WSS_URL.",
    });
  }

  if (!HAS_EXPLICIT_REST_BASE_URL && isAwsExecuteApiUrl(WSS_URL)) {
    issues.push({
      checkId: "env",
      severity: "fail",
      errorType: "CONFIG",
      url: REST_BASE_URL,
      title: "NEXT_PUBLIC_REST_BASE_URL is not set",
      cause: `Auto-deriving REST from AWS WSS targets ${REST_BASE_URL}, but WebSocket API Gateway and HTTP API Gateway have separate API IDs.`,
      fix: "Set NEXT_PUBLIC_REST_BASE_URL=https://{httpApiId}.execute-api.ap-southeast-2.amazonaws.com explicitly and rebuild.",
    });
  }

  if (MAP_PROVIDER === "aws" && !HAS_EXPLICIT_MAP_STYLE_URL && !hasApiKey) {
    issues.push({
      checkId: "env",
      severity: "warn",
      errorType: "CONFIG",
      title: "NEXT_PUBLIC_MAP_STYLE_URL is not configured",
      cause:
        "Neither a proxied style URL nor an Amazon Location API key is configured; Live Map will fall back to the offline corridor canvas.",
      fix: "Set NEXT_PUBLIC_MAP_STYLE_URL=https://{httpApiId}.execute-api.ap-southeast-2.amazonaws.com/map/style and rebuild.",
    });
  }

  if (AMAZON_LOCATION_REGION.toLowerCase() === "ap-south-1") {
    issues.push({
      checkId: "env",
      severity: "fail",
      errorType: "CONFIG",
      title: "Blocked AWS region configured (ap-south-1)",
      cause:
        "This AWS account enforces an SCP denying ap-south-1; backend services live in ap-southeast-2.",
      fix: "Change NEXT_PUBLIC_AMAZON_LOCATION_REGION (and backend URLs) to ap-southeast-2.",
    });
  }

  const status = deriveOverallStatus(issues);
  const latencyMs = elapsedMs(start);
  const failCount = issues.filter((i) => i.severity === "fail").length;
  const warnCount = issues.filter((i) => i.severity === "warn").length;

  onLog({
    scope: CHECK_META.env.scope,
    level: status === "fail" ? "error" : status === "warn" ? "warn" : "ok",
    message:
      status === "pass"
        ? `All environment checks passed (pv=${PROTOCOL_VERSION}, region=${AMAZON_LOCATION_REGION})`
        : `Environment audit completed with ${failCount} error(s), ${warnCount} warning(s)`,
    latencyMs,
  });

  return {
    id: "env",
    title: CHECK_META.env.title,
    subtitle: CHECK_META.env.subtitle,
    status,
    summary:
      status === "pass"
        ? `All required env vars are explicitly configured for ${AMAZON_LOCATION_REGION}.`
        : `${failCount} error(s) and ${warnCount} warning(s) found in active config.`,
    endpoint: WSS_URL,
    latencyMs,
    checkedAt: Date.now(),
    metrics: [
      {
        label: "WSS URL",
        value: HAS_EXPLICIT_WSS_URL ? "Explicit" : "Not configured",
        tone: HAS_EXPLICIT_WSS_URL ? "ok" : "fail",
      },
      {
        label: "REST Base",
        value: HAS_EXPLICIT_REST_BASE_URL ? "Explicit" : "Derived",
        tone: HAS_EXPLICIT_REST_BASE_URL
          ? "ok"
          : isAwsExecuteApiUrl(WSS_URL)
            ? "fail"
            : "warn",
      },
      {
        label: "Map Style",
        value: HAS_EXPLICIT_MAP_STYLE_URL
          ? "Proxied style URL"
          : hasApiKey
            ? "API key mode"
            : "Unset (offline)",
        tone: resolvedStyleUrl ? "ok" : "warn",
      },
      {
        label: "AWS Region",
        value: AMAZON_LOCATION_REGION,
        tone:
          AMAZON_LOCATION_REGION.toLowerCase() === "ap-south-1" ? "fail" : "ok",
      },
      {
        label: "Map Provider",
        value: MAP_PROVIDER === "maplibre" ? "MapLibre (CARTO)" : "AWS Location",
        tone: "ok",
      },
      {
        label: "Map Name",
        value: AMAZON_LOCATION_MAP_NAME,
      },
      {
        label: "Network",
        value: online ? "Online" : "Offline",
        tone: online ? "ok" : "fail",
      },
      {
        label: "Origin",
        value: origin,
      },
      {
        label: "Protocol",
        value: `pv=${PROTOCOL_VERSION}`,
      },
    ],
    issues,
    raw: {
      origin,
      online,
      protocolVersion: PROTOCOL_VERSION,
      wssUrl: WSS_URL,
      wssExplicit: HAS_EXPLICIT_WSS_URL,
      restBaseUrl: REST_BASE_URL,
      restExplicit: HAS_EXPLICIT_REST_BASE_URL,
      mapStyleUrl: MAP_STYLE_URL || null,
      mapStyleExplicit: HAS_EXPLICIT_MAP_STYLE_URL,
      resolvedStyleUrl,
      hasApiKey,
      mapName: AMAZON_LOCATION_MAP_NAME,
      region: AMAZON_LOCATION_REGION,
      defaultConfig: DEFAULT_SERVER_CONFIG,
    },
  };
}

// ---------------------------------------------------------------------------
// 2. REST API, Redis & CORS Check (/health, /config, /fog)
// ---------------------------------------------------------------------------

export async function runRestCheck(
  onLog: DiagnosticLogger
): Promise<DiagnosticCheckResult> {
  const start = nowMs();
  const issues: DiagnosticIssue[] = [];
  const isLocalMock =
    isLocalhostUrl(REST_BASE_URL) && REST_BASE_URL.includes(":8080");

  const healthUrl = `${REST_BASE_URL}/health`;
  const configUrl = `${REST_BASE_URL}/config`;
  const fogUrl = `${REST_BASE_URL}/fog`;

  onLog({
    scope: CHECK_META.rest.scope,
    level: "info",
    message: `Probing REST endpoints on ${REST_BASE_URL} (/health, /config, /fog)`,
  });

  const [healthRes, configRes, fogRes] = await Promise.all([
    corsAwareFetch(healthUrl),
    corsAwareFetch(configUrl),
    corsAwareFetch(fogUrl),
  ]);

  let redisStatus = "—";
  let redisTone: DiagnosticMetric["tone"] = "default";
  let redisMs = "—";
  let backendVersion = "—";
  let backendRegion = "—";
  let alertRadius = "—";
  let fogMode = "—";
  let voiceSet = "—";
  let fogCells = "—";
  let foggyCells = "—";
  let corsHeaderLabel = "—";
  let corsHeaderTone: DiagnosticMetric["tone"] = "default";

  const raw: Record<string, unknown> = {
    restBaseUrl: REST_BASE_URL,
  };

  // /health
  if (healthRes.kind === "response") {
    const { response, status, latencyMs, acao, isCrossOrigin } = healthRes;
    corsHeaderLabel = acao ?? (isCrossOrigin ? "Missing" : "Same-origin");
    corsHeaderTone = acao ? "ok" : isCrossOrigin ? "fail" : "default";

    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = await response.text().catch(() => null);
    }
    raw.health = { status, latencyMs, acao, body };

    if (status === 200 && isRecord(body)) {
      redisStatus = String(body.redis ?? "unknown");
      redisTone = redisStatus === "up" ? "ok" : "fail";
      if (typeof body.redisMs === "number") redisMs = `${body.redisMs} ms`;
      if (body.version) backendVersion = String(body.version);
      if (body.region) backendRegion = String(body.region);
      if (redisStatus !== "up") {
        issues.push({
          checkId: "rest",
          severity: "fail",
          errorType: "HTTP",
          url: healthUrl,
          title: `Backend Redis unhealthy (${redisStatus})`,
          cause: `GET /health returned 200 with redis="${redisStatus}".`,
          fix: "Verify Redis / ElastiCache connectivity and VPC security groups on the Lambda.",
        });
      }
      onLog({
        scope: CHECK_META.rest.scope,
        level: redisStatus === "up" ? "ok" : "error",
        message: `GET /health → ${status} (redis=${redisStatus}${typeof body.redisMs === "number" ? ` ${body.redisMs}ms` : ""}, ACAO=${acao ?? "none"})`,
        latencyMs,
        detail: body,
      });
    } else if (status === 503 && isRecord(body)) {
      redisStatus = String(body.redis ?? "down");
      redisTone = "fail";
      issues.push({
        checkId: "rest",
        severity: "fail",
        errorType: "HTTP",
        url: healthUrl,
        title: "Backend Redis is unreachable (503)",
        cause: `GET /health returned 503: ${redisStatus}.`,
        fix: "Verify Redis / ElastiCache connectivity, VPC security groups, and REDIS_HOST on the AWS Lambda.",
      });
      onLog({
        scope: CHECK_META.rest.scope,
        level: "error",
        message: `GET /health → 503 (redis=${redisStatus})`,
        latencyMs,
        detail: body,
      });
    } else if (isLocalMock) {
      issues.push({
        checkId: "rest",
        severity: "warn",
        errorType: "CONFIG",
        url: healthUrl,
        title: "Local mock server has no AWS REST routes",
        cause: `GET /health returned HTTP ${status} on ${REST_BASE_URL}.`,
        fix: "Expected when running shared/mock-ws-server.js locally. Set NEXT_PUBLIC_REST_BASE_URL to your AWS HTTP API Gateway URL to test live REST & Redis.",
      });
      onLog({
        scope: CHECK_META.rest.scope,
        level: "warn",
        message: `GET /health → HTTP ${status} (local mock WS server)`,
        latencyMs,
      });
    } else {
      issues.push({
        checkId: "rest",
        severity: "fail",
        errorType: "HTTP",
        url: healthUrl,
        title: `GET /health returned HTTP ${status}`,
        cause:
          status === 404
            ? "Route /health not found — REST base URL may point to the wrong API Gateway ID or missing stage."
            : `Unexpected status ${status} from ${healthUrl}.`,
        fix: "Check NEXT_PUBLIC_REST_BASE_URL matches the deployed HTTP API Gateway URL and verify API Gateway routes in AWS Console.",
      });
      onLog({
        scope: CHECK_META.rest.scope,
        level: "error",
        message: `GET /health → HTTP ${status}`,
        latencyMs,
        detail: body,
      });
    }
  } else {
    raw.health = { kind: healthRes.kind, error: healthRes.message };
    if (healthRes.kind === "cors") {
      corsHeaderLabel = "CORS Blocked";
      corsHeaderTone = "fail";
    }
    if (isLocalMock) {
      issues.push({
        checkId: "rest",
        severity: "warn",
        errorType: "CONFIG",
        url: healthUrl,
        title: "Local mock WS server does not expose REST /health",
        cause: `${healthRes.message} at ${healthUrl}.`,
        fix: "Expected when using a local mock WebSocket server without HTTP routes. Configure NEXT_PUBLIC_REST_BASE_URL for live AWS REST checks.",
      });
    } else {
      issues.push({
        checkId: "rest",
        severity: "fail",
        errorType: healthRes.kind === "cors" ? "CORS" : "NETWORK",
        url: healthUrl,
        title:
          healthRes.kind === "cors"
            ? "GET /health blocked by CORS policy"
            : "Cannot reach backend /health",
        cause: `${healthRes.message} (${healthUrl})`,
        fix:
          healthRes.kind === "cors"
            ? "Add HTTP API Gateway CorsConfiguration (AllowOrigins: ['*'], AllowMethods: ['GET','OPTIONS']) and verify /health route returns access-control-allow-origin: *."
            : "Check NEXT_PUBLIC_REST_BASE_URL (must be the HTTP API Gateway ID, not WebSocket ID), network connectivity, and Lambda availability.",
      });
    }
    onLog({
      scope: CHECK_META.rest.scope,
      level: isLocalMock ? "warn" : "error",
      message: `GET /health [${healthRes.kind.toUpperCase()}]: ${healthRes.message}`,
      latencyMs: healthRes.latencyMs,
    });
  }

  // /config
  if (configRes.kind === "response") {
    const { response, status, latencyMs, acao } = configRes;
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    raw.config = { status, latencyMs, acao, body };
    if (response.ok && isRecord(body) && isRecord(body.config)) {
      const cfg = body.config;
      if (typeof cfg.alertRadiusM === "number")
        alertRadius = `${cfg.alertRadiusM} m`;
      if (typeof cfg.fogMode === "boolean") fogMode = cfg.fogMode ? "ON" : "OFF";
      if (typeof cfg.voiceSet === "string") voiceSet = cfg.voiceSet;
      onLog({
        scope: CHECK_META.rest.scope,
        level: "ok",
        message: `GET /config → ${status} (alertRadius=${alertRadius}, fogMode=${fogMode}, voiceSet=${voiceSet})`,
        latencyMs,
      });
    } else if (!isLocalMock) {
      issues.push({
        checkId: "rest",
        severity: "fail",
        errorType: "HTTP",
        url: configUrl,
        title: `GET /config returned HTTP ${status}`,
        cause: "Server runtime config endpoint did not return valid JSON config.",
        fix: "Verify HTTP API Gateway forwards GET /config to httpHandler in backend/src/http.mjs.",
      });
      onLog({
        scope: CHECK_META.rest.scope,
        level: "error",
        message: `GET /config → HTTP ${status}`,
        latencyMs,
      });
    }
  } else {
    raw.config = { kind: configRes.kind, error: configRes.message };
    if (!isLocalMock) {
      issues.push({
        checkId: "rest",
        severity: "fail",
        errorType: configRes.kind === "cors" ? "CORS" : "NETWORK",
        url: configUrl,
        title:
          configRes.kind === "cors"
            ? "GET /config blocked by CORS policy"
            : "GET /config unreachable",
        cause: configRes.message,
        fix:
          configRes.kind === "cors"
            ? "Confirm /config exists on the HTTP API Gateway and returns Access-Control-Allow-Origin."
            : "Confirm /config route and network reachability on the HTTP API Gateway.",
      });
    }
    onLog({
      scope: CHECK_META.rest.scope,
      level: isLocalMock ? "warn" : "error",
      message: `GET /config [${configRes.kind.toUpperCase()}]: ${configRes.message}`,
      latencyMs: configRes.latencyMs,
    });
  }

  // /fog
  if (fogRes.kind === "response") {
    const { response, status, latencyMs, acao } = fogRes;
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    raw.fog = { status, latencyMs, acao, body };
    if (response.ok && isRecord(body)) {
      if (typeof body.cells === "number") fogCells = String(body.cells);
      if (typeof body.foggy === "number") foggyCells = String(body.foggy);
      onLog({
        scope: CHECK_META.rest.scope,
        level: "ok",
        message: `GET /fog → ${status} (cells=${fogCells}, foggy=${foggyCells})`,
        latencyMs,
      });
    } else if (!isLocalMock) {
      issues.push({
        checkId: "rest",
        severity: "fail",
        errorType: "HTTP",
        url: fogUrl,
        title: `GET /fog returned HTTP ${status}`,
        cause: "Weather/fog layer endpoint did not respond with 200 OK.",
        fix: "Check CloudWatch logs for GET /fog and Redis activeCells access.",
      });
      onLog({
        scope: CHECK_META.rest.scope,
        level: "error",
        message: `GET /fog → HTTP ${status}`,
        latencyMs,
      });
    }
  } else {
    raw.fog = { kind: fogRes.kind, error: fogRes.message };
    if (!isLocalMock) {
      issues.push({
        checkId: "rest",
        severity: "fail",
        errorType: fogRes.kind === "cors" ? "CORS" : "NETWORK",
        url: fogUrl,
        title:
          fogRes.kind === "cors"
            ? "GET /fog blocked by CORS policy"
            : "GET /fog unreachable",
        cause: fogRes.message,
        fix:
          fogRes.kind === "cors"
            ? "Confirm /fog exists on the HTTP API Gateway and returns Access-Control-Allow-Origin."
            : "Verify GET /fog route on the HTTP API Gateway.",
      });
    }
    onLog({
      scope: CHECK_META.rest.scope,
      level: isLocalMock ? "warn" : "error",
      message: `GET /fog [${fogRes.kind.toUpperCase()}]: ${fogRes.message}`,
      latencyMs: fogRes.latencyMs,
    });
  }

  const totalLatencyMs = elapsedMs(start);
  const status = deriveOverallStatus(issues);

  return {
    id: "rest",
    title: CHECK_META.rest.title,
    subtitle: CHECK_META.rest.subtitle,
    status,
    summary:
      status === "pass"
        ? `Redis ${redisStatus} (${redisMs}) · Region ${backendRegion} · CORS ${corsHeaderLabel}.`
        : issues[0]?.title ?? "REST diagnostics detected issues.",
    endpoint: REST_BASE_URL,
    latencyMs: totalLatencyMs,
    checkedAt: Date.now(),
    metrics: [
      { label: "Redis", value: redisStatus, tone: redisTone },
      { label: "Redis Ping", value: redisMs },
      { label: "CORS Header", value: corsHeaderLabel, tone: corsHeaderTone },
      { label: "Region", value: backendRegion },
      { label: "Version", value: backendVersion },
      { label: "Alert Radius", value: alertRadius },
      { label: "Fog Mode", value: fogMode },
      { label: "Fog Cells", value: `${fogCells} (${foggyCells} foggy)` },
    ],
    issues,
    raw,
  };
}

// ---------------------------------------------------------------------------
// 3. Map Proxy, Assets (Tiles / Sprites / Glyphs) & Live MapLibre Runtime Probe
// ---------------------------------------------------------------------------

function inspectWebGL(): { ok: boolean; version: string; renderer: string } {
  if (typeof document === "undefined") {
    return { ok: false, version: "SSR", renderer: "Unavailable" };
  }
  try {
    const canvas = document.createElement("canvas");
    const gl2 = canvas.getContext("webgl2");
    const gl = gl2 || canvas.getContext("webgl");
    if (!gl) {
      return { ok: false, version: "None", renderer: "Disabled" };
    }
    let renderer = "WebGL enabled";
    const dbg = gl.getExtension("WEBGL_debug_renderer_info");
    if (dbg) {
      const val = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL);
      if (typeof val === "string" && val.trim()) {
        renderer = val.trim();
      }
    }
    return { ok: true, version: gl2 ? "WebGL2" : "WebGL1", renderer };
  } catch {
    return { ok: false, version: "Error", renderer: "Context failed" };
  }
}

function extractFirstFontstack(styleJson: Record<string, unknown>): string {
  const layers = Array.isArray(styleJson.layers) ? styleJson.layers : [];
  for (const layer of layers) {
    if (!isRecord(layer) || !isRecord(layer.layout)) continue;
    const textFont = layer.layout["text-font"];
    if (!Array.isArray(textFont) || textFont.length === 0) continue;
    if (typeof textFont[0] === "string" && textFont[0] !== "literal") {
      return textFont[0];
    }
    if (textFont[0] === "literal" && Array.isArray(textFont[1]) && typeof textFont[1][0] === "string") {
      return textFont[1][0];
    }
  }
  return "Noto Sans Regular";
}

interface RuntimeMapErrorRecord {
  message: string;
  status?: number;
  url?: string;
  sourceId?: string;
  isCorsLikely: boolean;
}

async function probeMapLibreRuntime(
  styleUrl: string,
  onLog: DiagnosticLogger
): Promise<{
  ok: boolean;
  loaded: boolean;
  elapsedMs: number;
  errors: RuntimeMapErrorRecord[];
}> {
  if (typeof document === "undefined") {
    return { ok: false, loaded: false, elapsedMs: 0, errors: [] };
  }

  const start = nowMs();
  const errors: RuntimeMapErrorRecord[] = [];
  const seen = new Set<string>();

  const container = document.createElement("div");
  container.setAttribute("aria-hidden", "true");
  container.style.position = "fixed";
  container.style.left = "-9999px";
  container.style.top = "-9999px";
  container.style.width = "256px";
  container.style.height = "256px";
  container.style.pointerEvents = "none";
  container.style.opacity = "0";
  document.body.appendChild(container);

  return new Promise((resolve) => {
    let settled = false;
    let loaded = false;
    let map: maplibregl.Map | null = null;
    let safetyTimer: ReturnType<typeof setTimeout> | null = null;
    let postLoadTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (safetyTimer) clearTimeout(safetyTimer);
      if (postLoadTimer) clearTimeout(postLoadTimer);
      if (map) {
        try {
          map.remove();
        } catch {
          // Ignore teardown race errors
        }
        map = null;
      }
      container.remove();
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        ok: loaded && errors.length === 0,
        loaded,
        elapsedMs: elapsedMs(start),
        errors,
      });
    };

    safetyTimer = setTimeout(() => {
      finish();
    }, MAPLIBRE_IDLE_TIMEOUT_MS);

    try {
      map = new maplibregl.Map({
        container,
        style: styleUrl,
        center: CORRIDOR_CENTER,
        zoom: CORRIDOR_DEFAULT_ZOOM,
        attributionControl: false,
        interactive: false,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push({ message: msg, isCorsLikely: false });
      onLog({
        scope: CHECK_META.map.scope,
        level: "error",
        message: `MapLibre init failed: ${msg}`,
      });
      finish();
      return;
    }

    map.on("error", (ev) => {
      const errObj: unknown = ev?.error;
      const msg =
        errObj instanceof Error
          ? errObj.message
          : isRecord(errObj) && typeof errObj.message === "string"
            ? errObj.message
            : String(errObj ?? "Unknown MapLibre error");
      const status =
        isRecord(errObj) && typeof errObj.status === "number"
          ? errObj.status
          : undefined;
      const url =
        isRecord(errObj) && typeof errObj.url === "string"
          ? errObj.url
          : undefined;
      const evRecord: unknown = ev;
      const sourceId =
        isRecord(evRecord) && typeof evRecord.sourceId === "string"
          ? evRecord.sourceId
          : undefined;

      const isCorsLikely =
        /failed to fetch|cors|networkerror|load failed/i.test(msg) ||
        status === 0;

      const dedupeKey = `${status ?? ""}|${url ?? ""}|${msg}`;
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);

      errors.push({ message: msg, status, url, sourceId, isCorsLikely });
      onLog({
        scope: CHECK_META.map.scope,
        level: "error",
        message: `MapLibre runtime ${isCorsLikely ? "[CORS/NETWORK]" : "[ERROR]"}: ${msg}${url ? ` (${maskUrlHost(url)})` : ""}`,
        detail: { status, url, sourceId, message: msg },
      });
    });

    map.on("load", () => {
      loaded = true;
      postLoadTimer = setTimeout(() => {
        finish();
      }, MAPLIBRE_POST_LOAD_WAIT_MS);
    });

    map.on("idle", () => {
      if (loaded) {
        finish();
      }
    });
  });
}

export async function runMapCheck(
  onLog: DiagnosticLogger
): Promise<DiagnosticCheckResult> {
  const start = nowMs();
  const issues: DiagnosticIssue[] = [];
  const raw: Record<string, unknown> = {};

  // 3a. WebGL context
  const webgl = inspectWebGL();
  raw.webgl = webgl;
  if (!webgl.ok) {
    issues.push({
      checkId: "map",
      severity: "fail",
      errorType: "WEBGL",
      title: "WebGL is unavailable in this browser",
      cause: "MapLibre GL JS requires WebGL/WebGL2 to render vector tiles.",
      fix: "Enable hardware acceleration in browser settings or switch to a WebGL-capable browser.",
    });
    onLog({
      scope: CHECK_META.map.scope,
      level: "error",
      message: "WebGL context creation failed",
    });
  } else {
    onLog({
      scope: CHECK_META.map.scope,
      level: "ok",
      message: `WebGL ready (${webgl.version}) · ${webgl.renderer.slice(0, 60)}`,
    });
  }

  // 3b. Style URL resolution
  const configuredStyleUrl = getActiveMapStyleUrl("light");
  const styleUrl = configuredStyleUrl || `${REST_BASE_URL}/map/style`;
  raw.styleUrl = styleUrl;
  raw.configuredStyleUrl = configuredStyleUrl;

  if (!configuredStyleUrl) {
    issues.push({
      checkId: "map",
      severity: "warn",
      errorType: "CONFIG",
      url: styleUrl,
      title: "Map style URL not explicitly configured",
      cause: `NEXT_PUBLIC_MAP_STYLE_URL is unset, so Live Map falls back to offline vector canvas (probing ${styleUrl} directly).`,
      fix: "Set NEXT_PUBLIC_MAP_STYLE_URL=https://{httpApiId}.execute-api.ap-southeast-2.amazonaws.com/map/style and rebuild.",
    });
  }

  let styleLoadedCleanly = false;
  let styleVersion = "—";
  let sourceCount = "—";
  let layerCount = "—";
  let tileStatus = "—";
  let tileTone: DiagnosticMetric["tone"] = "default";
  let tileSize = "—";
  let tileLatency = "—";
  let spriteMetric = "—";
  let spriteTone: DiagnosticMetric["tone"] = "default";
  let glyphMetric = "—";
  let glyphTone: DiagnosticMetric["tone"] = "default";
  let mapLibreMetric = "Skipped";
  let mapLibreTone: DiagnosticMetric["tone"] = "default";
  let corsHeaderLabel = "—";
  let corsHeaderTone: DiagnosticMetric["tone"] = "default";
  let proxyRewriteClean = "—";
  let proxyTone: DiagnosticMetric["tone"] = "default";
  const leakedUrls: string[] = [];
  let firstTileTemplate: string | null = null;
  let spriteBaseUrl: string | null = null;
  let glyphsTemplate: string | null = null;
  let sampleFontstack = "Noto Sans Regular";

  onLog({
    scope: CHECK_META.map.scope,
    level: "info",
    message: `Fetching map style descriptor: ${maskUrlHost(styleUrl)}`,
  });

  const styleRes = await corsAwareFetch(styleUrl);
  if (styleRes.kind === "response") {
    const { response, status, latencyMs, acao, isCrossOrigin } = styleRes;
    corsHeaderLabel = acao ?? (isCrossOrigin ? "Missing" : "Same-origin");
    corsHeaderTone = acao ? "ok" : isCrossOrigin ? "fail" : "default";

    if (!response.ok) {
      let errBody: unknown = null;
      try {
        errBody = await response.json();
      } catch {
        errBody = await response.text().catch(() => null);
      }
      raw.style = { status, latencyMs, acao, body: errBody };
      const detail =
        isRecord(errBody) && typeof errBody.detail === "string"
          ? errBody.detail
          : isRecord(errBody) && typeof errBody.error === "string"
            ? errBody.error
            : `HTTP ${status}`;

      issues.push({
        checkId: "map",
        severity: "fail",
        errorType: "HTTP",
        url: styleUrl,
        title: `Map style request failed (${status})`,
        cause: `${detail} at ${maskUrlHost(styleUrl)}.`,
        fix:
          status === 502
            ? "Check Lambda IAM geo:GetMap* permissions and confirm MAP_NAME ('dhundh-kavach-map') exists in ap-southeast-2."
            : "Verify NEXT_PUBLIC_MAP_STYLE_URL points to the HTTP API Gateway /map/style route.",
      });
      onLog({
        scope: CHECK_META.map.scope,
        level: "error",
        message: `GET /map/style → ${status} (${detail})`,
        latencyMs,
        detail: errBody,
      });
    } else {
      const styleJson: unknown = await response.json().catch(() => null);
      if (!isRecord(styleJson) || styleJson.version !== 8) {
        raw.style = { status, latencyMs, acao, valid: false };
        issues.push({
          checkId: "map",
          severity: "fail",
          errorType: "HTTP",
          url: styleUrl,
          title: "Invalid MapLibre style JSON",
          cause: "Response from /map/style is missing version: 8.",
          fix: "Confirm backend/src/map.mjs returns the rewritten Amazon Location Service style descriptor.",
        });
        onLog({
          scope: CHECK_META.map.scope,
          level: "error",
          message: "GET /map/style returned invalid MapLibre style JSON",
          latencyMs,
        });
      } else {
        styleLoadedCleanly = true;
        styleVersion = `v${String(styleJson.version)}`;
        const sources = isRecord(styleJson.sources) ? styleJson.sources : {};
        const layers = Array.isArray(styleJson.layers) ? styleJson.layers : [];
        sourceCount = String(Object.keys(sources).length);
        layerCount = String(layers.length);
        sampleFontstack = extractFirstFontstack(styleJson);

        const isPublicMapLibre = MAP_PROVIDER === "maplibre";
        const isDirectApiKeyMode =
          !isPublicMapLibre &&
          !MAP_STYLE_URL &&
          styleUrl.includes("maps.geo.") &&
          styleUrl.includes("?key=");
        const skipProxyLeakCheck = isPublicMapLibre || isDirectApiKeyMode;

        if (typeof styleJson.sprite === "string") {
          spriteBaseUrl = styleJson.sprite;
          if (!skipProxyLeakCheck && /maps\.geo\./i.test(styleJson.sprite)) {
            leakedUrls.push(`sprite: ${styleJson.sprite}`);
          }
        }
        if (typeof styleJson.glyphs === "string") {
          glyphsTemplate = styleJson.glyphs;
          if (!skipProxyLeakCheck && /maps\.geo\./i.test(styleJson.glyphs)) {
            leakedUrls.push(`glyphs: ${styleJson.glyphs}`);
          }
        }
        for (const [srcName, srcVal] of Object.entries(sources)) {
          if (!isRecord(srcVal)) continue;
          if (Array.isArray(srcVal.tiles)) {
            for (const t of srcVal.tiles) {
              if (typeof t === "string") {
                if (!firstTileTemplate) firstTileTemplate = t;
                if (!skipProxyLeakCheck && /maps\.geo\./i.test(t)) {
                  leakedUrls.push(`source.${srcName}.tiles: ${t}`);
                }
              }
            }
          }
          if (
            !skipProxyLeakCheck &&
            typeof srcVal.url === "string" &&
            /maps\.geo\./i.test(srcVal.url)
          ) {
            leakedUrls.push(`source.${srcName}.url: ${srcVal.url}`);
          }
        }

        if (isPublicMapLibre) {
          proxyRewriteClean = "Public MapLibre";
          proxyTone = "ok";
        } else if (isDirectApiKeyMode) {
          proxyRewriteClean = "API key mode";
          proxyTone = "ok";
        } else if (leakedUrls.length === 0) {
          proxyRewriteClean = "Clean (proxied)";
          proxyTone = "ok";
        } else {
          proxyRewriteClean = `${leakedUrls.length} leaked URL(s)`;
          proxyTone = "fail";
          issues.push({
            checkId: "map",
            severity: "fail",
            errorType: "CONFIG",
            url: styleUrl,
            title: "Map style contains unproxied AWS maps.geo URLs",
            cause: `Browser cannot fetch ${leakedUrls[0]} without IAM credentials or an API key.`,
            fix: "Ensure rewriteStyle() in backend/src/map.mjs rewrites sprite, glyphs, and source tiles to the proxy base URL.",
          });
        }

        raw.style = {
          status,
          latencyMs,
          acao,
          version: styleJson.version,
          sourceNames: Object.keys(sources),
          layerCount: layers.length,
          spriteBaseUrl,
          glyphsTemplate,
          sampleFontstack,
          leakedUrls,
        };

        onLog({
          scope: CHECK_META.map.scope,
          level: leakedUrls.length === 0 ? "ok" : "error",
          message: `GET /map/style → 200 (${sourceCount} source(s), ${layerCount} layers, proxy=${proxyRewriteClean}, ACAO=${acao ?? "none"})`,
          latencyMs,
        });
      }
    }
  } else {
    if (styleRes.kind === "cors") {
      corsHeaderLabel = "CORS Blocked";
      corsHeaderTone = "fail";
    }
    raw.style = { kind: styleRes.kind, error: styleRes.message };
    issues.push({
      checkId: "map",
      severity: "fail",
      errorType: styleRes.kind === "cors" ? "CORS" : "NETWORK",
      url: styleUrl,
      title:
        styleRes.kind === "cors"
          ? "Map style blocked by CORS policy"
          : "Cannot reach map style endpoint",
      cause: `${styleRes.message} (${maskUrlHost(styleUrl)})`,
      fix:
        styleRes.kind === "cors"
          ? "Enable HTTP API Gateway CorsConfiguration (AllowOrigins: ['*']) and verify GET /map/style returns access-control-allow-origin: *."
          : "Confirm NEXT_PUBLIC_MAP_STYLE_URL is correct and the HTTP API Gateway is deployed.",
    });
    onLog({
      scope: CHECK_META.map.scope,
      level: "error",
      message: `GET /map/style [${styleRes.kind.toUpperCase()}]: ${styleRes.message}`,
      latencyMs: styleRes.latencyMs,
    });
  }

  // 3c. Sample vector tile probe (Yamuna Expressway z=11/x=1464/y=855)
  const tileUrl = firstTileTemplate
    ? firstTileTemplate
        .replace("{z}", String(SAMPLE_TILE_COORDS.z))
        .replace("{x}", String(SAMPLE_TILE_COORDS.x))
        .replace("{y}", String(SAMPLE_TILE_COORDS.y))
    : `${REST_BASE_URL}/map/tiles/${SAMPLE_TILE_COORDS.z}/${SAMPLE_TILE_COORDS.x}/${SAMPLE_TILE_COORDS.y}`;

  onLog({
    scope: CHECK_META.map.scope,
    level: "info",
    message: `Probing sample vector tile (${SAMPLE_TILE_COORDS.z}/${SAMPLE_TILE_COORDS.x}/${SAMPLE_TILE_COORDS.y})`,
  });

  const tileRes = await corsAwareFetch(tileUrl);
  if (tileRes.kind === "response") {
    const { response, status, latencyMs, acao, contentType } = tileRes;
    tileLatency = `${latencyMs} ms`;
    if (response.ok) {
      const buf = await response.arrayBuffer();
      tileSize = formatByteSize(buf.byteLength);
      if (buf.byteLength > 0) {
        tileStatus = "200 OK";
        tileTone = "ok";
        onLog({
          scope: CHECK_META.map.scope,
          level: "ok",
          message: `Tile ${SAMPLE_TILE_COORDS.z}/${SAMPLE_TILE_COORDS.x}/${SAMPLE_TILE_COORDS.y} → 200 (${tileSize}, ${contentType}, ACAO=${acao ?? "none"})`,
          latencyMs,
        });
      } else {
        tileStatus = "Empty (0 B)";
        tileTone = "fail";
        issues.push({
          checkId: "map",
          severity: "fail",
          errorType: "HTTP",
          url: tileUrl,
          title: "Map vector tile returned 0 bytes",
          cause: `${maskUrlHost(tileUrl)} returned HTTP 200 with an empty body.`,
          fix: "Check backend/src/map.mjs base64 encoding (`isBase64Encoded: true`) and GetMapTileCommand response.",
        });
      }
      raw.tile = { status, latencyMs, acao, bytes: buf.byteLength, contentType };
    } else {
      let errDetail = `HTTP ${status}`;
      try {
        const j: unknown = await response.json();
        if (isRecord(j) && typeof j.detail === "string") {
          errDetail = `${status}: ${j.detail}`;
        }
      } catch {
        // ignore non-JSON
      }
      tileStatus = `HTTP ${status}`;
      tileTone = "fail";
      issues.push({
        checkId: "map",
        severity: "fail",
        errorType: "HTTP",
        url: tileUrl,
        title: `Map tile fetch failed (${status})`,
        cause: `${errDetail} from ${maskUrlHost(tileUrl)}.`,
        fix: "Verify Lambda IAM policy allows geo:GetMapTile on dhundh-kavach-map and API Gateway serves /map/tiles/{z}/{x}/{y}.",
      });
      raw.tile = { status, latencyMs, acao, error: errDetail };
      onLog({
        scope: CHECK_META.map.scope,
        level: "error",
        message: `Vector tile failed → ${errDetail}`,
        latencyMs,
      });
    }
  } else {
    tileStatus = tileRes.kind === "cors" ? "CORS Blocked" : "Failed";
    tileTone = "fail";
    raw.tile = { kind: tileRes.kind, error: tileRes.message };
    issues.push({
      checkId: "map",
      severity: "fail",
      errorType: tileRes.kind === "cors" ? "CORS" : "NETWORK",
      url: tileUrl,
      title:
        tileRes.kind === "cors"
          ? "Map vector tile blocked by CORS policy"
          : "Sample vector tile unreachable",
      cause: tileRes.message,
      fix:
        tileRes.kind === "cors"
          ? "Verify API Gateway route /map/tiles/{z}/{x}/{y} exists and returns Access-Control-Allow-Origin."
          : "Verify /map/tiles/{z}/{x}/{y} route and Amazon Location Service availability.",
    });
    onLog({
      scope: CHECK_META.map.scope,
      level: "error",
      message: `Vector tile [${tileRes.kind.toUpperCase()}]: ${tileRes.message}`,
      latencyMs: tileRes.latencyMs,
    });
  }

  // 3d. ALL sprite variants MapLibre requests (.json, .png, @2x.json, @2x.png)
  if (spriteBaseUrl) {
    const bareSpritePath = spriteBaseUrl.split("?")[0].replace(/\/+$/, "");
    const endsWithSpritesRoot = /\/map\/sprites$/i.test(bareSpritePath);
    const spriteVariants = [
      { label: "sprite.json", url: buildSpriteUrl(spriteBaseUrl, ".json") },
      { label: "sprite.png", url: buildSpriteUrl(spriteBaseUrl, ".png") },
      { label: "sprite@2x.json", url: buildSpriteUrl(spriteBaseUrl, "@2x.json") },
      { label: "sprite@2x.png", url: buildSpriteUrl(spriteBaseUrl, "@2x.png") },
    ];

    onLog({
      scope: CHECK_META.map.scope,
      level: "info",
      message: `Probing 4 MapLibre sprite variants from ${maskUrlHost(spriteBaseUrl)}`,
    });

    const spriteResults = await Promise.all(
      spriteVariants.map(async (v) => {
        const res = await corsAwareFetch(v.url);
        if (res.kind === "response") {
          const bytes = res.ok ? (await res.response.arrayBuffer()).byteLength : 0;
          return {
            label: v.label,
            url: v.url,
            kind: "response" as const,
            status: res.status,
            ok: res.ok && bytes > 0,
            bytes,
            acao: res.acao,
            latencyMs: res.latencyMs,
          };
        }
        return {
          label: v.label,
          url: v.url,
          kind: res.kind,
          ok: false,
          message: res.message,
          latencyMs: res.latencyMs,
        };
      })
    );

    raw.sprites = spriteResults;
    const failedSprites = spriteResults.filter((r) => !r.ok);
    const passedSprites = spriteResults.length - failedSprites.length;
    spriteMetric = `${passedSprites}/${spriteResults.length} OK`;
    spriteTone = failedSprites.length === 0 ? "ok" : "fail";

    const spriteRootHint = endsWithSpritesRoot
      ? " Notice `style.sprite` ends in `/map/sprites` without a filename prefix — MapLibre appends `.json`/`.png`/`@2x.json` to request `/map/sprites.json`, which misses an API Gateway `/map/sprites/{file+}` route and returns a raw 404 without Access-Control-Allow-Origin (appearing in Chrome as a CORS error). Rewrite `style.sprite` to `${base}/map/sprites/sprites` or add a matching route + CorsConfiguration."
      : " Confirm backend `/map/sprites/{file+}` serves this file with Access-Control-Allow-Origin.";

    for (const s of spriteResults) {
      if (s.ok && s.kind === "response") {
        onLog({
          scope: CHECK_META.map.scope,
          level: "ok",
          message: `${s.label} → 200 (${formatByteSize(s.bytes)}, ACAO=${s.acao ?? "none"})`,
          latencyMs: s.latencyMs,
        });
      } else if (s.kind === "response") {
        onLog({
          scope: CHECK_META.map.scope,
          level: "error",
          message: `${s.label} → HTTP ${s.status}${s.bytes === 0 && s.status === 200 ? " (0 B)" : ""} (${maskUrlHost(s.url)})`,
          latencyMs: s.latencyMs,
        });
        issues.push({
          checkId: "map",
          severity: "fail",
          errorType: "HTTP",
          url: s.url,
          title: `Map ${s.label} failed (${s.status})`,
          cause: `${maskUrlHost(s.url)} returned HTTP ${s.status} (${s.bytes} B).`,
          fix: spriteRootHint.trim(),
        });
      } else {
        const isCors = s.kind === "cors";
        onLog({
          scope: CHECK_META.map.scope,
          level: "error",
          message: `${s.label} [${s.kind.toUpperCase()}]: ${s.message} (${maskUrlHost(s.url)})`,
          latencyMs: s.latencyMs,
        });
        issues.push({
          checkId: "map",
          severity: "fail",
          errorType: isCors ? "CORS" : "NETWORK",
          url: s.url,
          title: isCors
            ? `Map ${s.label} blocked by CORS policy`
            : `Map ${s.label} unreachable`,
          cause: s.message,
          fix: spriteRootHint.trim(),
        });
      }
    }
  }

  // 3e. Font glyphs probe (.pbf)
  if (glyphsTemplate) {
    const glyphUrl = glyphsTemplate
      .replace("{fontstack}", encodeURIComponent(sampleFontstack))
      .replace("{range}", "0-255");
    onLog({
      scope: CHECK_META.map.scope,
      level: "info",
      message: `Probing font glyphs (${sampleFontstack} / 0-255.pbf)`,
    });

    const glyphRes = await corsAwareFetch(glyphUrl);
    if (glyphRes.kind === "response") {
      const bytes = glyphRes.ok ? (await glyphRes.response.arrayBuffer()).byteLength : 0;
      raw.glyphs = {
        url: glyphUrl,
        fontstack: sampleFontstack,
        status: glyphRes.status,
        bytes,
        acao: glyphRes.acao,
        latencyMs: glyphRes.latencyMs,
      };
      if (glyphRes.ok && bytes > 0) {
        glyphMetric = `200 (${formatByteSize(bytes)})`;
        glyphTone = "ok";
        onLog({
          scope: CHECK_META.map.scope,
          level: "ok",
          message: `Glyphs (${sampleFontstack} 0-255.pbf) → 200 (${formatByteSize(bytes)}, ACAO=${glyphRes.acao ?? "none"})`,
          latencyMs: glyphRes.latencyMs,
        });
      } else {
        glyphMetric = glyphRes.ok ? "Empty (0 B)" : `HTTP ${glyphRes.status}`;
        glyphTone = "fail";
        issues.push({
          checkId: "map",
          severity: "fail",
          errorType: "HTTP",
          url: glyphUrl,
          title: `Map font glyphs failed (${glyphRes.status})`,
          cause: `${maskUrlHost(glyphUrl)} returned HTTP ${glyphRes.status} (${bytes} B).`,
          fix: "Verify API Gateway route /map/glyphs/{fontstack}/{range} and Lambda geo:GetMapGlyphs permission.",
        });
        onLog({
          scope: CHECK_META.map.scope,
          level: "error",
          message: `Glyphs failed → HTTP ${glyphRes.status} (${maskUrlHost(glyphUrl)})`,
          latencyMs: glyphRes.latencyMs,
        });
      }
    } else {
      const isCors = glyphRes.kind === "cors";
      glyphMetric = isCors ? "CORS Blocked" : "Failed";
      glyphTone = "fail";
      raw.glyphs = { url: glyphUrl, kind: glyphRes.kind, error: glyphRes.message };
      issues.push({
        checkId: "map",
        severity: "fail",
        errorType: isCors ? "CORS" : "NETWORK",
        url: glyphUrl,
        title: isCors
          ? "Map font glyphs blocked by CORS policy"
          : "Map font glyphs unreachable",
        cause: glyphRes.message,
        fix: isCors
          ? "Check /map/glyphs/{fontstack}/{range} route matching (encoded spaces) and HTTP API CorsConfiguration."
          : "Check /map/glyphs/{fontstack}/{range} route and Lambda availability.",
      });
      onLog({
        scope: CHECK_META.map.scope,
        level: "error",
        message: `Glyphs [${glyphRes.kind.toUpperCase()}]: ${glyphRes.message}`,
        latencyMs: glyphRes.latencyMs,
      });
    }
  }

  // 3f. Live headless MapLibre GL JS runtime probe (catches the exact errors `/` hits)
  if (webgl.ok && styleLoadedCleanly) {
    onLog({
      scope: CHECK_META.map.scope,
      level: "info",
      message: "Running headless MapLibre GL JS load probe…",
    });
    const rt = await probeMapLibreRuntime(styleUrl, onLog);
    raw.mapLibreRuntime = rt;
    if (rt.errors.length === 0) {
      mapLibreMetric = rt.loaded ? `Clean (${rt.elapsedMs}ms)` : "Timeout (0 errs)";
      mapLibreTone = rt.loaded ? "ok" : "warn";
      if (!rt.loaded) {
        issues.push({
          checkId: "map",
          severity: "warn",
          errorType: "MAP_RUNTIME",
          url: styleUrl,
          title: "Headless MapLibre load did not finish within 6s",
          cause: "No runtime errors fired, but the style did not emit 'load' before timeout.",
          fix: "Check tile/style latency and inspect Network tab on /.",
        });
      } else {
        onLog({
          scope: CHECK_META.map.scope,
          level: "ok",
          message: `Headless MapLibre load clean (0 runtime errors)`,
          latencyMs: rt.elapsedMs,
        });
      }
    } else {
      mapLibreMetric = `${rt.errors.length} error(s)`;
      mapLibreTone = "fail";
      const hasCorsLike = rt.errors.some((e) => e.isCorsLikely);
      const summaryLines = rt.errors
        .slice(0, 3)
        .map((e) => `${e.message}${e.url ? ` [${maskUrlHost(e.url)}]` : ""}`)
        .join(" | ");
      issues.push({
        checkId: "map",
        severity: "fail",
        errorType: hasCorsLike ? "CORS" : "MAP_RUNTIME",
        url: rt.errors[0]?.url || styleUrl,
        title: `MapLibre runtime fired ${rt.errors.length} error(s)`,
        cause: `${summaryLines}${rt.errors.length > 3 ? ` (+${rt.errors.length - 3} more)` : ""}`,
        fix: "This is the exact failure causing Live Map on / to fall back to OFFLINE_VECTOR. Inspect the failing asset URLs in the logs below and fix the backend route / CORS headers.",
      });
    }
  }

  const totalLatencyMs = elapsedMs(start);
  const status = deriveOverallStatus(issues);

  return {
    id: "map",
    title: CHECK_META.map.title,
    subtitle: CHECK_META.map.subtitle,
    status,
    summary:
      status === "pass"
        ? `Style ${styleVersion} (${layerCount} layers) · Tile ${tileSize} (${tileLatency}) · Sprites ${spriteMetric} · MapLibre ${mapLibreMetric}.`
        : issues[0]?.title ?? "Map proxy diagnostics reported issues.",
    endpoint: maskUrlHost(styleUrl),
    latencyMs: totalLatencyMs,
    checkedAt: Date.now(),
    metrics: [
      { label: "WebGL", value: webgl.version, tone: webgl.ok ? "ok" : "fail" },
      { label: "CORS Header", value: corsHeaderLabel, tone: corsHeaderTone },
      { label: "Style / Layers", value: `${styleVersion} · ${layerCount}` },
      { label: "Proxy Rewrite", value: proxyRewriteClean, tone: proxyTone },
      { label: "Sample Tile", value: `${tileStatus} (${tileLatency})`, tone: tileTone },
      { label: "Sprites (.json/@2x)", value: spriteMetric, tone: spriteTone },
      { label: "Glyphs (.pbf)", value: glyphMetric, tone: glyphTone },
      { label: "MapLibre Load", value: mapLibreMetric, tone: mapLibreTone },
    ],
    issues,
    raw,
  };
}

// ---------------------------------------------------------------------------
// 4. WebSocket · control (handshake + hb→pong RTT + subscribe→fleet)
// ---------------------------------------------------------------------------

export async function runWsControlCheck(
  onLog: DiagnosticLogger
): Promise<DiagnosticCheckResult> {
  const start = nowMs();
  if (!WSS_URL) {
    const issue: DiagnosticIssue = {
      checkId: "ws_control",
      severity: "fail",
      errorType: "CONFIG",
      title: "NEXT_PUBLIC_WSS_URL is not configured",
      cause: "Cannot open control WebSocket because NEXT_PUBLIC_WSS_URL is empty.",
      fix: "Set NEXT_PUBLIC_WSS_URL in web-dashboard/.env.local or your deployment environment variables and restart.",
    };
    onLog({
      scope: CHECK_META.ws_control.scope,
      level: "error",
      message: issue.title,
    });
    return {
      id: "ws_control",
      title: CHECK_META.ws_control.title,
      subtitle: CHECK_META.ws_control.subtitle,
      status: "fail",
      summary: issue.title,
      endpoint: "Unset",
      latencyMs: elapsedMs(start),
      checkedAt: Date.now(),
      metrics: [{ label: "WSS URL", value: "Not configured", tone: "fail" }],
      issues: [issue],
    };
  }
  const sid = generateUuidV4();
  const url = buildWsUrl({ baseUrl: WSS_URL, sid, role: "control" });
  const issues: DiagnosticIssue[] = [];

  onLog({
    scope: CHECK_META.ws_control.scope,
    level: "info",
    message: `Opening control socket → ${WSS_URL}?role=control&pv=${PROTOCOL_VERSION}`,
  });

  return new Promise<DiagnosticCheckResult>((resolve) => {
    let settled = false;
    let ws: WebSocket | null = null;
    let overallTimer: ReturnType<typeof setTimeout> | null = null;
    let helloTimer: ReturnType<typeof setTimeout> | null = null;
    let fleetTimer: ReturnType<typeof setTimeout> | null = null;

    let openMs: number | undefined;
    let handshakeMs: number | undefined;
    let clockSkewMs: number | undefined;
    let hbSentAt: number | undefined;
    let pongRttMs: number | undefined;
    let usedHelloNudge = false;
    let fogMode = "—";
    let fleetSummary = "Not received";
    let fleetTone: DiagnosticMetric["tone"] = "default";
    let vehicleCount = "—";
    let simCount = "—";
    let hazardCount = "—";
    let fogCellCount = "—";
    let serverError: string | null = null;
    let closeDetail: string | null = null;

    const cleanup = () => {
      if (overallTimer) clearTimeout(overallTimer);
      if (helloTimer) clearTimeout(helloTimer);
      if (fleetTimer) clearTimeout(fleetTimer);
      safeCloseWs(ws);
      ws = null;
    };

    const finish = (forcedIssues?: DiagnosticIssue[]) => {
      if (settled) return;
      settled = true;
      cleanup();
      const allIssues = forcedIssues ? [...issues, ...forcedIssues] : issues;
      const status = deriveOverallStatus(allIssues);
      const totalMs = elapsedMs(start);

      resolve({
        id: "ws_control",
        title: CHECK_META.ws_control.title,
        subtitle: CHECK_META.ws_control.subtitle,
        status,
        summary:
          status === "pass"
            ? `Handshake ${handshakeMs ?? totalMs}ms · RTT ${pongRttMs ?? "—"}ms · Fleet ${fleetSummary}.`
            : allIssues[0]?.title ?? "Control WebSocket check failed.",
        endpoint: `${WSS_URL}?role=control&pv=${PROTOCOL_VERSION}`,
        latencyMs: totalMs,
        checkedAt: Date.now(),
        metrics: [
          {
            label: "Open / Handshake",
            value: `${openMs ?? "—"} ms / ${handshakeMs ?? "—"} ms`,
            tone: handshakeMs !== undefined ? "ok" : "fail",
          },
          {
            label: "hb → pong RTT",
            value: pongRttMs !== undefined ? `${pongRttMs} ms` : "Timeout",
            tone: pongRttMs !== undefined ? "ok" : "fail",
          },
          {
            label: "Clock Skew",
            value: clockSkewMs !== undefined ? `${clockSkewMs} ms` : "—",
          },
          {
            label: "hello Nudge",
            value: usedHelloNudge ? "Needed (1.5s)" : "Auto connected",
          },
          { label: "Fleet Stream", value: fleetSummary, tone: fleetTone },
          { label: "Vehicles / Sim", value: `${vehicleCount} / ${simCount}` },
          { label: "Hazards / Fog", value: `${hazardCount} / ${fogCellCount}` },
          { label: "Fog Mode", value: fogMode },
        ],
        issues: allIssues,
        raw: {
          sid,
          openMs,
          handshakeMs,
          pongRttMs,
          clockSkewMs,
          usedHelloNudge,
          serverError,
          closeDetail,
          fleet: {
            summary: fleetSummary,
            vehicles: vehicleCount,
            simulated: simCount,
            hazards: hazardCount,
            fogCells: fogCellCount,
          },
        },
      });
    };

    try {
      ws = new WebSocket(url);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Could not construct WebSocket";
      onLog({
        scope: CHECK_META.ws_control.scope,
        level: "error",
        message: `WebSocket error: ${msg}`,
      });
      finish([
        {
          checkId: "ws_control",
          severity: "fail",
          errorType: "WS",
          url: `${WSS_URL}?role=control&pv=${PROTOCOL_VERSION}`,
          title: "Cannot open control WebSocket",
          cause: msg,
          fix: "Check NEXT_PUBLIC_WSS_URL format (must start with ws:// or wss://).",
        },
      ]);
      return;
    }

    overallTimer = setTimeout(() => {
      onLog({
        scope: CHECK_META.ws_control.scope,
        level: "error",
        message: `Timed out after ${WS_CONTROL_TIMEOUT_MS / 1000}s`,
      });
      finish([
        {
          checkId: "ws_control",
          severity: "fail",
          errorType: "WS",
          url: `${WSS_URL}?role=control&pv=${PROTOCOL_VERSION}`,
          title: "Control WebSocket timed out",
          cause:
            handshakeMs === undefined
              ? "Socket did not complete connected handshake within 10s."
              : "Handshake succeeded, but hb→pong or subscribe→fleet did not complete in time.",
          fix: "Ensure the WebSocket server is running (npm run mock-ws for local, or check AWS Lambda welcome/heartbeat handlers).",
        },
      ]);
    }, WS_CONTROL_TIMEOUT_MS);

    ws.onopen = () => {
      openMs = elapsedMs(start);
      onLog({
        scope: CHECK_META.ws_control.scope,
        level: "info",
        message: "TCP/TLS socket opened — awaiting connected handshake",
        latencyMs: openMs,
      });

      helloTimer = setTimeout(() => {
        if (!ws || ws.readyState !== WebSocket.OPEN || handshakeMs !== undefined) {
          return;
        }
        usedHelloNudge = true;
        ws.send(JSON.stringify({ type: "hello" }));
        onLog({
          scope: CHECK_META.ws_control.scope,
          level: "warn",
          message:
            'No connected frame after 1.5s — sent {"type":"hello"} nudge',
        });
      }, WS_HELLO_NUDGE_MS);
    };

    ws.onmessage = (event) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(event.data));
      } catch {
        onLog({
          scope: CHECK_META.ws_control.scope,
          level: "warn",
          message: "Received non-JSON frame",
        });
        return;
      }

      if (isConnectedFrame(parsed) && handshakeMs === undefined) {
        if (helloTimer) {
          clearTimeout(helloTimer);
          helloTimer = null;
        }
        handshakeMs = elapsedMs(start);
        clockSkewMs = parsed.serverTime - Date.now();
        fogMode = parsed.config.fogMode ? "ON" : "OFF";
        onLog({
          scope: CHECK_META.ws_control.scope,
          level: "ok",
          message: `Handshake OK (fogMode=${fogMode}, alertRadius=${parsed.config.alertRadiusM}m, skew=${clockSkewMs}ms)`,
          latencyMs: handshakeMs,
          detail: parsed.config,
        });

        if (ws && ws.readyState === WebSocket.OPEN) {
          hbSentAt = nowMs();
          ws.send(JSON.stringify({ type: "hb" }));
          ws.send(
            JSON.stringify({
              type: "subscribe",
              bbox: DEFAULT_CONTROL_BBOX,
              intervalMs: 2000,
              includeSim: true,
            })
          );
          onLog({
            scope: CHECK_META.ws_control.scope,
            level: "info",
            message:
              "Sent hb and subscribe (includeSim=true) — awaiting pong & fleet",
          });

          fleetTimer = setTimeout(() => {
            if (settled) return;
            if (pongRttMs === undefined) {
              issues.push({
                checkId: "ws_control",
                severity: "fail",
                errorType: "WS",
                url: `${WSS_URL}?role=control&pv=${PROTOCOL_VERSION}`,
                title: "Heartbeat pong not received within 4s",
                cause:
                  'Sent {"type":"hb"} after handshake but no pong arrived before timeout.',
                fix: "Check backend hb route handler and API Gateway latency.",
              });
              onLog({
                scope: CHECK_META.ws_control.scope,
                level: "error",
                message: "No pong frame received within 4s of hb",
              });
            }
            if (fleetSummary === "Not received") {
              fleetSummary = "No fleet push (4s)";
              fleetTone = "fail";
              issues.push({
                checkId: "ws_control",
                severity: "fail",
                errorType: "WS",
                url: `${WSS_URL}?role=control&pv=${PROTOCOL_VERSION}`,
                title: "No fleet snapshot received within 4s",
                cause:
                  "Subscribed to DEFAULT_CONTROL_BBOX, but backend sent no fleet frame.",
                fix: "Verify subscribe route handler on the backend and confirm Redis is up (see REST API check).",
              });
              onLog({
                scope: CHECK_META.ws_control.scope,
                level: "error",
                message: "No fleet frame received within 4s of subscribe",
              });
            }
            finish();
          }, WS_FLEET_WAIT_MS);
        }
        return;
      }

      if (isPongFrame(parsed)) {
        pongRttMs = hbSentAt !== undefined ? elapsedMs(hbSentAt) : undefined;
        onLog({
          scope: CHECK_META.ws_control.scope,
          level: "ok",
          message: `Received pong (RTT ${pongRttMs ?? "—"}ms)`,
          latencyMs: pongRttMs,
        });
        if (fleetSummary !== "Not received") {
          finish();
        }
        return;
      }

      if (isFleetFrame(parsed)) {
        vehicleCount = String(parsed.counts.vehicles);
        simCount = String(parsed.counts.simulated ?? 0);
        hazardCount = String(parsed.counts.hazards);
        fogCellCount = String(parsed.counts.fogCells ?? parsed.fog?.length ?? 0);
        fleetSummary = `OK (${vehicleCount}v / ${hazardCount}h)`;
        fleetTone = "ok";
        onLog({
          scope: CHECK_META.ws_control.scope,
          level: "ok",
          message: `Received fleet frame (vehicles=${vehicleCount}, sim=${simCount}, hazards=${hazardCount}, fogCells=${fogCellCount})`,
          detail: parsed.counts,
        });
        if (pongRttMs !== undefined) {
          finish();
        }
        return;
      }

      if (isErrorFrame(parsed)) {
        serverError = `${parsed.code}: ${parsed.message}`;
        issues.push({
          checkId: "ws_control",
          severity: "fail",
          errorType: "WS",
          url: `${WSS_URL}?role=control&pv=${PROTOCOL_VERSION}`,
          title: `Server error frame: ${parsed.code}`,
          cause: parsed.message,
          fix:
            parsed.code === "RATE_LIMITED" && parsed.retryAfterMs
              ? `Wait ${Math.ceil(parsed.retryAfterMs / 1000)}s and retry.`
              : "Check backend logs and protocol payload compatibility.",
        });
        onLog({
          scope: CHECK_META.ws_control.scope,
          level: "error",
          message: `Error frame: ${serverError}`,
          detail: parsed,
        });
      }
    };

    ws.onerror = () => {
      onLog({
        scope: CHECK_META.ws_control.scope,
        level: "error",
        message: "WebSocket transport error event fired",
      });
    };

    ws.onclose = (event) => {
      closeDetail = `code=${event.code}${event.reason ? ` reason=${event.reason}` : ""}`;
      if (settled) return;
      const diag = describeWsCloseCode(event.code, event.reason);
      onLog({
        scope: CHECK_META.ws_control.scope,
        level: "error",
        message: `Socket closed unexpectedly (${closeDetail})`,
      });
      finish([
        {
          checkId: "ws_control",
          severity: "fail",
          errorType: "WS",
          url: `${WSS_URL}?role=control&pv=${PROTOCOL_VERSION}`,
          title: `Control socket closed (${event.code})`,
          cause: diag.cause,
          fix: diag.fix,
        },
      ]);
    };
  });
}

// ---------------------------------------------------------------------------
// 5. WebSocket · driver (read-only: connected + getConfig + setLang)
// ---------------------------------------------------------------------------

export async function runWsDriverCheck(
  onLog: DiagnosticLogger
): Promise<DiagnosticCheckResult> {
  const start = nowMs();
  if (!WSS_URL) {
    const issue: DiagnosticIssue = {
      checkId: "ws_driver",
      severity: "fail",
      errorType: "CONFIG",
      title: "NEXT_PUBLIC_WSS_URL is not configured",
      cause: "Cannot open driver WebSocket because NEXT_PUBLIC_WSS_URL is empty.",
      fix: "Set NEXT_PUBLIC_WSS_URL in web-dashboard/.env.local or your deployment environment variables and restart.",
    };
    onLog({
      scope: CHECK_META.ws_driver.scope,
      level: "error",
      message: issue.title,
    });
    return {
      id: "ws_driver",
      title: CHECK_META.ws_driver.title,
      subtitle: CHECK_META.ws_driver.subtitle,
      status: "fail",
      summary: issue.title,
      endpoint: "Unset",
      latencyMs: elapsedMs(start),
      checkedAt: Date.now(),
      metrics: [{ label: "WSS URL", value: "Not configured", tone: "fail" }],
      issues: [issue],
    };
  }
  const sid = generateUuidV4();
  const url = buildWsUrl({ baseUrl: WSS_URL, sid, role: "driver", lang: "hi" });
  const endpointLabel = `${WSS_URL}?role=driver&lang=hi&pv=${PROTOCOL_VERSION}`;
  const issues: DiagnosticIssue[] = [];

  onLog({
    scope: CHECK_META.ws_driver.scope,
    level: "info",
    message: `Opening read-only driver socket → ${endpointLabel}`,
  });

  return new Promise<DiagnosticCheckResult>((resolve) => {
    let settled = false;
    let ws: WebSocket | null = null;
    let overallTimer: ReturnType<typeof setTimeout> | null = null;
    let helloTimer: ReturnType<typeof setTimeout> | null = null;

    let openMs: number | undefined;
    let handshakeMs: number | undefined;
    let usedHelloNudge = false;
    let configReceived = false;
    let langChangedOk = false;
    let langReturned = "—";
    let voiceSet = "—";
    let serverError: string | null = null;
    let closeDetail: string | null = null;

    const cleanup = () => {
      if (overallTimer) clearTimeout(overallTimer);
      if (helloTimer) clearTimeout(helloTimer);
      safeCloseWs(ws);
      ws = null;
    };

    const finish = (forcedIssues?: DiagnosticIssue[]) => {
      if (settled) return;
      settled = true;
      cleanup();
      const allIssues = forcedIssues ? [...issues, ...forcedIssues] : issues;
      const status = deriveOverallStatus(allIssues);
      const totalMs = elapsedMs(start);

      resolve({
        id: "ws_driver",
        title: CHECK_META.ws_driver.title,
        subtitle: CHECK_META.ws_driver.subtitle,
        status,
        summary:
          status === "pass"
            ? `Handshake ${handshakeMs ?? totalMs}ms · getConfig & setLang→en confirmed.`
            : allIssues[0]?.title ?? "Driver WebSocket check failed.",
        endpoint: endpointLabel,
        latencyMs: totalMs,
        checkedAt: Date.now(),
        metrics: [
          {
            label: "Open / Handshake",
            value: `${openMs ?? "—"} ms / ${handshakeMs ?? "—"} ms`,
            tone: handshakeMs !== undefined ? "ok" : "fail",
          },
          {
            label: "hello Nudge",
            value: usedHelloNudge ? "Needed (1.5s)" : "Auto connected",
          },
          {
            label: "getConfig",
            value: configReceived ? "OK" : "Timeout",
            tone: configReceived ? "ok" : "fail",
          },
          {
            label: "setLang → en",
            value: langChangedOk ? `OK (${langReturned})` : "Timeout",
            tone: langChangedOk ? "ok" : "fail",
          },
          { label: "Voice Set", value: voiceSet },
          { label: "Side Effects", value: "None (read-only)", tone: "ok" },
        ],
        issues: allIssues,
        raw: {
          sid,
          openMs,
          handshakeMs,
          usedHelloNudge,
          configReceived,
          langChangedOk,
          langReturned,
          serverError,
          closeDetail,
        },
      });
    };

    try {
      ws = new WebSocket(url);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Could not construct WebSocket";
      finish([
        {
          checkId: "ws_driver",
          severity: "fail",
          errorType: "WS",
          url: endpointLabel,
          title: "Cannot open driver WebSocket",
          cause: msg,
          fix: "Check NEXT_PUBLIC_WSS_URL format.",
        },
      ]);
      return;
    }

    overallTimer = setTimeout(() => {
      if (handshakeMs !== undefined) {
        if (!configReceived) {
          issues.push({
            checkId: "ws_driver",
            severity: "fail",
            errorType: "WS",
            url: endpointLabel,
            title: "getConfig reply timed out",
            cause:
              "Driver socket connected, but no config frame came back within 10s.",
            fix: 'Confirm backend handler supports type="getConfig".',
          });
          onLog({
            scope: CHECK_META.ws_driver.scope,
            level: "error",
            message: "getConfig reply timed out after 10s",
          });
        }
        if (!langChangedOk) {
          issues.push({
            checkId: "ws_driver",
            severity: "fail",
            errorType: "WS",
            url: endpointLabel,
            title: "setLang reply timed out",
            cause:
              "Sent setLang(en), but no langChanged frame came back within 10s.",
            fix: 'Confirm backend handler supports type="setLang".',
          });
          onLog({
            scope: CHECK_META.ws_driver.scope,
            level: "error",
            message: "setLang reply timed out after 10s",
          });
        }
        finish();
        return;
      }
      finish([
        {
          checkId: "ws_driver",
          severity: "fail",
          errorType: "WS",
          url: endpointLabel,
          title: "Driver WebSocket handshake timed out",
          cause: "Did not receive connected frame within 10s.",
          fix: "Check WSS_URL reachability and backend welcome invocation.",
        },
      ]);
    }, WS_DRIVER_TIMEOUT_MS);

    ws.onopen = () => {
      openMs = elapsedMs(start);
      onLog({
        scope: CHECK_META.ws_driver.scope,
        level: "info",
        message: "Driver socket opened — awaiting connected handshake",
        latencyMs: openMs,
      });

      helloTimer = setTimeout(() => {
        if (!ws || ws.readyState !== WebSocket.OPEN || handshakeMs !== undefined) {
          return;
        }
        usedHelloNudge = true;
        ws.send(JSON.stringify({ type: "hello" }));
        onLog({
          scope: CHECK_META.ws_driver.scope,
          level: "warn",
          message:
            'No connected frame after 1.5s — sent {"type":"hello"} nudge',
        });
      }, WS_HELLO_NUDGE_MS);
    };

    ws.onmessage = (event) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(event.data));
      } catch {
        return;
      }

      if (isConnectedFrame(parsed) && handshakeMs === undefined) {
        if (helloTimer) {
          clearTimeout(helloTimer);
          helloTimer = null;
        }
        handshakeMs = elapsedMs(start);
        voiceSet = parsed.config.voiceSet;
        onLog({
          scope: CHECK_META.ws_driver.scope,
          level: "ok",
          message: `Handshake OK (voiceSet=${voiceSet}) — testing getConfig & setLang`,
          latencyMs: handshakeMs,
        });
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "getConfig" }));
          ws.send(JSON.stringify({ type: "setLang", lang: "en" }));
        }
        return;
      }

      if (isConfigFrame(parsed)) {
        configReceived = true;
        if (typeof parsed.config.voiceSet === "string") {
          voiceSet = parsed.config.voiceSet;
        }
        onLog({
          scope: CHECK_META.ws_driver.scope,
          level: "ok",
          message: "getConfig → config frame received",
          detail: parsed.config,
        });
        if (langChangedOk) finish();
        return;
      }

      if (isLangChangedFrame(parsed)) {
        langChangedOk = parsed.lang === "en";
        langReturned = parsed.lang;
        onLog({
          scope: CHECK_META.ws_driver.scope,
          level: langChangedOk ? "ok" : "warn",
          message: `setLang → langChanged (lang=${parsed.lang})`,
        });
        if (configReceived) finish();
        return;
      }

      if (isErrorFrame(parsed)) {
        serverError = `${parsed.code}: ${parsed.message}`;
        issues.push({
          checkId: "ws_driver",
          severity: "fail",
          errorType: "WS",
          url: endpointLabel,
          title: `Driver error frame: ${parsed.code}`,
          cause: parsed.message,
          fix: "Review backend error frame detail and confirm Protocol v1.2 handler is deployed.",
        });
        onLog({
          scope: CHECK_META.ws_driver.scope,
          level: "error",
          message: `Error frame: ${serverError}`,
        });
      }
    };

    ws.onclose = (event) => {
      closeDetail = `code=${event.code}${event.reason ? ` reason=${event.reason}` : ""}`;
      if (settled) return;
      const diag = describeWsCloseCode(event.code, event.reason);
      onLog({
        scope: CHECK_META.ws_driver.scope,
        level: "error",
        message: `Driver socket closed unexpectedly (${closeDetail})`,
      });
      finish([
        {
          checkId: "ws_driver",
          severity: "fail",
          errorType: "WS",
          url: endpointLabel,
          title: `Driver socket closed (${event.code})`,
          cause: diag.cause,
          fix: diag.fix,
        },
      ]);
    };
  });
}

// ---------------------------------------------------------------------------
// 6. WebSocket · sim (handshake only — no simTick pushed)
// ---------------------------------------------------------------------------

export async function runWsSimCheck(
  onLog: DiagnosticLogger
): Promise<DiagnosticCheckResult> {
  const start = nowMs();
  if (!WSS_URL) {
    const issue: DiagnosticIssue = {
      checkId: "ws_sim",
      severity: "fail",
      errorType: "CONFIG",
      title: "NEXT_PUBLIC_WSS_URL is not configured",
      cause: "Cannot open simulator WebSocket because NEXT_PUBLIC_WSS_URL is empty.",
      fix: "Set NEXT_PUBLIC_WSS_URL in web-dashboard/.env.local or your deployment environment variables and restart.",
    };
    onLog({
      scope: CHECK_META.ws_sim.scope,
      level: "error",
      message: issue.title,
    });
    return {
      id: "ws_sim",
      title: CHECK_META.ws_sim.title,
      subtitle: CHECK_META.ws_sim.subtitle,
      status: "fail",
      summary: issue.title,
      endpoint: "Unset",
      latencyMs: elapsedMs(start),
      checkedAt: Date.now(),
      metrics: [{ label: "WSS URL", value: "Not configured", tone: "fail" }],
      issues: [issue],
    };
  }
  const sid = generateUuidV4();
  const url = buildWsUrl({ baseUrl: WSS_URL, sid, role: "sim" });
  const endpointLabel = `${WSS_URL}?role=sim&pv=${PROTOCOL_VERSION}`;
  const issues: DiagnosticIssue[] = [];

  onLog({
    scope: CHECK_META.ws_sim.scope,
    level: "info",
    message: `Opening simulator socket → ${endpointLabel}`,
  });

  return new Promise<DiagnosticCheckResult>((resolve) => {
    let settled = false;
    let ws: WebSocket | null = null;
    let overallTimer: ReturnType<typeof setTimeout> | null = null;
    let helloTimer: ReturnType<typeof setTimeout> | null = null;

    let openMs: number | undefined;
    let handshakeMs: number | undefined;
    let usedHelloNudge = false;
    let alertRadius = "—";
    let closeDetail: string | null = null;

    const cleanup = () => {
      if (overallTimer) clearTimeout(overallTimer);
      if (helloTimer) clearTimeout(helloTimer);
      safeCloseWs(ws);
      ws = null;
    };

    const finish = (forcedIssues?: DiagnosticIssue[]) => {
      if (settled) return;
      settled = true;
      cleanup();
      const allIssues = forcedIssues ? [...issues, ...forcedIssues] : issues;
      const status = deriveOverallStatus(allIssues);
      const totalMs = elapsedMs(start);

      resolve({
        id: "ws_sim",
        title: CHECK_META.ws_sim.title,
        subtitle: CHECK_META.ws_sim.subtitle,
        status,
        summary:
          status === "pass"
            ? `Handshake completed in ${handshakeMs ?? totalMs}ms (alertRadius=${alertRadius}).`
            : allIssues[0]?.title ?? "Simulator WebSocket check failed.",
        endpoint: endpointLabel,
        latencyMs: totalMs,
        checkedAt: Date.now(),
        metrics: [
          {
            label: "Open Latency",
            value: openMs !== undefined ? `${openMs} ms` : "—",
            tone: openMs !== undefined ? "ok" : "fail",
          },
          {
            label: "Handshake",
            value: handshakeMs !== undefined ? `${handshakeMs} ms` : "—",
            tone: handshakeMs !== undefined ? "ok" : "fail",
          },
          {
            label: "hello Nudge",
            value: usedHelloNudge ? "Needed (1.5s)" : "Auto connected",
          },
          { label: "Alert Radius", value: alertRadius },
        ],
        issues: allIssues,
        raw: { sid, openMs, handshakeMs, usedHelloNudge, closeDetail },
      });
    };

    try {
      ws = new WebSocket(url);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Could not construct WebSocket";
      finish([
        {
          checkId: "ws_sim",
          severity: "fail",
          errorType: "WS",
          url: endpointLabel,
          title: "Cannot open simulator WebSocket",
          cause: msg,
          fix: "Check NEXT_PUBLIC_WSS_URL format.",
        },
      ]);
      return;
    }

    overallTimer = setTimeout(() => {
      finish([
        {
          checkId: "ws_sim",
          severity: "fail",
          errorType: "WS",
          url: endpointLabel,
          title: "Simulator WebSocket timed out",
          cause: "No connected frame received within 8s.",
          fix: "Verify WSS_URL is running and accepts role=sim with pv=1.",
        },
      ]);
    }, WS_SIM_TIMEOUT_MS);

    ws.onopen = () => {
      openMs = elapsedMs(start);
      helloTimer = setTimeout(() => {
        if (!ws || ws.readyState !== WebSocket.OPEN || handshakeMs !== undefined) {
          return;
        }
        usedHelloNudge = true;
        ws.send(JSON.stringify({ type: "hello" }));
        onLog({
          scope: CHECK_META.ws_sim.scope,
          level: "warn",
          message:
            'No connected frame after 1.5s — sent {"type":"hello"} nudge',
        });
      }, WS_HELLO_NUDGE_MS);
    };

    ws.onmessage = (event) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(event.data));
      } catch {
        return;
      }

      if (isConnectedFrame(parsed) && handshakeMs === undefined) {
        if (helloTimer) {
          clearTimeout(helloTimer);
          helloTimer = null;
        }
        handshakeMs = elapsedMs(start);
        alertRadius = `${parsed.config.alertRadiusM} m`;
        onLog({
          scope: CHECK_META.ws_sim.scope,
          level: "ok",
          message: `Simulator handshake OK (alertRadius=${alertRadius})`,
          latencyMs: handshakeMs,
        });
        finish();
        return;
      }

      if (isErrorFrame(parsed)) {
        issues.push({
          checkId: "ws_sim",
          severity: "fail",
          errorType: "WS",
          url: endpointLabel,
          title: `Simulator error frame: ${parsed.code}`,
          cause: parsed.message,
          fix: "Check backend role=sim handler.",
        });
        onLog({
          scope: CHECK_META.ws_sim.scope,
          level: "error",
          message: `Error frame: ${parsed.code}: ${parsed.message}`,
        });
      }
    };

    ws.onclose = (event) => {
      closeDetail = `code=${event.code}${event.reason ? ` reason=${event.reason}` : ""}`;
      if (settled) return;
      const diag = describeWsCloseCode(event.code, event.reason);
      onLog({
        scope: CHECK_META.ws_sim.scope,
        level: "error",
        message: `Simulator socket closed unexpectedly (${closeDetail})`,
      });
      finish([
        {
          checkId: "ws_sim",
          severity: "fail",
          errorType: "WS",
          url: endpointLabel,
          title: `Simulator socket closed (${event.code})`,
          cause: diag.cause,
          fix: diag.fix,
        },
      ]);
    };
  });
}

// ---------------------------------------------------------------------------
// 7. Voice Clips & Browser Audio API Check
// ---------------------------------------------------------------------------

const AUDIO_PROBES = [
  { key: "hiClip", label: "Hindi clip", url: "/voice/hi/hz_brake_200.mp3" },
  { key: "enClip", label: "English clip", url: "/voice/en/hz_brake_200.mp3" },
  {
    key: "legacyClip",
    label: "Legacy fallback",
    url: "/api/audio/HARD_BRAKE_AHEAD",
  },
] as const;

export async function runAudioCheck(
  onLog: DiagnosticLogger
): Promise<DiagnosticCheckResult> {
  const start = nowMs();
  const issues: DiagnosticIssue[] = [];
  const raw: Record<string, unknown> = {};
  const metrics: DiagnosticMetric[] = [];

  onLog({
    scope: CHECK_META.audio.scope,
    level: "info",
    message: "Checking bundled voice MP3 routes and browser AudioContext",
  });

  const results = await Promise.all(
    AUDIO_PROBES.map(async (probe) => {
      const res = await corsAwareFetch(probe.url);
      if (res.kind === "response") {
        const buf = res.ok
          ? await res.response.arrayBuffer()
          : new ArrayBuffer(0);
        return {
          ...probe,
          kind: "response" as const,
          status: res.status,
          ok: res.ok && buf.byteLength > 0,
          bytes: buf.byteLength,
          contentType: res.contentType,
          latencyMs: res.latencyMs,
        };
      }
      return {
        ...probe,
        kind: res.kind,
        ok: false,
        message: res.message,
        latencyMs: res.latencyMs,
      };
    })
  );

  for (const r of results) {
    raw[r.key] = r;
    if (r.kind === "response") {
      if (r.ok) {
        const isAudio = r.contentType.includes("audio");
        metrics.push({
          label: r.label,
          value: `200 (${formatByteSize(r.bytes)})`,
          tone: isAudio ? "ok" : "warn",
        });
        if (!isAudio) {
          issues.push({
            checkId: "audio",
            severity: "warn",
            errorType: "AUDIO",
            url: r.url,
            title: `${r.label} returned non-audio content-type`,
            cause: `${r.url} responded with "${r.contentType}".`,
            fix: "Ensure the route handler sets Content-Type: audio/mpeg.",
          });
        }
        onLog({
          scope: CHECK_META.audio.scope,
          level: isAudio ? "ok" : "warn",
          message: `GET ${r.url} → 200 (${formatByteSize(r.bytes)}, ${r.contentType})`,
          latencyMs: r.latencyMs,
        });
      } else {
        metrics.push({
          label: r.label,
          value: `HTTP ${r.status}`,
          tone: "fail",
        });
        issues.push({
          checkId: "audio",
          severity: "fail",
          errorType: "AUDIO",
          url: r.url,
          title: `${r.label} unavailable (${r.status})`,
          cause: `GET ${r.url} returned status ${r.status} (${r.bytes} B).`,
          fix: "Confirm shared/assets/audio/*.mp3 exists and Next.js voice/audio route handlers are deployed.",
        });
        onLog({
          scope: CHECK_META.audio.scope,
          level: "error",
          message: `GET ${r.url} → HTTP ${r.status}`,
          latencyMs: r.latencyMs,
        });
      }
    } else {
      metrics.push({ label: r.label, value: "Error", tone: "fail" });
      issues.push({
        checkId: "audio",
        severity: "fail",
        errorType: r.kind === "cors" ? "CORS" : "AUDIO",
        url: r.url,
        title: `${r.label} fetch failed`,
        cause: r.message,
        fix: "Verify the web server is serving local /voice and /api/audio routes.",
      });
      onLog({
        scope: CHECK_META.audio.scope,
        level: "error",
        message: `GET ${r.url} [${r.kind.toUpperCase()}]: ${r.message}`,
      });
    }
  }

  let audioCtxLabel = "Unavailable";
  let audioCtxTone: DiagnosticMetric["tone"] = "warn";
  if (typeof window !== "undefined") {
    const AudioCtxCtor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (AudioCtxCtor) {
      try {
        const ctx = new AudioCtxCtor();
        audioCtxLabel = `Available (${ctx.state})`;
        audioCtxTone = "ok";
        void ctx.close().catch(() => {});
      } catch {
        audioCtxLabel = "Blocked";
        audioCtxTone = "warn";
      }
    }
  }
  metrics.push({
    label: "AudioContext",
    value: audioCtxLabel,
    tone: audioCtxTone,
  });
  raw.audioContext = audioCtxLabel;

  const latencyMs = elapsedMs(start);
  const status = deriveOverallStatus(issues);

  return {
    id: "audio",
    title: CHECK_META.audio.title,
    subtitle: CHECK_META.audio.subtitle,
    status,
    summary:
      status === "pass"
        ? `All 3 audio routes returned valid MP3 payloads · ${audioCtxLabel}.`
        : issues[0]?.title ?? "Audio diagnostics found issues.",
    endpoint: "/voice/* · /api/audio/*",
    latencyMs,
    checkedAt: Date.now(),
    metrics,
    issues,
    raw,
  };
}

export async function runCheckById(
  id: CheckId,
  onLog: DiagnosticLogger
): Promise<DiagnosticCheckResult> {
  switch (id) {
    case "env":
      return runEnvCheck(onLog);
    case "rest":
      return runRestCheck(onLog);
    case "map":
      return runMapCheck(onLog);
    case "ws_control":
      return runWsControlCheck(onLog);
    case "ws_driver":
      return runWsDriverCheck(onLog);
    case "ws_sim":
      return runWsSimCheck(onLog);
    case "audio":
      return runAudioCheck(onLog);
  }
}
