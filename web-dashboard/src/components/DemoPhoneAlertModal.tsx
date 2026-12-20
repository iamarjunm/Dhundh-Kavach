"use client";

import { useEffect, useState } from "react";
import {
  AlertOctagon,
  CheckCircle2,
  OctagonX,
  Radio,
  Send,
  Smartphone,
  TriangleAlert,
  Volume2,
  X,
  Zap,
} from "lucide-react";
import {
  type DistanceBucket,
  type DriverLanguage,
  type HazardKind,
  type ManualKind,
  getClipCaption,
} from "@dhundh-kavach/shared";
import { unlockBrowserAudio } from "@/components/simulator";
import type {
  DemoPhoneAlertParams,
  DemoPhoneAlertResult,
} from "@/context/WebSocketContext";

export interface DemoPhoneAlertModalProps {
  open: boolean;
  onClose: () => void;
  liveVehicleCount: number;
  onSend: (params: DemoPhoneAlertParams) => Promise<DemoPhoneAlertResult>;
  onPreviewClip?: (clipKey: string, clipUrl?: string) => void;
  /** Language the alert is spoken and written in. */
  driverLang?: DriverLanguage;
}

interface HazardOption {
  id: string;
  label: string;
  description: string;
  kind: HazardKind;
  manualKind?: ManualKind;
  clipFamily: string;
  icon: typeof Zap;
  activeBorder: string;
  activeBg: string;
  iconBg: string;
}

const HAZARD_OPTIONS: HazardOption[] = [
  {
    id: "brake",
    label: "Hard Brake",
    description: "Sudden deceleration ahead",
    kind: "brake",
    clipFamily: "hz_brake",
    icon: Zap,
    activeBorder: "border-amber-500 ring-1 ring-amber-500/30 dark:border-amber-400",
    activeBg: "bg-amber-50/70 dark:bg-amber-500/10",
    iconBg: "bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300",
  },
  {
    id: "accident",
    label: "Accident",
    description: "Major crash on corridor",
    kind: "manual",
    manualKind: "accident",
    clipFamily: "hz_crash",
    icon: AlertOctagon,
    activeBorder: "border-rose-500 ring-1 ring-rose-500/30 dark:border-rose-400",
    activeBg: "bg-rose-50/70 dark:bg-rose-500/10",
    iconBg: "bg-rose-100 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300",
  },
  {
    id: "stopped",
    label: "Stopped Vehicle",
    description: "Stationary vehicle in lane",
    kind: "manual",
    manualKind: "stopped",
    clipFamily: "hz_stopped",
    icon: OctagonX,
    activeBorder: "border-orange-500 ring-1 ring-orange-500/30 dark:border-orange-400",
    activeBg: "bg-orange-50/70 dark:bg-orange-500/10",
    iconBg: "bg-orange-100 text-orange-700 dark:bg-orange-500/20 dark:text-orange-300",
  },
  {
    id: "object",
    label: "Object on Road",
    description: "Debris or obstruction reported",
    kind: "manual",
    manualKind: "object",
    clipFamily: "hz_manual",
    icon: TriangleAlert,
    activeBorder: "border-sky-500 ring-1 ring-sky-500/30 dark:border-sky-400",
    activeBg: "bg-sky-50/70 dark:bg-sky-500/10",
    iconBg: "bg-sky-100 text-sky-700 dark:bg-sky-500/20 dark:text-sky-300",
  },
];

interface DistanceOption {
  value: DistanceBucket;
  label: string;
  urgency: "Critical" | "Warning" | "Advisory";
  badgeClass: string;
  activeClass: string;
}

