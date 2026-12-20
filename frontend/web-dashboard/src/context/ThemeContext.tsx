"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";

export type WebThemeMode = "light" | "dark";

const STORAGE_KEY = "dk_web_theme";

export interface WebThemeContextValue {
  mode: WebThemeMode;
  setMode: (mode: WebThemeMode) => void;
  toggleTheme: () => void;
}

const FALLBACK_THEME: WebThemeContextValue = {
  mode: "light",
  setMode: () => {},
  toggleTheme: () => {},
};

const ThemeContext = createContext<WebThemeContextValue | null>(null);

function persistTheme(mode: WebThemeMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

export function WebThemeProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [mode, setModeState] = useState<WebThemeMode>("light");

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved === "dark" || saved === "light") {
        setModeState(saved);
      }
    } catch {
      // Fall back to default light mode when localStorage is unavailable
    }
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", mode === "dark");
  }, [mode]);

  const setMode = useCallback((next: WebThemeMode) => {
    setModeState(next);
    persistTheme(next);
  }, []);

  const toggleTheme = useCallback(() => {
    setModeState((prev) => {
      const next: WebThemeMode = prev === "dark" ? "light" : "dark";
      persistTheme(next);
      return next;
    });
  }, []);

  const value = useMemo<WebThemeContextValue>(
    () => ({ mode, setMode, toggleTheme }),
    [mode, setMode, toggleTheme]
  );

  return (
    <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
  );
}

export function useWebTheme(): WebThemeContextValue {
  return useContext(ThemeContext) ?? FALLBACK_THEME;
}
