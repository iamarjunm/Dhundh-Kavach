"use client";

export type SignalBarsCount = 0 | 1 | 2 | 3 | 4;

export interface SignalStrengthBarsProps {
  bars: SignalBarsCount;
  size?: "sm" | "md";
  label?: string;
  className?: string;
}

const SIZE_STYLES = {
  sm: {
    width: "w-[3px]",
    gap: "gap-[2px]",
    heights: ["h-1.5", "h-2", "h-2.5", "h-3.5"] as const,
  },
  md: {
    width: "w-[3.5px]",
    gap: "gap-[2.5px]",
    heights: ["h-2", "h-2.5", "h-3.5", "h-4"] as const,
  },
} as const;

const INACTIVE_BAR_COLOR = "bg-slate-300/80 dark:bg-slate-700";

function getActiveBarColor(bars: SignalBarsCount): string {
  if (bars >= 3) return "bg-emerald-500 dark:bg-emerald-400";
  if (bars === 2) return "bg-amber-500 dark:bg-amber-400";
  if (bars === 1) return "bg-rose-500 dark:bg-rose-400";
  return INACTIVE_BAR_COLOR;
}

export function SignalStrengthBars({
  bars,
  size = "sm",
  label,
  className = "",
}: SignalStrengthBarsProps) {
  const styles = SIZE_STYLES[size];
  const activeColor = getActiveBarColor(bars);
  const ariaLabel = label ?? `Signal strength: ${bars} of 4 bars`;

  return (
    <span
      role="img"
      aria-label={ariaLabel}
      className={`inline-flex items-end shrink-0 ${styles.gap}${className ? ` ${className}` : ""}`}
    >
      {styles.heights.map((heightClass, idx) => {
        const isActive = idx < bars;
        return (
          <span
            key={idx}
            aria-hidden="true"
            className={`${styles.width} ${heightClass} rounded-full transition-colors ${
              isActive ? activeColor : INACTIVE_BAR_COLOR
            }`}
          />
        );
      })}
    </span>
  );
}

export default SignalStrengthBars;