const DISTANCE_OPTIONS: DistanceOption[] = [
  {
    value: 150,
    label: "150m",
    urgency: "Critical",
    badgeClass: "text-rose-600 dark:text-rose-400",
    activeClass:
      "border-rose-500 bg-rose-50 text-rose-800 ring-1 ring-rose-500/25 dark:border-rose-400 dark:bg-rose-500/15 dark:text-rose-200",
  },
  {
    value: 300,
    label: "300m",
    urgency: "Warning",
    badgeClass: "text-amber-600 dark:text-amber-400",
    activeClass:
      "border-amber-500 bg-amber-50 text-amber-800 ring-1 ring-amber-500/25 dark:border-amber-400 dark:bg-amber-500/15 dark:text-amber-200",
  },
  {
    value: 500,
    label: "500m",
    urgency: "Warning",
    badgeClass: "text-amber-600 dark:text-amber-400",
    activeClass:
      "border-amber-500 bg-amber-50 text-amber-800 ring-1 ring-amber-500/25 dark:border-amber-400 dark:bg-amber-500/15 dark:text-amber-200",
  },
  {
    value: 700,
    label: "700m",
    urgency: "Warning",
    badgeClass: "text-amber-600 dark:text-amber-400",
    activeClass:
      "border-amber-500 bg-amber-50 text-amber-800 ring-1 ring-amber-500/25 dark:border-amber-400 dark:bg-amber-500/15 dark:text-amber-200",
  },
  {
    value: 1000,
    label: "1000m",
    urgency: "Advisory",
    badgeClass: "text-blue-600 dark:text-sky-400",
    activeClass:
      "border-blue-500 bg-blue-50 text-blue-800 ring-1 ring-blue-500/25 dark:border-sky-400 dark:bg-sky-500/15 dark:text-sky-200",
  },
];

