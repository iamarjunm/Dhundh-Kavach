"use client";

import { useCallback, useState } from "react";
import {
  Gauge,
  Map as MapIcon,
  Moon,
  Smartphone,
  Sun,
  Volume2,
  VolumeX,
} from "lucide-react";
import DemoPhoneAlertModal from "@/components/DemoPhoneAlertModal";
import SignalStrengthBars from "@/components/SignalStrengthBars";
import { LiveMapView } from "@/components/map";
import {
  HighwaySimulator,
  unlockBrowserAudio,
} from "@/components/simulator";
import { useWebTheme } from "@/context/ThemeContext";
import { useWebSocket } from "@/context/WebSocketContext";

type DashboardTab = "map" | "simulator";

const TABS: {
  id: DashboardTab;
  label: string;
  icon: typeof MapIcon;
}[] = [
  { id: "map", label: "Live Map", icon: MapIcon },
  { id: "simulator", label: "Simulator", icon: Gauge },
];

export default function DashboardShell() {
  const {
    controlStatus,
    fleet,
    lastFleetReceivedAt,
    fleetAgeSec,
    controlTelemetryHealth,
    controlSignalBars,
    controlLogs,
    includeSim,
    driverLang,
    setDriverLang,
    setIncludeSim,
    updateBbox,
    reconnectControl,
    simStatus,
    simSignalBars,
    lastServerLatencyMs,
    simLogs,
    sendSimTick,
    subscribeSimAlerts,
    reconnectSim,
    sendDemoPhoneAlert,
    audioMuted,
    setAudioMuted,
    playClip,
  } = useWebSocket();

  const { mode, toggleTheme } = useWebTheme();

  const [activeTab, setActiveTab] = useState<DashboardTab>("map");
  const [demoModalOpen, setDemoModalOpen] = useState<boolean>(false);
  const noopPlayClip = useCallback(() => {}, []);

  const isMapTab = activeTab === "map";
  const activeStatus = isMapTab ? controlStatus : simStatus;
  const activeSignalBars = isMapTab ? controlSignalBars : simSignalBars;
  const activeReconnect = isMapTab ? reconnectControl : reconnectSim;
  const roleLabel = isMapTab ? "control" : "sim";
  const liveVehicleCount = fleet?.vehicles?.length ?? 0;

  const isConnected = activeStatus === "CONNECTED";
  const isReconnecting =
    activeStatus === "CONNECTING" || activeStatus === "RECONNECTING";
  const isControlStale =
    isMapTab &&
    controlStatus === "CONNECTED" &&
    controlTelemetryHealth === "stale";

  const statusLabel = isControlStale
    ? "Stale · control"
    : isConnected
      ? `Live · ${roleLabel}`
      : isReconnecting
        ? "Reconnecting"
        : activeStatus === "ERROR"
          ? "Error"
          : "Offline";

  const statusPillClass =
    isControlStale || isReconnecting
      ? "border-amber-200 bg-amber-50/80 text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300"
      : isConnected
        ? "border-emerald-200 bg-emerald-50/80 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300"
        : "border-rose-200 bg-rose-50/80 text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300";

  return (
    <div
      className={
        isMapTab
          ? "flex h-screen flex-col overflow-hidden bg-slate-50 text-slate-900 transition-colors duration-200 dark:bg-[#080c14] dark:text-slate-100"
          : "flex min-h-screen flex-col bg-slate-50 text-slate-900 transition-colors duration-200 dark:bg-[#080c14] dark:text-slate-100"
      }
    >
      <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/90 backdrop-blur-md dark:border-slate-800/80 dark:bg-[#0b1120]/90">
        <div
          className={
            isMapTab
              ? "flex w-full flex-wrap items-center justify-between gap-3 px-4 py-2.5 sm:px-5"
              : "mx-auto flex w-full max-w-[1360px] flex-wrap items-center justify-between gap-3 px-6 py-3"
          }
        >
          {/* Left: Brand */}
          <div className="flex items-center gap-2.5">
            <img
              src="/logo.png"
              alt="Dhundh Kavach logo"
              className="h-9 w-9 rounded-xl object-cover shadow-sm ring-1 ring-slate-200/80 dark:ring-slate-700/80"
            />
            <h1 className="text-base font-extrabold tracking-tight text-slate-900 dark:text-slate-50">
              Dhundh Kavach
            </h1>
          </div>

          {/* Center: 2-Tab Segmented Control */}
          <nav
            aria-label="Dashboard Views"
            className="flex items-center gap-1 rounded-xl border border-slate-200 bg-slate-100/90 p-1 dark:border-slate-800 dark:bg-slate-900/90"
          >
            {TABS.map((tab) => {
              const Icon = tab.icon;
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-bold transition ${
                    isActive
                      ? "bg-white text-blue-700 shadow-xs dark:bg-slate-800 dark:text-sky-300 dark:shadow-none dark:ring-1 dark:ring-slate-700/80"
                      : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </nav>

          {/* Right: Actions & Status */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setDemoModalOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-bold text-emerald-800 transition hover:border-emerald-300 hover:bg-emerald-100 dark:border-emerald-500/35 dark:bg-emerald-500/15 dark:text-emerald-300 dark:hover:bg-emerald-500/25"
            >
              <Smartphone className="h-3.5 w-3.5" />
              <span className="whitespace-nowrap">Alert Phone</span>
              {liveVehicleCount > 0 && (
                <span
                  className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse dark:bg-emerald-400"
                  aria-hidden="true"
                />
              )}
            </button>

            <button
              type="button"
              onClick={() => {
                if (audioMuted) unlockBrowserAudio();
                setAudioMuted(!audioMuted);
              }}
              aria-label={audioMuted ? "Unmute alert audio" : "Mute alert audio"}
              title={audioMuted ? "Sound off — click to unmute" : "Sound on — click to mute"}
              className={`flex h-8 w-8 items-center justify-center rounded-lg border transition ${
                audioMuted
                  ? "border-rose-200 bg-rose-50 text-rose-600 hover:bg-rose-100 dark:border-rose-500/30 dark:bg-rose-500/15 dark:text-rose-400 dark:hover:bg-rose-500/25"
                  : "border-slate-200 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
              }`}
            >
              {audioMuted ? (
                <VolumeX className="h-4 w-4" />
              ) : (
                <Volume2 className="h-4 w-4" />
              )}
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
              className="flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-700 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-amber-300 dark:hover:bg-slate-800"
            >
              {mode === "dark" ? (
                <Sun className="h-4 w-4" />
              ) : (
                <Moon className="h-4 w-4" />
              )}
            </button>

            <div
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1.5 text-[11px] font-semibold ${statusPillClass}`}
            >
              <SignalStrengthBars
                bars={activeSignalBars}
                size="sm"
                label={statusLabel}
              />
              <span className="whitespace-nowrap">{statusLabel}</span>
              {(activeStatus === "OFFLINE" || activeStatus === "ERROR") && (
                <button
                  type="button"
                  onClick={activeReconnect}
                  className="ml-0.5 rounded-full bg-rose-600 px-2 py-0.5 text-[10px] font-bold text-white transition hover:bg-rose-700 dark:bg-rose-500 dark:hover:bg-rose-400"
                >
                  Retry
                </button>
              )}
            </div>
          </div>
        </div>
      </header>

      <main className="flex min-h-0 flex-1 flex-col">
        {isMapTab && (
          <div className="relative min-h-0 w-full flex-1 overflow-hidden">
            <LiveMapView
              externalStatus={controlStatus}
              externalFleet={fleet}
              externalLogs={controlLogs}
              lastFleetReceivedAt={lastFleetReceivedAt}
              fleetAgeSec={fleetAgeSec}
              telemetryHealth={controlTelemetryHealth}
              signalBars={controlSignalBars}
              includeSim={includeSim}
              onToggleIncludeSim={setIncludeSim}
              onSubscribeBbox={updateBbox}
              onReconnect={reconnectControl}
            />
          </div>
        )}

        <div
          className={
            activeTab === "simulator"
              ? "mx-auto w-full max-w-[1360px] px-6 py-8"
              : "hidden"
          }
        >
          <HighwaySimulator
            externalStatus={simStatus}
            lastServerLatencyMs={lastServerLatencyMs}
            externalLogs={simLogs}
            onSendSimTick={sendSimTick}
            onSubscribeSimAlerts={subscribeSimAlerts}
            onPlayClip={activeTab === "simulator" ? playClip : noopPlayClip}
            onReconnect={reconnectSim}
            driverLang={driverLang}
            onDriverLangChange={setDriverLang}
          />
        </div>
      </main>

      <DemoPhoneAlertModal
        open={demoModalOpen}
        onClose={() => setDemoModalOpen(false)}
        liveVehicleCount={liveVehicleCount}
        onSend={sendDemoPhoneAlert}
        onPreviewClip={playClip}
        driverLang={driverLang}
      />
    </div>
  );
}
