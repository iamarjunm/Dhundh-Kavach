"use client";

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
  DEFAULT_CONTROL_BBOX,
  HAS_EXPLICIT_MAP_STYLE_URL,
  HAS_EXPLICIT_REST_BASE_URL,
  HAS_EXPLICIT_WSS_URL,
  MAP_STYLE_URL,
  REST_BASE_URL,
  WSS_URL,
  getAmazonLocationStyleUrl,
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
const WS_HELLO_NUDGE_MS = 1_500;
const WS_CONTROL_TIMEOUT_MS = 10_000;
const WS_FLEET_WAIT_MS = 4_000;
const WS_DRIVER_TIMEOUT_MS = 10_000;
const WS_SIM_TIMEOUT_MS = 8_000;
const SAMPLE_TILE_COORDS = { z: 11, x: 1464, y: 855 } as const;

const CHECK_META: Record<CheckId, { title: string; subtitle: string; scope: string }> = {
  env: {
    title: "Environment & Browser Config",
    subtitle: "Endpoints, AWS region, protocol flags, and network state",
    scope: "ENV",
  },
  rest: {
    title: "REST API & Redis",
    subtitle: "Read-only checks against /health, /config, and /fog",
    scope: "REST",
  },
  map: {
    title: "Map Proxy & WebGL",
    subtitle: "Amazon Location Service style, vector tile, sprite, and GPU context",
    scope: "MAP",
  },
  ws_control: {
    title: "WebSocket · control",
    subtitle: "Handshake, hb→pong RTT, and subscribe→fleet stream",
    scope: "WS:CONTROL",
  },
  ws_driver: {
    title: "WebSocket · driver",
    subtitle: "Read-only handshake, getConfig, and in-place setLang (no ping/hazard)",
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
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(url) ||
    /^wss?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(url);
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
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return url;
  }
}

function deriveOverallStatus(issues: DiagnosticIssue[]): CheckStatus {
  if (issues.some((i) => i.severity === "fail")) return "fail";
  if (issues.some((i) => i.severity === "warn")) return "warn";
  return "pass";
}

async function fetchWithTimeout(
  url: string,
  timeoutMs = FETCH_TIMEOUT_MS
): Promise<{ response: Response; latencyMs: number }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = nowMs();
  try {
    const response = await fetch(url, {
      method: "GET",
      cache: "no-store",
      signal: controller.signal,
    });
    return { response, latencyMs: elapsedMs(start) };
  } finally {
    clearTimeout(timer);
  }
}

function describeFetchError(err: unknown): string {
  if (err instanceof DOMException && err.name === "AbortError") {
    return `Timed out after ${FETCH_TIMEOUT_MS / 1000}s`;
  }
  if (err instanceof Error) {
    if (/failed to fetch/i.test(err.message)) {
      return "Network or CORS error (Failed to fetch)";
    }
    return err.message;
  }
  return String(err);
}

