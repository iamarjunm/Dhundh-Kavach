export type ThemeMode = "light" | "dark";

export interface AppTheme {
  mode: ThemeMode;
  statusBarStyle: "dark" | "light";
  bg: string;
  surface: string;
  surfaceMuted: string;
  border: string;
  borderStrong: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  accent: string;
  accentBg: string;
  brand: string;
  success: string;
  successBg: string;
  successBorder: string;
  successText: string;
  warning: string;
  warningBg: string;
  warningBorder: string;
  warningText: string;
  danger: string;
  dangerBg: string;
  dangerBorder: string;
  dangerText: string;
  startBtnStart: string;
  startBtnEnd: string;
  stopBtnBg: string;
  buttonText: string;
  shadow: string;
  overlayBackdrop: string;
}

export const LIGHT_THEME: AppTheme = {
  mode: "light",
  statusBarStyle: "dark",
  bg: "#F5F6F8",
  surface: "#FFFFFF",
  surfaceMuted: "#EEF1F5",
  border: "#E6EAF0",
  borderStrong: "#CFD6E0",
  textPrimary: "#0B1220",
  textSecondary: "#526075",
  textMuted: "#738299",
  accent: "#059669",
  accentBg: "#ECFDF5",
  brand: "#0F172A",
  success: "#059669",
  successBg: "#ECFDF5",
  successBorder: "#A7F3D0",
  successText: "#065F46",
  warning: "#D97706",
  warningBg: "#FFFBEB",
  warningBorder: "#FDE68A",
  warningText: "#92400E",
  danger: "#DC2626",
  dangerBg: "#FEF2F2",
  dangerBorder: "#FECACA",
  dangerText: "#991B1B",
  startBtnStart: "#059669",
  startBtnEnd: "#047857",
  stopBtnBg: "#DC2626",
  buttonText: "#FFFFFF",
  shadow: "rgba(11, 18, 32, 0.08)",
  overlayBackdrop: "rgba(11, 18, 32, 0.42)",
};

export const DARK_THEME: AppTheme = {
  mode: "dark",
  statusBarStyle: "light",
  bg: "#080B12",
  surface: "#121723",
  surfaceMuted: "#1A2130",
  border: "#202838",
  borderStrong: "#2E3950",
  textPrimary: "#F8FAFC",
  textSecondary: "#9AA7BC",
  textMuted: "#6B7A90",
  accent: "#10B981",
  accentBg: "#062B22",
  brand: "#F8FAFC",
  success: "#10B981",
  successBg: "#062B22",
  successBorder: "#065F46",
  successText: "#6EE7B7",
  warning: "#F59E0B",
  warningBg: "#2E1C06",
  warningBorder: "#92400E",
  warningText: "#FDE68A",
  danger: "#EF4444",
  dangerBg: "#2B0D12",
  dangerBorder: "#991B1B",
  dangerText: "#FCA5A5",
  startBtnStart: "#10B981",
  startBtnEnd: "#059669",
  stopBtnBg: "#DC2626",
  buttonText: "#FFFFFF",
  shadow: "rgba(0, 0, 0, 0.45)",
  overlayBackdrop: "rgba(0, 0, 0, 0.65)",
};

export function getTheme(mode: ThemeMode): AppTheme {
  return mode === "dark" ? DARK_THEME : LIGHT_THEME;
}
