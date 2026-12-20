"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Copy,
  Globe,
  Loader2,
  Map as MapIcon,
  Moon,
  Radio,
  RefreshCw,
  Server,
  ShieldAlert,
  Sun,
  Terminal,
  Trash2,
  Volume2,
  XCircle,
} from "lucide-react";
import {
  playClipAudio,
  unlockBrowserAudio,
} from "@/components/simulator/audioPlayer";
import { useWebTheme } from "@/context/ThemeContext";
import {
  CHECK_ORDER,
  type CheckId,
  type CheckStatus,
  type DiagnosticCheckResult,
  type DiagnosticErrorType,
  type DiagnosticIssue,
  type DiagnosticLogEntry,
  type LogLevel,
  createPendingChecks,
  runCheckById,
} from "./diagnosticsEngine";

type LogFilter = "all" | "error" | "warn" | "ok";

const CHECK_ICONS: Record<CheckId, typeof Activity> = {
  env: Globe,
  rest: Server,
  map: MapIcon,
  ws_control: Radio,
  ws_driver: Activity,
  ws_sim: Activity,
  audio: Volume2,
};

const MAX_LOGS = 200;

function formatTimeMs(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const ms = String(d.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

function StatusBadge({ status }: { status: CheckStatus }) {
  if (status === "running") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-sky-200 bg-sky-50 px-2.5 py-0.5 text-[11px] font-bold text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/15 dark:text-sky-300">
        <Loader2 className="h-3 w-3 animate-spin" />
        Running
      </span>
    );
  }
  if (status === "pass") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-bold text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300">
        <CheckCircle2 className="h-3 w-3" />
        OK
      </span>
    );
  }
  if (status === "warn") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-[11px] font-bold text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-300">
        <AlertTriangle className="h-3 w-3" />
        Warning
      </span>
    );
  }
  if (status === "fail") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-rose-200 bg-rose-50 px-2.5 py-0.5 text-[11px] font-bold text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/15 dark:text-rose-300">
        <XCircle className="h-3 w-3" />
        Failed
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-400">
      Idle
    </span>
  );
}

function logLevelClass(level: LogLevel): string {
  switch (level) {
    case "ok":
      return "text-emerald-600 dark:text-emerald-400";
    case "warn":
      return "text-amber-600 dark:text-amber-400";
    case "error":
      return "text-rose-600 dark:text-rose-400";
    default:
      return "text-slate-500 dark:text-slate-400";
  }
}

function metricToneClass(tone?: "default" | "ok" | "warn" | "fail"): string {
  switch (tone) {
    case "ok":
      return "text-emerald-700 dark:text-emerald-300";
    case "warn":
      return "text-amber-700 dark:text-amber-300";
    case "fail":
      return "text-rose-700 dark:text-rose-300";
    default:
      return "text-slate-900 dark:text-slate-100";
  }
}

function errorTypeBadgeClass(errorType: DiagnosticErrorType): string {
  switch (errorType) {
    case "CORS":
      return "bg-rose-700 text-white dark:bg-rose-500 dark:text-slate-950";
    case "MAP_RUNTIME":
    case "WEBGL":
      return "bg-fuchsia-700 text-white dark:bg-fuchsia-400 dark:text-slate-950";
    case "HTTP":
    case "NETWORK":
      return "bg-orange-600 text-white dark:bg-orange-400 dark:text-slate-950";
    case "WS":
      return "bg-indigo-600 text-white dark:bg-indigo-400 dark:text-slate-950";
    case "CONFIG":
      return "bg-amber-600 text-white dark:bg-amber-400 dark:text-slate-950";
    case "AUDIO":
      return "bg-sky-700 text-white dark:bg-sky-400 dark:text-slate-950";
  }
}