function describeWsCloseCode(code: number, reason: string): {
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
      cause: "Abnormal socket closure (1006) — usually DNS, TLS, blocked port, offline server, or wrong API Gateway URL/stage.",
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
  if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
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
  const origin = typeof window !== "undefined" ? window.location.origin : "SSR";
  const isHttpsPage = origin.startsWith("https://");
  const isLocalPage =
    typeof window !== "undefined" &&
    (window.location.hostname === "localhost" ||
      window.location.hostname === "127.0.0.1");
  const online = typeof navigator !== "undefined" ? navigator.onLine : true;
  const trimmedApiKey = AMAZON_LOCATION_API_KEY.trim();
  const hasApiKey =
    trimmedApiKey.length > 0 && trimmedApiKey !== "your-amazon-location-api-key";
  const resolvedStyleUrl = getAmazonLocationStyleUrl();

  onLog({
    scope: CHECK_META.env.scope,
    level: "info",
    message: `Inspecting runtime configuration on ${origin}`,
  });

  if (!online) {
    issues.push({
      checkId: "env",
      severity: "fail",
      title: "Browser reports offline",
      cause: "navigator.onLine returned false.",
      fix: "Restore network connectivity and click Run All Checks.",
    });
  }

  if (!HAS_EXPLICIT_WSS_URL) {
    if (isHttpsPage) {
      issues.push({
        checkId: "env",
        severity: "fail",
        title: "NEXT_PUBLIC_WSS_URL is missing on HTTPS page",
        cause: `Falling back to insecure ${WSS_URL}, which browsers block on ${origin} (mixed content).`,
        fix: "Set NEXT_PUBLIC_WSS_URL=wss://{wsApiId}.execute-api.ap-southeast-2.amazonaws.com/v1 in your host env vars (Vercel/Amplify) or web-dashboard/.env.local and rebuild.",
      });
    } else {
      issues.push({
        checkId: "env",
        severity: "warn",
        title: "NEXT_PUBLIC_WSS_URL not explicitly set",
        cause: `Using default local mock endpoint (${WSS_URL}).`,
        fix: isLocalPage
          ? "Fine for local mock-ws testing. Add web-dashboard/.env.local with NEXT_PUBLIC_WSS_URL to connect to live AWS."
          : "Configure NEXT_PUBLIC_WSS_URL in your deployment environment variables and rebuild.",
      });
    }
  }

  if (isAwsExecuteApiUrl(WSS_URL)) {
    try {
      const parsed = new URL(WSS_URL);
      const cleanPath = parsed.pathname.replace(/\/+$/, "");
      if (!cleanPath || cleanPath === "/") {
        issues.push({
          checkId: "env",
          severity: "fail",
          title: "AWS WebSocket URL is missing stage path (/v1)",
          cause: `${WSS_URL} points to execute-api without a stage suffix.`,
          fix: "Append /v1 (e.g. wss://{wsApiId}.execute-api.ap-southeast-2.amazonaws.com/v1).",
        });
      }
    } catch {
      issues.push({
        checkId: "env",
        severity: "fail",
        title: "WSS_URL is not a valid URL",
        cause: `Unable to parse "${WSS_URL}".`,
        fix: "Provide a valid ws:// or wss:// URL in NEXT_PUBLIC_WSS_URL.",
      });
    }
  } else if (isHttpsPage && WSS_URL.startsWith("ws://")) {
    issues.push({
      checkId: "env",
      severity: "fail",
      title: "Insecure ws:// endpoint on HTTPS origin",
      cause: `Modern browsers block ws:// connections from ${origin}.`,
      fix: "Use a TLS wss:// endpoint in NEXT_PUBLIC_WSS_URL.",
    });
  }

  if (!HAS_EXPLICIT_REST_BASE_URL && isAwsExecuteApiUrl(WSS_URL)) {
    issues.push({
      checkId: "env",
      severity: "fail",
      title: "NEXT_PUBLIC_REST_BASE_URL is not set",
      cause: `Auto-deriving REST from AWS WSS targets ${REST_BASE_URL}, but WebSocket API Gateway and HTTP API Gateway have separate API IDs.`,
      fix: "Set NEXT_PUBLIC_REST_BASE_URL=https://{httpApiId}.execute-api.ap-southeast-2.amazonaws.com explicitly and rebuild.",
    });
  }

  if (!HAS_EXPLICIT_MAP_STYLE_URL && !hasApiKey) {
    issues.push({
      checkId: "env",
      severity: "warn",
      title: "NEXT_PUBLIC_MAP_STYLE_URL is not configured",
      cause: "Neither a proxied style URL nor an Amazon Location API key is configured; Live Map will fall back to the offline corridor canvas.",
      fix: "Set NEXT_PUBLIC_MAP_STYLE_URL=https://{httpApiId}.execute-api.ap-southeast-2.amazonaws.com/map/style and rebuild.",
    });
  }

  if (AMAZON_LOCATION_REGION.toLowerCase() === "ap-south-1") {
    issues.push({
      checkId: "env",
      severity: "fail",
      title: "Blocked AWS region configured (ap-south-1)",
      cause: "This AWS account enforces an SCP denying ap-south-1; backend services live in ap-southeast-2.",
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
        value: HAS_EXPLICIT_WSS_URL ? "Explicit" : "Default (localhost)",
        tone: HAS_EXPLICIT_WSS_URL ? "ok" : isHttpsPage ? "fail" : "warn",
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
// 2. REST API & Redis Check (/health, /config, /fog)
// ---------------------------------------------------------------------------

export async function runRestCheck(
  onLog: DiagnosticLogger
): Promise<DiagnosticCheckResult> {
  const start = nowMs();
  const issues: DiagnosticIssue[] = [];
  const isLocalMock = isLocalhostUrl(REST_BASE_URL) && REST_BASE_URL.includes(":8080");

  const healthUrl = `${REST_BASE_URL}/health`;
  const configUrl = `${REST_BASE_URL}/config`;
  const fogUrl = `${REST_BASE_URL}/fog`;

  onLog({
    scope: CHECK_META.rest.scope,
    level: "info",
    message: `Probing REST endpoints on ${REST_BASE_URL} (/health, /config, /fog)`,
  });

  const [healthRes, configRes, fogRes] = await Promise.allSettled([
    fetchWithTimeout(healthUrl),
    fetchWithTimeout(configUrl),
    fetchWithTimeout(fogUrl),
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

  const raw: Record<string, unknown> = {
    restBaseUrl: REST_BASE_URL,
  };

  // /health
  if (healthRes.status === "fulfilled") {
    const { response, latencyMs } = healthRes.value;
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = await response.text().catch(() => null);
    }
    raw.health = { status: response.status, latencyMs, body };

    if (response.status === 200 && isRecord(body)) {
      redisStatus = String(body.redis ?? "unknown");
      redisTone = redisStatus === "up" ? "ok" : "fail";
      if (typeof body.redisMs === "number") redisMs = `${body.redisMs} ms`;
      if (body.version) backendVersion = String(body.version);
      if (body.region) backendRegion = String(body.region);
      onLog({
        scope: CHECK_META.rest.scope,
        level: redisStatus === "up" ? "ok" : "error",
        message: `GET /health → ${response.status} (redis=${redisStatus}${typeof body.redisMs === "number" ? ` ${body.redisMs}ms` : ""})`,
        latencyMs,
        detail: body,
      });
    } else if (response.status === 503 && isRecord(body)) {
      redisStatus = String(body.redis ?? "down");
      redisTone = "fail";
      issues.push({
        checkId: "rest",
        severity: "fail",
        title: "Backend Redis is unreachable (503)",
        cause: `GET /health returned 503: ${redisStatus}.`,
        fix: "Verify Redis / Upstash / ElastiCache connectivity, VPC security groups, and REDIS_URL environment variable on the AWS Lambda.",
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
        title: "Local mock server has no AWS REST routes",
        cause: `GET /health returned HTTP ${response.status} on ${REST_BASE_URL}.`,
        fix: "Expected when running shared/mock-ws-server.js locally. Set NEXT_PUBLIC_REST_BASE_URL to your AWS HTTP API Gateway URL to test live REST & Redis.",
      });
      onLog({
        scope: CHECK_META.rest.scope,
        level: "warn",
        message: `GET /health → HTTP ${response.status} (local mock WS server)`,
        latencyMs,
      });
    } else {
      issues.push({
        checkId: "rest",
        severity: "fail",
        title: `GET /health returned HTTP ${response.status}`,
        cause:
          response.status === 404
            ? "Route /health not found — REST base URL may point to the wrong API Gateway ID or missing stage."
            : `Unexpected status ${response.status} from ${healthUrl}.`,
        fix: "Check NEXT_PUBLIC_REST_BASE_URL matches the deployed HTTP API Gateway URL and verify API Gateway routes in AWS Console.",
      });
      onLog({
        scope: CHECK_META.rest.scope,
        level: "error",
        message: `GET /health → HTTP ${response.status}`,
        latencyMs,
        detail: body,
      });
    }
  } else {
    const reason = describeFetchError(healthRes.reason);
    raw.health = { error: reason };
    if (isLocalMock) {
      issues.push({
        checkId: "rest",
        severity: "warn",
        title: "Local mock WS server does not expose REST /health",
        cause: `${reason} at ${healthUrl}.`,
        fix: "Expected when using localhost:8080 mock WebSocket server. Configure NEXT_PUBLIC_REST_BASE_URL for live AWS REST checks.",
      });
    } else {
      issues.push({
        checkId: "rest",
        severity: "fail",
        title: "Cannot reach backend /health",
        cause: `${reason} while requesting ${healthUrl}.`,
        fix: "Check NEXT_PUBLIC_REST_BASE_URL (must be the HTTP API Gateway ID, not WebSocket ID), CORS headers (access-control-allow-origin: *), and Lambda availability.",
      });
    }
    onLog({
      scope: CHECK_META.rest.scope,
      level: isLocalMock ? "warn" : "error",
      message: `GET /health failed: ${reason}`,
    });
  }

  // /config
  if (configRes.status === "fulfilled") {
    const { response, latencyMs } = configRes.value;
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    raw.config = { status: response.status, latencyMs, body };
    if (response.ok && isRecord(body) && isRecord(body.config)) {
      const cfg = body.config;
      if (typeof cfg.alertRadiusM === "number") alertRadius = `${cfg.alertRadiusM} m`;
      if (typeof cfg.fogMode === "boolean") fogMode = cfg.fogMode ? "ON" : "OFF";
      if (typeof cfg.voiceSet === "string") voiceSet = cfg.voiceSet;
      onLog({
        scope: CHECK_META.rest.scope,
        level: "ok",
        message: `GET /config → ${response.status} (alertRadius=${alertRadius}, fogMode=${fogMode}, voiceSet=${voiceSet})`,
        latencyMs,
      });
    } else if (!isLocalMock) {
      issues.push({
        checkId: "rest",
        severity: "warn",
        title: `GET /config returned HTTP ${response.status}`,
        cause: `Server runtime config endpoint did not return valid JSON config.`,
        fix: "Verify HTTP API Gateway forwards GET /config to httpHandler in backend/src/http.mjs.",
      });
      onLog({
        scope: CHECK_META.rest.scope,
        level: "warn",
        message: `GET /config → HTTP ${response.status}`,
        latencyMs,
      });
    }
  } else {
    const reason = describeFetchError(configRes.reason);
    raw.config = { error: reason };
    if (!isLocalMock) {
      issues.push({
        checkId: "rest",
        severity: "warn",
        title: "GET /config unreachable",
        cause: reason,
        fix: "Confirm /config route and CORS configuration on the HTTP API Gateway.",
      });
    }
    onLog({
      scope: CHECK_META.rest.scope,
      level: "warn",
      message: `GET /config failed: ${reason}`,
    });
  }

  // /fog
  if (fogRes.status === "fulfilled") {
    const { response, latencyMs } = fogRes.value;
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    raw.fog = { status: response.status, latencyMs, body };
    if (response.ok && isRecord(body)) {
      if (typeof body.cells === "number") fogCells = String(body.cells);
      if (typeof body.foggy === "number") foggyCells = String(body.foggy);
      onLog({
        scope: CHECK_META.rest.scope,
        level: "ok",
        message: `GET /fog → ${response.status} (cells=${fogCells}, foggy=${foggyCells})`,
        latencyMs,
      });
    } else if (!isLocalMock) {
      issues.push({
        checkId: "rest",
        severity: "warn",
        title: `GET /fog returned HTTP ${response.status}`,
        cause: "Weather/fog layer endpoint did not respond with 200 OK.",
        fix: "Check CloudWatch logs for GET /fog and Redis activeCells access.",
      });
      onLog({
        scope: CHECK_META.rest.scope,
        level: "warn",
        message: `GET /fog → HTTP ${response.status}`,
        latencyMs,
      });
    }
  } else {
    const reason = describeFetchError(fogRes.reason);
    raw.fog = { error: reason };
    if (!isLocalMock) {
      issues.push({
        checkId: "rest",
        severity: "warn",
        title: "GET /fog unreachable",
        cause: reason,
        fix: "Verify GET /fog route on the HTTP API Gateway (non-critical for warning delivery).",
      });
    }
    onLog({
      scope: CHECK_META.rest.scope,
      level: "warn",
      message: `GET /fog failed: ${reason}`,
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
        ? `Redis ${redisStatus} (${redisMs}) · Region ${backendRegion} · Alert radius ${alertRadius}.`
        : issues[0]?.title ?? "REST diagnostics detected issues.",
    endpoint: REST_BASE_URL,
    latencyMs: totalLatencyMs,
    checkedAt: Date.now(),
    metrics: [
      { label: "Redis", value: redisStatus, tone: redisTone },
      { label: "Redis Ping", value: redisMs },
      { label: "Region", value: backendRegion },
      { label: "Version", value: backendVersion },
      { label: "Alert Radius", value: alertRadius },
      { label: "Fog Mode", value: fogMode },
      { label: "Voice Set", value: voiceSet },
      { label: "Fog Cells", value: `${fogCells} (${foggyCells} foggy)` },
    ],
    issues,
    raw,
  };
}

// ---------------------------------------------------------------------------
// 3. Map Proxy & WebGL Check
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
  const configuredStyleUrl = getAmazonLocationStyleUrl();
  const styleUrl = configuredStyleUrl || `${REST_BASE_URL}/map/style`;
  raw.styleUrl = styleUrl;
  raw.configuredStyleUrl = configuredStyleUrl;

  if (!configuredStyleUrl) {
    issues.push({
      checkId: "map",
      severity: "warn",
      title: "Map style URL not explicitly configured",
      cause: `NEXT_PUBLIC_MAP_STYLE_URL is unset, so Live Map falls back to offline vector canvas (probing ${styleUrl} directly).`,
      fix: "Set NEXT_PUBLIC_MAP_STYLE_URL=https://{httpApiId}.execute-api.ap-southeast-2.amazonaws.com/map/style and rebuild.",
    });
  }

  let styleVersion = "—";
  let sourceCount = "—";
  let layerCount = "—";
  let tileStatus = "—";
  let tileTone: DiagnosticMetric["tone"] = "default";
  let tileSize = "—";
  let tileLatency = "—";
  let spriteStatus = "—";
  let spriteTone: DiagnosticMetric["tone"] = "default";
  let proxyRewriteClean = "—";
  let proxyTone: DiagnosticMetric["tone"] = "default";
  let leakedUrls: string[] = [];
  let firstTileTemplate: string | null = null;
  let spriteBaseUrl: string | null = null;

  onLog({
    scope: CHECK_META.map.scope,
    level: "info",
    message: `Fetching map style descriptor: ${maskUrlHost(styleUrl)}`,
  });

  try {
    const { response, latencyMs } = await fetchWithTimeout(styleUrl);
    if (!response.ok) {
      let errBody: unknown = null;
      try {
        errBody = await response.json();
      } catch {
        errBody = await response.text().catch(() => null);
      }
      raw.style = { status: response.status, latencyMs, body: errBody };
      const detail =
        isRecord(errBody) && typeof errBody.detail === "string"
          ? errBody.detail
          : isRecord(errBody) && typeof errBody.error === "string"
            ? errBody.error
            : `HTTP ${response.status}`;

      issues.push({
        checkId: "map",
        severity: "fail",
        title: `Map style request failed (${response.status})`,
        cause: `${detail} at ${maskUrlHost(styleUrl)}.`,
        fix:
          response.status === 502
            ? "Check Lambda IAM geo:GetMap* permissions and confirm MAP_NAME ('dhundh-kavach-map') exists in ap-southeast-2."
            : "Verify NEXT_PUBLIC_MAP_STYLE_URL points to the HTTP API Gateway /map/style route.",
      });
      onLog({
        scope: CHECK_META.map.scope,
        level: "error",
        message: `GET /map/style → ${response.status} (${detail})`,
        latencyMs,
        detail: errBody,
      });
    } else {
      const styleJson: unknown = await response.json();
      if (!isRecord(styleJson) || styleJson.version !== 8) {
        raw.style = { status: response.status, latencyMs, valid: false };
        issues.push({
          checkId: "map",
          severity: "fail",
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
        styleVersion = `v${String(styleJson.version)}`;
        const sources = isRecord(styleJson.sources) ? styleJson.sources : {};
        const layers = Array.isArray(styleJson.layers) ? styleJson.layers : [];
        sourceCount = String(Object.keys(sources).length);
        layerCount = String(layers.length);

        const isDirectApiKeyMode =
          !MAP_STYLE_URL &&
          styleUrl.includes("maps.geo.") &&
          styleUrl.includes("?key=");

        // Inspect rewritten URLs when running through the backend proxy
        if (typeof styleJson.sprite === "string") {
          spriteBaseUrl = styleJson.sprite;
          if (!isDirectApiKeyMode && /maps\.geo\./i.test(styleJson.sprite)) {
            leakedUrls.push(`sprite: ${styleJson.sprite}`);
          }
        }
        if (
          !isDirectApiKeyMode &&
          typeof styleJson.glyphs === "string" &&
          /maps\.geo\./i.test(styleJson.glyphs)
        ) {
          leakedUrls.push(`glyphs: ${styleJson.glyphs}`);
        }
        for (const [srcName, srcVal] of Object.entries(sources)) {
          if (!isRecord(srcVal)) continue;
          if (Array.isArray(srcVal.tiles)) {
            for (const t of srcVal.tiles) {
              if (typeof t === "string") {
                if (!firstTileTemplate) firstTileTemplate = t;
                if (!isDirectApiKeyMode && /maps\.geo\./i.test(t)) {
                  leakedUrls.push(`source.${srcName}.tiles: ${t}`);
                }
              }
            }
          }
          if (
            !isDirectApiKeyMode &&
            typeof srcVal.url === "string" &&
            /maps\.geo\./i.test(srcVal.url)
          ) {
            leakedUrls.push(`source.${srcName}.url: ${srcVal.url}`);
          }
        }

        if (isDirectApiKeyMode) {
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
            title: "Map style contains unproxied AWS maps.geo URLs",
            cause: `Browser cannot fetch ${leakedUrls[0]} without IAM credentials or an API key.`,
            fix: "Ensure rewriteStyle() in backend/src/map.mjs rewrites sprite, glyphs, and source tiles to the proxy base URL.",
          });
        }

        raw.style = {
          status: response.status,
          latencyMs,
          version: styleJson.version,
          sourceNames: Object.keys(sources),
          layerCount: layers.length,
          leakedUrls,
        };

        onLog({
          scope: CHECK_META.map.scope,
          level: leakedUrls.length === 0 ? "ok" : "error",
          message: `GET /map/style → 200 (${sourceCount} source(s), ${layerCount} layers, proxy=${proxyRewriteClean})`,
          latencyMs,
        });
      }
    }
  } catch (err) {
    const reason = describeFetchError(err);
    raw.style = { error: reason };
    issues.push({
      checkId: "map",
      severity: "fail",
      title: "Cannot reach map style endpoint",
      cause: `${reason} while requesting ${maskUrlHost(styleUrl)}.`,
      fix: "Confirm NEXT_PUBLIC_MAP_STYLE_URL is correct, the HTTP API Gateway is deployed, and CORS allows GET /map/style.",
    });
    onLog({
      scope: CHECK_META.map.scope,
      level: "error",
      message: `GET /map/style failed: ${reason}`,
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

  try {
    const { response, latencyMs } = await fetchWithTimeout(tileUrl);
    tileLatency = `${latencyMs} ms`;
    const contentType = response.headers.get("content-type") || "unknown";
    if (response.ok) {
      const buf = await response.arrayBuffer();
      tileSize = formatByteSize(buf.byteLength);
      if (buf.byteLength > 0) {
        tileStatus = `200 OK`;
        tileTone = "ok";
        onLog({
          scope: CHECK_META.map.scope,
          level: "ok",
          message: `Tile ${SAMPLE_TILE_COORDS.z}/${SAMPLE_TILE_COORDS.x}/${SAMPLE_TILE_COORDS.y} → 200 (${tileSize}, ${contentType})`,
          latencyMs,
        });
      } else {
        tileStatus = "Empty (0 B)";
        tileTone = "fail";
        issues.push({
          checkId: "map",
          severity: "fail",
          title: "Map vector tile returned 0 bytes",
          cause: `${maskUrlHost(tileUrl)} returned HTTP 200 with an empty body.`,
          fix: "Check backend/src/map.mjs base64 encoding (`isBase64Encoded: true`) and GetMapTileCommand response.",
        });
      }
      raw.tile = { status: response.status, latencyMs, bytes: buf.byteLength, contentType };
    } else {
      let errDetail = `HTTP ${response.status}`;
      try {
        const j: unknown = await response.json();
        if (isRecord(j) && typeof j.detail === "string") errDetail = `${response.status}: ${j.detail}`;
      } catch {
        // ignore non-JSON
      }
      tileStatus = `HTTP ${response.status}`;
      tileTone = "fail";
      issues.push({
        checkId: "map",
        severity: "fail",
        title: `Map tile fetch failed (${response.status})`,
        cause: `${errDetail} from ${maskUrlHost(tileUrl)}.`,
        fix: "Verify Lambda IAM policy allows geo:GetMapTile on dhundh-kavach-map and API Gateway serves /map/tiles/{z}/{x}/{y}.",
      });
      raw.tile = { status: response.status, latencyMs, error: errDetail };
      onLog({
        scope: CHECK_META.map.scope,
        level: "error",
        message: `Vector tile failed → ${errDetail}`,
        latencyMs,
      });
    }
  } catch (err) {
    const reason = describeFetchError(err);
    tileStatus = "Failed";
    tileTone = "fail";
    raw.tile = { error: reason };
    issues.push({
      checkId: "map",
      severity: "fail",
      title: "Sample vector tile unreachable",
      cause: reason,
      fix: "Verify /map/tiles/{z}/{x}/{y} route, CORS headers, and Amazon Location Service availability.",
    });
    onLog({
      scope: CHECK_META.map.scope,
      level: "error",
      message: `Vector tile fetch error: ${reason}`,
    });
  }

  // 3d. Sprite metadata probe (if style defined a sprite URL)
  if (spriteBaseUrl) {
    const spriteUrl = spriteBaseUrl.includes("?")
      ? spriteBaseUrl.replace("?", ".json?")
      : `${spriteBaseUrl}.json`;
    try {
      const { response, latencyMs } = await fetchWithTimeout(spriteUrl);
      if (response.ok) {
        const json: unknown = await response.json();
        const iconCount = isRecord(json) ? Object.keys(json).length : 0;
        spriteStatus = `200 (${iconCount} icons)`;
        spriteTone = "ok";
        raw.sprite = { status: response.status, latencyMs, iconCount };
        onLog({
          scope: CHECK_META.map.scope,
          level: "ok",
          message: `Sprite JSON → 200 (${iconCount} icons)`,
          latencyMs,
        });
      } else {
        spriteStatus = `HTTP ${response.status}`;
        spriteTone = "warn";
        issues.push({
          checkId: "map",
          severity: "warn",
          title: `Map sprite returned HTTP ${response.status}`,
          cause: `${maskUrlHost(spriteUrl)} failed to load icons/sprites.`,
          fix: "Check /map/sprites/{file} route and Lambda geo:GetMapSprites permission.",
        });
        raw.sprite = { status: response.status, latencyMs };
        onLog({
          scope: CHECK_META.map.scope,
          level: "warn",
          message: `Sprite JSON → HTTP ${response.status}`,
          latencyMs,
        });
      }
    } catch (err) {
      const reason = describeFetchError(err);
      spriteStatus = "Unreachable";
      spriteTone = "warn";
      raw.sprite = { error: reason };
      onLog({
        scope: CHECK_META.map.scope,
        level: "warn",
        message: `Sprite probe failed: ${reason}`,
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
        ? `Style ${styleVersion} (${layerCount} layers) · Tile ${tileSize} in ${tileLatency} · ${webgl.version}.`
        : issues[0]?.title ?? "Map proxy diagnostics reported issues.",
    endpoint: maskUrlHost(styleUrl),
    latencyMs: totalLatencyMs,
    checkedAt: Date.now(),
    metrics: [
      { label: "WebGL", value: webgl.version, tone: webgl.ok ? "ok" : "fail" },
      { label: "Style", value: styleVersion },
      { label: "Sources / Layers", value: `${sourceCount} / ${layerCount}` },
      { label: "Proxy Rewrite", value: proxyRewriteClean, tone: proxyTone },
      { label: "Sample Tile", value: tileStatus, tone: tileTone },
      { label: "Tile Size / RTT", value: `${tileSize} · ${tileLatency}` },
      { label: "Sprite", value: spriteStatus, tone: spriteTone },
      { label: "Map Name", value: AMAZON_LOCATION_MAP_NAME },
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
            value: pongRttMs !== undefined ? `${pongRttMs} ms` : "—",
            tone: pongRttMs !== undefined ? "ok" : "warn",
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
      const msg = err instanceof Error ? err.message : "Could not construct WebSocket";
      onLog({
        scope: CHECK_META.ws_control.scope,
        level: "error",
        message: `WebSocket error: ${msg}`,
      });
      finish([
        {
          checkId: "ws_control",
          severity: "fail",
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
          message: "No connected frame after 1.5s — sent {\"type\":\"hello\"} nudge",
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
            message: "Sent hb and subscribe (includeSim=true) — awaiting pong & fleet",
          });

          fleetTimer = setTimeout(() => {
            if (settled) return;
            if (pongRttMs === undefined) {
              issues.push({
                checkId: "ws_control",
                severity: "warn",
                title: "Heartbeat pong not received within 4s",
                cause: "Sent {\"type\":\"hb\"} after handshake but no pong arrived before timeout.",
                fix: "Check backend hb route handler and API Gateway latency.",
              });
            }
            if (fleetSummary === "Not received") {
              fleetSummary = "No fleet push (4s)";
              fleetTone = "warn";
              issues.push({
                checkId: "ws_control",
                severity: "warn",
                title: "No fleet snapshot received within 4s",
                cause: "Subscribed to DEFAULT_CONTROL_BBOX, but backend sent no fleet frame.",
                fix: "Verify subscribe route handler on the backend and confirm Redis is up (see REST API check).",
              });
              onLog({
                scope: CHECK_META.ws_control.scope,
                level: "warn",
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
  const sid = generateUuidV4();
  const url = buildWsUrl({ baseUrl: WSS_URL, sid, role: "driver", lang: "hi" });
  const issues: DiagnosticIssue[] = [];

  onLog({
    scope: CHECK_META.ws_driver.scope,
    level: "info",
    message: `Opening read-only driver socket → ${WSS_URL}?role=driver&lang=hi&pv=${PROTOCOL_VERSION}`,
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
        endpoint: `${WSS_URL}?role=driver&lang=hi&pv=${PROTOCOL_VERSION}`,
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
            value: configReceived ? "OK" : "Pending/Missing",
            tone: configReceived ? "ok" : "warn",
          },
          {
            label: "setLang → en",
            value: langChangedOk ? `OK (${langReturned})` : "Pending/Missing",
            tone: langChangedOk ? "ok" : "warn",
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
      const msg = err instanceof Error ? err.message : "Could not construct WebSocket";
      finish([
        {
          checkId: "ws_driver",
          severity: "fail",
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
            severity: "warn",
            title: "getConfig reply timed out",
            cause: "Driver socket connected, but no config frame came back within 10s.",
            fix: "Confirm backend handler supports type=\"getConfig\".",
          });
        }
        if (!langChangedOk) {
          issues.push({
            checkId: "ws_driver",
            severity: "warn",
            title: "setLang reply timed out",
            cause: "Sent setLang(en), but no langChanged frame came back within 10s.",
            fix: "Confirm backend handler supports type=\"setLang\".",
          });
        }
        finish();
        return;
      }
      finish([
        {
          checkId: "ws_driver",
          severity: "fail",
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
          message: "No connected frame after 1.5s — sent {\"type\":\"hello\"} nudge",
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
  const sid = generateUuidV4();
  const url = buildWsUrl({ baseUrl: WSS_URL, sid, role: "sim" });
  const issues: DiagnosticIssue[] = [];

  onLog({
    scope: CHECK_META.ws_sim.scope,
    level: "info",
    message: `Opening simulator socket → ${WSS_URL}?role=sim&pv=${PROTOCOL_VERSION}`,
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
        endpoint: `${WSS_URL}?role=sim&pv=${PROTOCOL_VERSION}`,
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
      const msg = err instanceof Error ? err.message : "Could not construct WebSocket";
      finish([
        {
          checkId: "ws_sim",
          severity: "fail",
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
          message: "No connected frame after 1.5s — sent {\"type\":\"hello\"} nudge",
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
  { key: "legacyClip", label: "Legacy fallback", url: "/api/audio/HARD_BRAKE_AHEAD" },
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

  const results = await Promise.allSettled(
    AUDIO_PROBES.map(async (probe) => {
      const { response, latencyMs } = await fetchWithTimeout(probe.url);
      const contentType = response.headers.get("content-type") || "unknown";
      const buf = response.ok ? await response.arrayBuffer() : new ArrayBuffer(0);
      return {
        ...probe,
        status: response.status,
        ok: response.ok && buf.byteLength > 0,
        bytes: buf.byteLength,
        contentType,
        latencyMs,
      };
    })
  );

  for (let i = 0; i < AUDIO_PROBES.length; i += 1) {
    const probe = AUDIO_PROBES[i];
    const settled = results[i];
    if (settled.status === "fulfilled") {
      const r = settled.value;
      raw[probe.key] = r;
      if (r.ok) {
        const isAudio = r.contentType.includes("audio");
        metrics.push({
          label: probe.label,
          value: `200 (${formatByteSize(r.bytes)})`,
          tone: isAudio ? "ok" : "warn",
        });
        if (!isAudio) {
          issues.push({
            checkId: "audio",
            severity: "warn",
            title: `${probe.label} returned non-audio content-type`,
            cause: `${probe.url} responded with "${r.contentType}".`,
            fix: "Ensure the route handler sets Content-Type: audio/mpeg.",
          });
        }
        onLog({
          scope: CHECK_META.audio.scope,
          level: isAudio ? "ok" : "warn",
          message: `GET ${probe.url} → 200 (${formatByteSize(r.bytes)}, ${r.contentType})`,
          latencyMs: r.latencyMs,
        });
      } else {
        metrics.push({
          label: probe.label,
          value: `HTTP ${r.status}`,
          tone: "fail",
        });
        issues.push({
          checkId: "audio",
          severity: "fail",
          title: `${probe.label} unavailable (${r.status})`,
          cause: `GET ${probe.url} returned status ${r.status} (${r.bytes} B).`,
          fix: "Confirm shared/assets/audio/*.mp3 exists and Next.js voice/audio route handlers are deployed.",
        });
        onLog({
          scope: CHECK_META.audio.scope,
          level: "error",
          message: `GET ${probe.url} → HTTP ${r.status}`,
          latencyMs: r.latencyMs,
        });
      }
    } else {
      const reason = describeFetchError(settled.reason);
      raw[probe.key] = { error: reason };
      metrics.push({ label: probe.label, value: "Error", tone: "fail" });
      issues.push({
        checkId: "audio",
        severity: "fail",
        title: `${probe.label} fetch failed`,
        cause: reason,
        fix: "Verify the web server is serving local /voice and /api/audio routes.",
      });
      onLog({
        scope: CHECK_META.audio.scope,
        level: "error",
        message: `GET ${probe.url} failed: ${reason}`,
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
