"use client";

import { useEffect, useState } from "react";
import DashboardShell from "@/components/DashboardShell";
import { WebThemeProvider } from "@/context/ThemeContext";
import { WebSocketProvider } from "@/context/WebSocketContext";

export default function HomePage() {
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  if (!mounted) {
    return (
      <div
        className="min-h-screen bg-slate-50 dark:bg-[#080c14]"
        aria-busy="true"
      />
    );
  }

  return (
    <WebThemeProvider>
      <WebSocketProvider>
        <DashboardShell />
      </WebSocketProvider>
    </WebThemeProvider>
  );
}