export default function HealthDiagnosticsView() {
  const { mode, toggleTheme } = useWebTheme();

  const [checks, setChecks] = useState<Record<CheckId, DiagnosticCheckResult>>(
    () => createPendingChecks()
  );
  const [logs, setLogs] = useState<DiagnosticLogEntry[]>([]);
  const [logFilter, setLogFilter] = useState<LogFilter>("all");
  const [isRunningAll, setIsRunningAll] = useState<boolean>(false);
  const [lastRunAt, setLastRunAt] = useState<number | null>(null);
  const [copiedReport, setCopiedReport] = useState<boolean>(false);
  const [copiedLogs, setCopiedLogs] = useState<boolean>(false);

  const mountedRef = useRef<boolean>(true);
  const logSeqRef = useRef<number>(0);

  const appendLog = useCallback(
    (entry: Omit<DiagnosticLogEntry, "id" | "timestamp">) => {
      if (!mountedRef.current) return;
      logSeqRef.current += 1;
      const full: DiagnosticLogEntry = {
        ...entry,
        id: `log-${Date.now()}-${logSeqRef.current}`,
        timestamp: Date.now(),
      };
      setLogs((prev) => [full, ...prev].slice(0, MAX_LOGS));
    },
    []
  );

  const runSingleCheck = useCallback(
    async (id: CheckId) => {
      if (!mountedRef.current) return;
      setChecks((prev) => ({
        ...prev,
        [id]: {
          ...prev[id],
          status: "running",
          summary: "Running live diagnostic probe…",
        },
      }));
      const result = await runCheckById(id, appendLog);
      if (!mountedRef.current) return;
      setChecks((prev) => ({
        ...prev,
        [id]: result,
      }));
    },
    [appendLog]
  );

  const runAllChecks = useCallback(async () => {
    if (!mountedRef.current) return;
    setIsRunningAll(true);
    appendLog({
      scope: "SUITE",
      level: "info",
      message: "Starting full system health check (7 read-only probes)…",
    });

    setChecks((prev) => {
      const next = { ...prev };
      for (const id of CHECK_ORDER) {
        next[id] = {
          ...prev[id],
          status: "running",
          summary: "Running live diagnostic probe…",
        };
      }
      return next;
    });

    await Promise.all(
      CHECK_ORDER.map(async (id) => {
        const result = await runCheckById(id, appendLog);
        if (!mountedRef.current) return;
        setChecks((prev) => ({ ...prev, [id]: result }));
      })
    );

    if (!mountedRef.current) return;
    setLastRunAt(Date.now());
    setIsRunningAll(false);
    appendLog({
      scope: "SUITE",
      level: "info",
      message: "Full health check completed.",
    });
  }, [appendLog]);

  useEffect(() => {
    mountedRef.current = true;
    void runAllChecks();
    return () => {
      mountedRef.current = false;
    };
  }, [runAllChecks]);

  const checkList = useMemo(
    () => CHECK_ORDER.map((id) => checks[id]),
    [checks]
  );

  const counts = useMemo(() => {
    let pass = 0;
    let warn = 0;
    let fail = 0;
    let running = 0;
    for (const c of checkList) {
      if (c.status === "pass") pass += 1;
      else if (c.status === "warn") warn += 1;
      else if (c.status === "fail") fail += 1;
      else if (c.status === "running") running += 1;
    }
    return { pass, warn, fail, running };
  }, [checkList]);

  const allIssues = useMemo<DiagnosticIssue[]>(() => {
    const out: DiagnosticIssue[] = [];
    for (const c of checkList) {
      out.push(...c.issues);
    }
    return out.sort((a, b) =>
      a.severity === b.severity ? 0 : a.severity === "fail" ? -1 : 1
    );
  }, [checkList]);

  const corsErrorCount = useMemo(
    () => allIssues.filter((i) => i.errorType === "CORS").length,
    [allIssues]
  );

  const overallStatus: CheckStatus = isRunningAll
    ? "running"
    : counts.fail > 0
      ? "fail"
      : counts.warn > 0
        ? "warn"
        : counts.pass === CHECK_ORDER.length
          ? "pass"
          : "idle";

  const filteredLogs = useMemo(() => {
    if (logFilter === "all") return logs;
    return logs.filter((entry) => entry.level === logFilter);
  }, [logFilter, logs]);

  const handleCopyReport = useCallback(async () => {
    const report = {
      generatedAt: new Date().toISOString(),
      overallStatus,
      counts,
      issues: allIssues,
      checks,
      logs: logs.slice(0, 100),
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
      setCopiedReport(true);
      setTimeout(() => setCopiedReport(false), 2000);
    } catch {
      appendLog({
        scope: "UI",
        level: "warn",
        message: "Clipboard access denied — could not copy JSON report.",
      });
    }
  }, [allIssues, appendLog, checks, counts, logs, overallStatus]);

  const handleCopyLogs = useCallback(async () => {
    const lines = filteredLogs
      .map(
        (l) =>
          `[${formatTimeMs(l.timestamp)}] [${l.scope}] [${l.level.toUpperCase()}] ${l.message}${l.latencyMs !== undefined ? ` (${l.latencyMs}ms)` : ""}`
      )
      .join("\n");
    try {
      await navigator.clipboard.writeText(lines);
      setCopiedLogs(true);
      setTimeout(() => setCopiedLogs(false), 2000);
    } catch {
      appendLog({
        scope: "UI",
        level: "warn",
        message: "Clipboard access denied — could not copy logs.",
      });
    }
  }, [appendLog, filteredLogs]);

  const handlePlayTestAudio = useCallback(() => {
    unlockBrowserAudio();
    playClipAudio("hz_brake_200", {
      lang: "hi",
      withSynthTone: true,
    });
    appendLog({
      scope: "AUDIO",
      level: "info",
      message: "Played test voice alert: hz_brake_200 (hi) + warning chime",
    });
  }, [appendLog]);

  const bannerStyles =
    overallStatus === "fail"
      ? "border-rose-200 bg-rose-50/90 text-rose-900 dark:border-rose-500/35 dark:bg-rose-950/30 dark:text-rose-100"
      : overallStatus === "warn"
        ? "border-amber-200 bg-amber-50/90 text-amber-900 dark:border-amber-500/35 dark:bg-amber-950/30 dark:text-amber-100"
        : overallStatus === "pass"
          ? "border-emerald-200 bg-emerald-50/90 text-emerald-900 dark:border-emerald-500/35 dark:bg-emerald-950/30 dark:text-emerald-100"
          : "border-sky-200 bg-sky-50/90 text-sky-900 dark:border-sky-500/35 dark:bg-sky-950/30 dark:text-sky-100";

  const wsControlMetric =
    checks.ws_control.metrics.find((m) => m.label === "hb → pong RTT")?.value ??
    "—";
  const redisPingMetric =
    checks.rest.metrics.find((m) => m.label === "Redis Ping")?.value ?? "—";
  const tileRttMetric =
    checks.map.metrics.find((m) => m.label === "Tile Size / RTT")?.value ?? "—";
  const regionMetric =
    checks.env.metrics.find((m) => m.label === "AWS Region")?.value ?? "—";

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 transition-colors duration-200 dark:bg-[#080c14] dark:text-slate-100">
      {/* Header */}
      <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/90 backdrop-blur-md dark:border-slate-800/80 dark:bg-[#0b1120]/90">
        <div className="mx-auto flex w-full max-w-[1360px] flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <img
              src="/logo.png"
              alt="Dhundh Kavach logo"
              className="h-9 w-9 rounded-xl object-cover shadow-sm ring-1 ring-slate-200/80 dark:ring-slate-700/80"
            />
            <div className="flex items-center gap-2">
              <h1 className="text-base font-extrabold tracking-tight text-slate-900 dark:text-slate-50">
                Dhundh Kavach
              </h1>
              <span className="rounded-md border border-slate-200 bg-slate-100 px-2 py-0.5 font-mono text-[11px] font-bold text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-sky-300">
                /health
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void runAllChecks()}
              disabled={isRunningAll}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-1.5 text-xs font-bold text-white shadow-xs transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-sky-500 dark:text-slate-950 dark:hover:bg-sky-400"
            >
              {isRunningAll ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              <span>{isRunningAll ? "Checking…" : "Run All Checks"}</span>
            </button>

            <button
              type="button"
              onClick={() => void handleCopyReport()}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              {copiedReport ? (
                <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              <span>{copiedReport ? "Copied JSON" : "Copy JSON Report"}</span>
            </button>

            <button
              type="button"
              onClick={toggleTheme}
              aria-label={
                mode === "dark" ? "Switch to light theme" : "Switch to dark theme"
              }
              title={
                mode === "dark" ? "Switch to light mode" : "Switch to dark mode"
              }
              className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-700 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-amber-300 dark:hover:bg-slate-800"
            >
              {mode === "dark" ? (
                <Sun className="h-4 w-4" />
              ) : (
                <Moon className="h-4 w-4" />
              )}
            </button>

            <Link
              href="/"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>Control Room</span>
            </Link>
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-[1360px] space-y-6 px-4 py-6 sm:px-6">
        {/* Overall Verdict Banner */}
        <section
          className={`rounded-2xl border p-5 shadow-xs transition-colors ${bannerStyles}`}
        >
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2.5">
                {overallStatus === "fail" ? (
                  <XCircle className="h-6 w-6 text-rose-600 dark:text-rose-400" />
                ) : overallStatus === "warn" ? (
                  <AlertTriangle className="h-6 w-6 text-amber-600 dark:text-amber-400" />
                ) : overallStatus === "pass" ? (
                  <CheckCircle2 className="h-6 w-6 text-emerald-600 dark:text-emerald-400" />
                ) : (
                  <Loader2 className="h-6 w-6 animate-spin text-sky-600 dark:text-sky-400" />
                )}
                <h2 className="text-lg font-extrabold tracking-tight">
                  {overallStatus === "running"
                    ? "Running Live System Diagnostics…"
                    : overallStatus === "pass"
                      ? "All Systems Operational"
                      : overallStatus === "warn"
                        ? "Operational with Warnings"
                        : "Issues Detected — Action Required"}
                </h2>
              </div>
              <p className="flex flex-wrap items-center gap-2 text-xs font-medium opacity-85">
                <span>
                  {counts.pass} Passed · {counts.warn} Warnings · {counts.fail}{" "}
                  Failed
                  {counts.running > 0 ? ` · ${counts.running} Running` : ""}
                  {lastRunAt
                    ? ` · Last checked ${formatTimeMs(lastRunAt)}`
                    : ""}
                </span>
                {corsErrorCount > 0 && (
                  <span className="rounded-full bg-rose-700 px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-white dark:bg-rose-500 dark:text-slate-950">
                    {corsErrorCount} CORS Error{corsErrorCount === 1 ? "" : "s"}
                  </span>
                )}
                <span className="opacity-70">
                  · Includes CORS, asset &amp; live MapLibre runtime checks
                </span>
              </p>
            </div>

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="rounded-xl border border-current/15 bg-white/60 px-3 py-2 dark:bg-slate-900/50">
                <div className="text-[10px] font-bold uppercase tracking-wider opacity-70">
                  WS RTT
                </div>
                <div className="font-mono text-sm font-bold">
                  {wsControlMetric}
                </div>
              </div>
              <div className="rounded-xl border border-current/15 bg-white/60 px-3 py-2 dark:bg-slate-900/50">
                <div className="text-[10px] font-bold uppercase tracking-wider opacity-70">
                  Redis Ping
                </div>
                <div className="font-mono text-sm font-bold">
                  {redisPingMetric}
                </div>
              </div>
              <div className="rounded-xl border border-current/15 bg-white/60 px-3 py-2 dark:bg-slate-900/50">
                <div className="text-[10px] font-bold uppercase tracking-wider opacity-70">
                  Map Tile
                </div>
                <div className="font-mono text-xs font-bold">
                  {tileRttMetric}
                </div>
              </div>
              <div className="rounded-xl border border-current/15 bg-white/60 px-3 py-2 dark:bg-slate-900/50">
                <div className="text-[10px] font-bold uppercase tracking-wider opacity-70">
                  AWS Region
                </div>
                <div className="font-mono text-xs font-bold">{regionMetric}</div>
              </div>
            </div>
          </div>
        </section>

        {/* Issues & Remediation Summary */}
        {allIssues.length > 0 && (
          <section
            aria-label="Detected Issues"
            className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs dark:border-slate-800 dark:bg-[#0f172a]"
          >
            <div className="mb-3 flex items-center gap-2">
              <ShieldAlert className="h-5 w-5 text-rose-600 dark:text-rose-400" />
              <h3 className="text-sm font-extrabold tracking-tight">
                Detected Issues &amp; How to Fix ({allIssues.length})
              </h3>
            </div>
            <div className="space-y-3">
              {allIssues.map((issue, idx) => (
                <div
                  key={`${issue.checkId}-${idx}`}
                  className={`rounded-xl border p-3.5 text-xs ${
                    issue.severity === "fail"
                      ? "border-rose-200 bg-rose-50/70 dark:border-rose-500/30 dark:bg-rose-950/20"
                      : "border-amber-200 bg-amber-50/70 dark:border-amber-500/30 dark:bg-amber-950/20"
                  }`}
                >
                  <div className="mb-1 flex flex-wrap items-center gap-2">
                    <span
                      className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase ${
                        issue.severity === "fail"
                          ? "bg-rose-600 text-white"
                          : "bg-amber-500 text-slate-950"
                      }`}
                    >
                      {issue.severity === "fail" ? "Error" : "Warn"}
                    </span>
                    {issue.errorType && (
                      <span
                        className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase ${errorTypeBadgeClass(issue.errorType)}`}
                      >
                        {issue.errorType}
                      </span>
                    )}
                    <span className="rounded border border-slate-300/70 bg-white/70 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300">
                      {issue.checkId}
                    </span>
                    <span className="font-bold text-slate-900 dark:text-slate-100">
                      {issue.title}
                    </span>
                  </div>
                  {issue.url && (
                    <code className="mt-1.5 block break-all rounded-md border border-slate-200/80 bg-white/80 px-2 py-1 font-mono text-[10px] text-slate-700 dark:border-slate-700/80 dark:bg-slate-950/70 dark:text-slate-300">
                      {issue.url}
                    </code>
                  )}
                  <p className="mt-1 text-slate-700 dark:text-slate-300">
                    <span className="font-semibold">Cause:</span> {issue.cause}
                  </p>
                  <p className="mt-0.5 text-slate-800 dark:text-slate-200">
                    <span className="font-semibold">Fix:</span> {issue.fix}
                  </p>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* 7 Check Cards */}
        <section
          aria-label="Subsystem Checks"
          className="grid grid-cols-1 gap-4 lg:grid-cols-2"
        >
          {checkList.map((check) => {
            const Icon = CHECK_ICONS[check.id];
            return (
              <article
                key={check.id}
                className="flex flex-col rounded-2xl border border-slate-200 bg-white p-5 shadow-xs dark:border-slate-800 dark:bg-[#0f172a]"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5">
                    <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-slate-50 text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-sky-300">
                      <Icon className="h-4 w-4" />
                    </div>
                    <div>
                      <h3 className="text-sm font-extrabold tracking-tight text-slate-900 dark:text-slate-50">
                        {check.title}
                      </h3>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        {check.subtitle}
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {check.latencyMs !== undefined && (
                      <span className="rounded-md bg-slate-100 px-2 py-0.5 font-mono text-[11px] font-semibold text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                        {check.latencyMs} ms
                      </span>
                    )}
                    <StatusBadge status={check.status} />
                  </div>
                </div>

                {check.endpoint && (
                  <div className="mt-3 truncate rounded-lg border border-slate-200/80 bg-slate-50 px-2.5 py-1.5 font-mono text-[11px] text-slate-600 dark:border-slate-800 dark:bg-slate-950/70 dark:text-slate-400">
                    {check.endpoint}
                  </div>
                )}

                <p className="mt-3 text-xs font-medium text-slate-700 dark:text-slate-300">
                  {check.summary}
                </p>

                {check.metrics.length > 0 && (
                  <dl className="mt-3 grid grid-cols-2 gap-2">
                    {check.metrics.map((metric) => (
                      <div
                        key={metric.label}
                        className="rounded-lg border border-slate-100 bg-slate-50/70 px-2.5 py-1.5 dark:border-slate-800/80 dark:bg-slate-900/60"
                      >
                        <dt className="text-[10px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                          {metric.label}
                        </dt>
                        <dd
                          className={`truncate font-mono text-xs font-bold ${metricToneClass(metric.tone)}`}
                          title={metric.value}
                        >
                          {metric.value}
                        </dd>
                      </div>
                    ))}
                  </dl>
                )}

                {check.issues.length > 0 && (
                  <div className="mt-3 space-y-1.5">
                    {check.issues.map((issue, idx) => (
                      <div
                        key={idx}
                        className={`rounded-lg border px-2.5 py-2 text-[11px] ${
                          issue.severity === "fail"
                            ? "border-rose-200 bg-rose-50/70 text-rose-800 dark:border-rose-500/30 dark:bg-rose-950/20 dark:text-rose-200"
                            : "border-amber-200 bg-amber-50/70 text-amber-800 dark:border-amber-500/30 dark:bg-amber-950/20 dark:text-amber-200"
                        }`}
                      >
                        <div className="flex flex-wrap items-center gap-1.5 font-bold">
                          {issue.errorType && (
                            <span
                              className={`rounded px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase ${errorTypeBadgeClass(issue.errorType)}`}
                            >
                              {issue.errorType}
                            </span>
                          )}
                          <span>{issue.title}</span>
                        </div>
                        {issue.url && (
                          <code className="mt-1 block break-all rounded bg-white/70 px-1.5 py-0.5 font-mono text-[10px] text-slate-700 dark:bg-slate-950/70 dark:text-slate-300">
                            {issue.url}
                          </code>
                        )}
                        <div className="mt-0.5 opacity-90">{issue.fix}</div>
                      </div>
                    ))}
                  </div>
                )}

                <div className="mt-auto flex flex-wrap items-center justify-between gap-2 pt-4">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void runSingleCheck(check.id)}
                      disabled={check.status === "running"}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-bold text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      <RefreshCw
                        className={`h-3 w-3 ${check.status === "running" ? "animate-spin" : ""}`}
                      />
                      <span>Retest</span>
                    </button>

                    {check.id === "audio" && (
                      <button
                        type="button"
                        onClick={handlePlayTestAudio}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-[11px] font-bold text-emerald-800 transition hover:bg-emerald-100 dark:border-emerald-500/35 dark:bg-emerald-500/15 dark:text-emerald-300 dark:hover:bg-emerald-500/25"
                      >
                        <Volume2 className="h-3 w-3" />
                        <span>Play Test Alert</span>
                      </button>
                    )}
                  </div>

                  {check.checkedAt && (
                    <span className="font-mono text-[10px] text-slate-400">
                      {formatTimeMs(check.checkedAt)}
                    </span>
                  )}
                </div>

                {check.raw !== undefined && (
                  <details className="mt-3 rounded-lg border border-slate-200/80 bg-slate-50 dark:border-slate-800 dark:bg-slate-950/60">
                    <summary className="cursor-pointer px-2.5 py-1.5 text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                      Raw response JSON
                    </summary>
                    <pre className="max-h-56 overflow-auto border-t border-slate-200/80 p-2.5 font-mono text-[10px] leading-relaxed text-slate-700 dark:border-slate-800 dark:text-slate-300">
                      {JSON.stringify(check.raw, null, 2)}
                    </pre>
                  </details>
                )}
              </article>
            );
          })}
        </section>

        {/* Live Diagnostic Log Console */}
        <section
          aria-label="Diagnostic Logs"
          className="rounded-2xl border border-slate-200 bg-white shadow-xs dark:border-slate-800 dark:bg-[#0f172a]"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5 dark:border-slate-800">
            <div className="flex items-center gap-2">
              <Terminal className="h-4 w-4 text-slate-600 dark:text-sky-400" />
              <h3 className="text-sm font-extrabold tracking-tight">
                Live Diagnostic Logs
              </h3>
              <span className="rounded-full bg-slate-100 px-2 py-0.5 font-mono text-[10px] font-bold text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                {filteredLogs.length}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-100 p-0.5 dark:border-slate-700 dark:bg-slate-900">
                {(
                  [
                    { id: "all", label: "All" },
                    { id: "error", label: "Errors" },
                    { id: "warn", label: "Warnings" },
                    { id: "ok", label: "OK" },
                  ] as const
                ).map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setLogFilter(f.id)}
                    className={`cursor-pointer rounded-md px-2.5 py-1 text-[11px] font-bold transition ${
                      logFilter === f.id
                        ? "bg-white text-slate-900 shadow-xs dark:bg-slate-800 dark:text-slate-100"
                        : "text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>

              <button
                type="button"
                onClick={() => void handleCopyLogs()}
                className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                {copiedLogs ? (
                  <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                <span>{copiedLogs ? "Copied" : "Copy Logs"}</span>
              </button>

              <button
                type="button"
                onClick={() => setLogs([])}
                className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <Trash2 className="h-3 w-3" />
                <span>Clear</span>
              </button>
            </div>
          </div>

          <div className="max-h-96 overflow-y-auto p-4 font-mono text-[11px] leading-relaxed">
            {filteredLogs.length === 0 ? (
              <div className="py-8 text-center text-slate-400">
                No log entries match this filter.
              </div>
            ) : (
              <ul className="space-y-1.5">
                {filteredLogs.map((entry) => (
                  <li
                    key={entry.id}
                    className="rounded-lg border border-slate-100 bg-slate-50/70 px-3 py-1.5 dark:border-slate-800/70 dark:bg-slate-950/60"
                  >
                    <div className="flex flex-wrap items-baseline gap-2">
                      <span className="shrink-0 text-slate-400">
                        {formatTimeMs(entry.timestamp)}
                      </span>
                      <span className="shrink-0 rounded bg-slate-200/80 px-1.5 py-0.5 text-[10px] font-bold text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                        {entry.scope}
                      </span>
                      <span
                        className={`shrink-0 text-[10px] font-bold uppercase ${logLevelClass(entry.level)}`}
                      >
                        {entry.level}
                      </span>
                      <span className="min-w-0 flex-1 break-words text-slate-800 dark:text-slate-200">
                        {entry.message}
                      </span>
                      {entry.latencyMs !== undefined && (
                        <span className="shrink-0 text-[10px] text-slate-400">
                          {entry.latencyMs}ms
                        </span>
                      )}
                    </div>
                    {entry.detail !== undefined && (
                      <details className="mt-1">
                        <summary className="cursor-pointer text-[10px] text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200">
                          Payload
                        </summary>
                        <pre className="mt-1 overflow-x-auto rounded bg-white p-2 text-[10px] text-slate-700 dark:bg-slate-900 dark:text-slate-300">
                          {JSON.stringify(entry.detail, null, 2)}
                        </pre>
                      </details>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