export default function DemoPhoneAlertModal({
  open,
  onClose,
  liveVehicleCount,
  onSend,
  onPreviewClip,
  driverLang = "hi",
}: DemoPhoneAlertModalProps) {
  const [selectedId, setSelectedId] = useState<string>("brake");
  const [distanceM, setDistanceM] = useState<DistanceBucket>(300);
  const [sending, setSending] = useState<boolean>(false);
  const [result, setResult] = useState<DemoPhoneAlertResult | null>(null);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, onClose]);

  if (!open) return null;

  const selectedHazard =
    HAZARD_OPTIONS.find((opt) => opt.id === selectedId) ?? HAZARD_OPTIONS[0];
  const clipKey = `${selectedHazard.clipFamily}_${distanceM}`;
  const caption = getClipCaption(clipKey, selectedHazard.manualKind);
  const hasLivePhone = liveVehicleCount > 0;

  const handleSelectHazard = (id: string) => {
    setSelectedId(id);
    setResult(null);
  };

  const handleSelectDistance = (bucket: DistanceBucket) => {
    setDistanceM(bucket);
    setResult(null);
  };

  const handleSend = async () => {
    if (sending) return;
    setSending(true);
    setResult(null);
    try {
      const outcome = await onSend({
        kind: selectedHazard.kind,
        manualKind: selectedHazard.manualKind,
        distanceM,
      });
      setResult(outcome);
    } catch (err) {
      setResult({
        ok: false,
        detail:
          err instanceof Error
            ? err.message
            : "Unexpected error while sending voice alert.",
        targetUsed: hasLivePhone ? "live_phone" : "corridor_default",
        clipKey,
      });
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/55 p-4 backdrop-blur-sm dark:bg-black/70"
      onClick={onClose}
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="demo-phone-alert-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[540px] overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl shadow-slate-900/20 dark:border-slate-800 dark:bg-[#0f172a] dark:shadow-black/60"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-slate-100 px-6 py-4 dark:border-slate-800/90">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-emerald-500 to-blue-600 text-white shadow-sm">
              <Smartphone className="h-5 w-5" />
            </div>
            <div>
              <h2
                id="demo-phone-alert-title"
                className="text-base font-bold tracking-tight text-slate-900 dark:text-slate-50"
              >
                Send Demo Voice Alert
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Dispatches a Protocol v1.2 driver hazard ahead of the corridor anchor
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 dark:text-slate-500 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="space-y-5 px-6 py-5">
          {/* Corridor Anchor Status Chip */}
          <div
            className={`inline-flex w-full items-center gap-2 rounded-xl border px-3.5 py-2 text-xs font-semibold ${
              hasLivePhone
                ? "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300"
                : "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300"
            }`}
          >
            <Radio
              className={`h-3.5 w-3.5 shrink-0 ${
                hasLivePhone
                  ? "text-emerald-600 animate-pulse dark:text-emerald-400"
                  : "text-amber-600 dark:text-amber-400"
              }`}
            />
            <span>
              {hasLivePhone
                ? "Live phone detected in corridor"
                : "No phone online — using Yamuna Expressway corridor"}
            </span>
          </div>

          {/* Hazard Type Grid */}
          <div>
            <p className="mb-2 text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Hazard Type
            </p>
            <div className="grid grid-cols-2 gap-2.5">
              {HAZARD_OPTIONS.map((option) => {
                const Icon = option.icon;
                const isSelected = option.id === selectedId;
                return (
                  <button
                    key={option.id}
                    type="button"
                    onClick={() => handleSelectHazard(option.id)}
                    aria-pressed={isSelected}
                    className={`flex items-start gap-3 rounded-xl border p-3 text-left transition ${
                      isSelected
                        ? `${option.activeBorder} ${option.activeBg}`
                        : "border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50/70 dark:border-slate-800 dark:bg-slate-900/60 dark:hover:border-slate-700 dark:hover:bg-slate-800/70"
                    }`}
                  >
                    <div
                      className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${option.iconBg}`}
                    >
                      <Icon className="h-4 w-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        {option.label}
                      </div>
                      <div className="mt-0.5 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
                        {option.description}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Distance Buckets */}
          <div>
            <p className="mb-2 text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Distance Ahead
            </p>
            <div className="grid grid-cols-5 gap-2">
              {DISTANCE_OPTIONS.map((bucket) => {
                const isSelected = bucket.value === distanceM;
                return (
                  <button
                    key={bucket.value}
                    type="button"
                    onClick={() => handleSelectDistance(bucket.value)}
                    aria-pressed={isSelected}
                    className={`flex flex-col items-center justify-center rounded-xl border px-2 py-2.5 text-center transition ${
                      isSelected
                        ? bucket.activeClass
                        : "border-slate-200 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-50 dark:border-slate-800 dark:bg-slate-900/60 dark:text-slate-300 dark:hover:border-slate-700 dark:hover:bg-slate-800/80"
                    }`}
                  >
                    <span className="text-sm font-bold tabular-nums">
                      {bucket.label}
                    </span>
                    <span
                      className={`mt-0.5 text-[10px] font-semibold ${
                        isSelected ? "" : bucket.badgeClass
                      }`}
                    >
                      {bucket.urgency}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Live Voice Alert Preview Card */}
          <div className="rounded-xl border border-slate-200 bg-slate-50/90 p-4 dark:border-slate-800 dark:bg-slate-950/70">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Volume2 className="h-4 w-4 text-blue-600 dark:text-sky-400" />
                <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Voice Preview
                </span>
                <code className="rounded-md border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300">
                  {clipKey}
                </code>
              </div>

              {onPreviewClip && (
                <button
                  type="button"
                  onClick={() => {
                    unlockBrowserAudio();
                    onPreviewClip(clipKey);
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <Volume2 className="h-3 w-3" />
                  <span>Test Audio</span>
                </button>
              )}
            </div>

            <p className="mt-2.5 text-[15px] font-semibold leading-relaxed text-slate-900 dark:text-slate-50">
              “{driverLang === "en" ? caption.en : caption.hi}”
            </p>
          </div>

          {/* Result Banner */}
          {result && (
            <div
              role="status"
              className={`flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-xs ${
                result.ok
                  ? "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-200"
                  : "border-rose-200 bg-rose-50 text-rose-800 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-200"
              }`}
            >
              {result.ok ? (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
              ) : (
                <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
              )}
              <div className="min-w-0">
                <div className="font-semibold">
                  {result.ok
                    ? "Alert dispatched to corridor"
                    : "Failed to dispatch alert"}
                </div>
                <div className="mt-0.5 break-words opacity-90">
                  {result.detail}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer CTA */}
        <div className="flex items-center justify-end gap-2.5 border-t border-slate-100 bg-slate-50/70 px-6 py-3.5 dark:border-slate-800/90 dark:bg-slate-950/40">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            Close
          </button>
          <button
            type="button"
            onClick={() => void handleSend()}
            disabled={sending}
            className="inline-flex items-center gap-2 rounded-xl bg-gradient-to-r from-emerald-600 to-blue-600 px-4 py-2 text-xs font-bold text-white shadow-sm shadow-emerald-600/20 transition hover:from-emerald-500 hover:to-blue-500 focus:outline-none focus:ring-2 focus:ring-emerald-500/40 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {sending ? (
              <>
                <Radio className="h-3.5 w-3.5 animate-pulse" />
                <span>Sending Alert…</span>
              </>
            ) : (
              <>
                <Send className="h-3.5 w-3.5" />
                <span>Send Voice Alert to Phone</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
