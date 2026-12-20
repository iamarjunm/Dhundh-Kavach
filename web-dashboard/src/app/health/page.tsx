"use client";

import { useEffect, useState } from "react";
import HealthDiagnosticsView from "@/components/health/HealthDiagnosticsView";
import { WebThemeProvider } from "@/context/ThemeContext";

export default function HealthPage() {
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
      <HealthDiagnosticsView />
    </WebThemeProvider>
  );
}
