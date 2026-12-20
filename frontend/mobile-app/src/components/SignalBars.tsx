import React from "react";
import { StyleSheet, View } from "react-native";
import type { AppTheme } from "../theme/theme";

export type SignalBarCount = 0 | 1 | 2 | 3 | 4;

export interface SignalBarsProps {
  bars: SignalBarCount;
  size?: "sm" | "md";
  activeColor?: string;
  inactiveColor?: string;
  theme: AppTheme;
  accessibilityLabel?: string;
}

const SIZE_SPECS = {
  sm: {
    heights: [5, 8, 11, 14] as const,
    width: 3,
    gap: 2,
  },
  md: {
    heights: [7, 11, 15, 19] as const,
    width: 3.5,
    gap: 2.5,
  },
};

export function getSignalBarColor(
  bars: SignalBarCount,
  theme: AppTheme
): string {
  if (bars >= 3) return theme.success;
  if (bars === 2) return theme.warning;
  if (bars === 1) return theme.danger;
  return theme.textMuted;
}

export function SignalBars({
  bars,
  size = "sm",
  activeColor,
  inactiveColor,
  theme,
  accessibilityLabel,
}: SignalBarsProps): React.JSX.Element {
  const spec = SIZE_SPECS[size];
  const resolvedActive = activeColor ?? getSignalBarColor(bars, theme);
  const resolvedInactive = inactiveColor ?? theme.borderStrong;

  return (
    <View
      style={[styles.container, { gap: spec.gap }]}
      accessible={Boolean(accessibilityLabel)}
      accessibilityRole={accessibilityLabel ? "image" : undefined}
      accessibilityLabel={accessibilityLabel}
    >
      {spec.heights.map((height, index) => {
        const isActive = index < bars;
        return (
          <View
            key={height}
            style={{
              width: spec.width,
              height,
              borderRadius: 1.5,
              backgroundColor: isActive ? resolvedActive : resolvedInactive,
            }}
          />
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: "row",
    alignItems: "flex-end",
  },
});
