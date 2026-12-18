"use client";

import { useState } from "react";
import { LiveMapView } from "@/components/map";
import {
  ComparisonView,
  HighwaySimulator,
  unlockBrowserAudio,
} from "@/components/simulator";
import { useWebSocket } from "@/context/WebSocketContext";

type DashboardTab = "comparison" | "map" | "simulator";

const TABS: { id: DashboardTab; label: string }[] = [
  { id: "comparison", label: "Comparison" },
  { id: "map", label: "Live Map" },
  { id: "simulator", label: "Simulator" },
];

export default function DashboardShell() {
  const {
    controlStatus,
    fleet,
    controlLogs,
    includeSim,
    setIncludeSim,
    updateBbox,
    reconnectControl,
    simStatus,
    lastServerLatencyMs,
    simLogs,
    sendSimTick,
    subscribeSimAlerts,
    reconnectSim,
    audioMuted,
    setAudioMuted,
    playClip,
  } = useWebSocket();

  const [activeTab, setActiveTab] = useState<DashboardTab>("comparison");

  const activeStatus = activeTab === "map" ? controlStatus : simStatus;
  const activeReconnect =
    activeTab === "map" ? reconnectControl : reconnectSim;
  const roleLabel = activeTab === "map" ? "control" : "sim";

  const statusLabel =
    activeStatus === "CONNECTED"
      ? `Connected (${roleLabel})`
      : activeStatus === "CONNECTING" || activeStatus === "RECONNECTING"
        ? "Reconnecting"
        : activeStatus === "ERROR"
          ? "Protocol Error"
          : "Offline";

  const statusDotClass =
    activeStatus === "CONNECTED"
      ? "bg-emerald-500"
      : activeStatus === "CONNECTING" || activeStatus === "RECONNECTING"
        ? "bg-amber-500 animate-pulse"
        : "bg-red-500";

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur">
        <div className="mx-auto flex max-w-[1360px] flex-wrap items-center justify-between gap-4 px-6 py-3">
          {/* Left: Clean Brand */}
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-blue-600 text-xs font-black tracking-wider text-white">
              DK
            </div>
            <h1 className="text-base font-extrabold tracking-tight text-slate-900">
              Dhundh Kavach
            </h1>
          </div>

          {/* Center: Minimal Segmented Control */}
          <nav
            aria-label="Dashboard Views"
            className="flex items-center gap-1 rounded-xl border border-slate-200 bg-slate-100 p-1"
          >
            {TABS.map((tab) => {
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`rounded-lg px-4 py-1.5 text-xs font-bold transition ${
                    isActive
                      ? "bg-white text-blue-700 shadow-xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </nav>

          {/* Right: Audio Toggle & Role WS Status */}
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => {
                if (audioMuted) unlockBrowserAudio();
                setAudioMuted(!audioMuted);
              }}
              className={`rounded-lg border px-3 py-1.5 text-xs font-semibold transition ${
                audioMuted
                  ? "border-red-200 bg-red-50 text-red-700"
                  : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
              }`}
            >
              {audioMuted ? "Muted" : "Sound On"}
            </button>

            <div className="flex items-center gap-2 rounded-full border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700">
              <span className={`h-2 w-2 rounded-full ${statusDotClass}`} />
              <span>{statusLabel}</span>
              {(activeStatus === "OFFLINE" || activeStatus === "ERROR") && (
                <button
                  type="button"
                  onClick={activeReconnect}
                  className="ml-1 rounded bg-blue-600 px-2 py-0.5 text-[11px] font-bold text-white hover:bg-blue-700"
                >
                  Retry
                </button>
              )}
            </div>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1360px] px-6 py-8">
        {activeTab === "comparison" && (
          <ComparisonView
            externalStatus={simStatus}
            lastServerLatencyMs={lastServerLatencyMs}
            externalLogs={simLogs}
            onSendSimTick={sendSimTick}
            onSubscribeSimAlerts={subscribeSimAlerts}
            onPlayClip={playClip}
            onReconnect={reconnectSim}
          />
        )}

        {activeTab === "map" && (
          <LiveMapView
            externalStatus={controlStatus}
            externalFleet={fleet}
            externalLogs={controlLogs}
            includeSim={includeSim}
            onToggleIncludeSim={setIncludeSim}
            onSubscribeBbox={updateBbox}
            onReconnect={reconnectControl}
          />
        )}

        {activeTab === "simulator" && (
          <HighwaySimulator
            externalStatus={simStatus}
            lastServerLatencyMs={lastServerLatencyMs}
            externalLogs={simLogs}
            onSendSimTick={sendSimTick}
            onSubscribeSimAlerts={subscribeSimAlerts}
            onPlayClip={playClip}
            onReconnect={reconnectSim}
          />
        )}
      </main>
    </div>
  );
}
