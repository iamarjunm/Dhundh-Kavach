import React, { useEffect, useMemo, useState } from "react";
import {
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { HazardKind, HazardSnapshotItem } from "@dhundh-kavach/shared";
import { usePreferences } from "../context/PreferencesContext";
import type { TranslationStrings, UiLanguage } from "../i18n/translations";
import type { BackgroundLocationState } from "../services/backgroundLocationService";
import type { AppTheme } from "../theme/theme";

type IoniconName = React.ComponentProps<typeof Ionicons>["name"];

export interface RoadAheadModalProps {
  visible: boolean;
  onClose: () => void;
  serviceState: BackgroundLocationState;
}

interface HazardVisualMeta {
  color: string;
  glow: string;
  icon: IoniconName;
}

function triggerSelectionHaptic(): void {
  try {
    void Haptics.selectionAsync().catch(() => {});
  } catch {
    // Ignore on unsupported web/runtime environments
  }
}

function computeBearingDeg(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const toDeg = (rad: number) => (rad * 180) / Math.PI;
  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const dLambda = toRad(lon2 - lon1);
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x =
    Math.cos(phi1) * Math.sin(phi2) -
    Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  return ((toDeg(Math.atan2(y, x)) % 360) + 360) % 360;
}

function getHazardVisual(hz: HazardSnapshotItem): HazardVisualMeta {
  const byKind: Record<HazardKind, HazardVisualMeta> = {
    crash: {
      color: "#EF4444",
      glow: "rgba(239, 68, 68, 0.28)",
      icon: "alert",
    },
    stopped: {
      color: "#F59E0B",
      glow: "rgba(245, 158, 11, 0.28)",
      icon: "hand-left",
    },
    brake: {
      color: "#F97316",
      glow: "rgba(249, 115, 22, 0.28)",
      icon: "warning",
    },
    manual: {
      color: "#3B82F6",
      glow: "rgba(59, 130, 246, 0.28)",
      icon:
        hz.manualKind === "fog"
          ? "cloud"
          : hz.manualKind === "accident"
            ? "alert"
            : hz.manualKind === "stopped"
              ? "hand-left"
              : "alert-circle",
    },
  };
  return byKind[hz.kind];
}

function getHazardLabel(
  hz: HazardSnapshotItem,
  t: TranslationStrings,
  uiLang: UiLanguage
): string {
  if (hz.kind === "crash") return t.hazards.accident;
  if (hz.kind === "stopped") return t.hazards.stoppedVehicle;
  if (hz.kind === "brake") {
    return uiLang === "hi" ? "अचानक ब्रेक" : "Hard Brake";
  }
  if (hz.manualKind === "accident") return t.hazards.accident;
  if (hz.manualKind === "stopped") return t.hazards.stoppedVehicle;
  if (hz.manualKind === "fog") return t.hazards.thickFog;
  return t.hazards.roadObject;
}

export function RoadAheadModal({
  visible,
  onClose,
  serviceState,
}: RoadAheadModalProps): React.JSX.Element {
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const { theme, uiLang, t } = usePreferences();
  const isDark = theme.mode === "dark";

  const radarSize = Math.round(
    Math.max(220, Math.min(width - 48, height * 0.44, 320))
  );
  const styles = useMemo(
    () => createStyles(theme, radarSize),
    [theme, radarSize]
  );

  const sortedHazards = useMemo(
    () =>
      [...serviceState.hazards].sort((a, b) => a.distanceM - b.distanceM),
    [serviceState.hazards]
  );

  const [selectedHazardId, setSelectedHazardId] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) {
      setSelectedHazardId(null);
      return;
    }
    if (sortedHazards.length === 0) {
      setSelectedHazardId(null);
      return;
    }
    setSelectedHazardId((prev) => {
      if (prev && sortedHazards.some((h) => h.hazardId === prev)) {
        return prev;
      }
      return sortedHazards[0].hazardId;
    });
  }, [visible, sortedHazards]);

  const maxRangeM = Math.max(serviceState.config.alertRadiusM || 1000, 500);
  const halfRangeM = Math.round(maxRangeM * 0.5);
  const driverHeading = serviceState.telemetry.heading;
  const headingKnown = driverHeading !== null;
  const headingOffset = driverHeading ?? 0;
  const fovHalfDeg = Math.min(
    Math.max(serviceState.config.headingToleranceDeg || 35, 15),
    65
  );
  const fovScaleX = Math.tan((fovHalfDeg * Math.PI) / 180);
  const fovDiamondSide = radarSize * 0.85;
  const fovDiamondMarginTop =
    radarSize / 2 - (fovDiamondSide * (1 + Math.SQRT2)) / 2;

  const selectedHazard = useMemo(
    () =>
      sortedHazards.find((h) => h.hazardId === selectedHazardId) ??
      sortedHazards[0] ??
      null,
    [sortedHazards, selectedHazardId]
  );

  const plottedHazards = useMemo(() => {
    const center = radarSize / 2;
    const maxPx = center;
    return sortedHazards.map((hz) => {
      const trueBearing = computeBearingDeg(
        serviceState.telemetry.lat,
        serviceState.telemetry.lon,
        hz.lat,
        hz.lon
      );
      const relativeBearing = ((trueBearing - headingOffset) % 360 + 360) % 360;
      const rad = (relativeBearing * Math.PI) / 180;
      const normDist = Math.min(Math.max(hz.distanceM / maxRangeM, 0.12), 0.92);
      const distPx = normDist * maxPx;
      const x = center + Math.sin(rad) * distPx;
      const y = center - Math.cos(rad) * distPx;
      return { hazard: hz, x, y, visual: getHazardVisual(hz) };
    });
  }, [
    sortedHazards,
    radarSize,
    serviceState.telemetry.lat,
    serviceState.telemetry.lon,
    headingOffset,
    maxRangeM,
  ]);

  const handleSelectHazard = (hazardId: string) => {
    triggerSelectionHaptic();
    setSelectedHazardId(hazardId);
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      transparent
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View style={styles.modalRoot}>
        <Pressable
          style={styles.backdrop}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel={t.radar.close}
        />

        <View
          style={[
            styles.sheet,
            { paddingBottom: Math.max(insets.bottom + 14, 22) },
          ]}
        >
          {/* Grab Handle */}
          <View style={styles.handleRow}>
            <View style={styles.handleBar} />
          </View>

          {/* Header */}
          <View style={styles.header}>
            <View style={styles.headerLeft}>
              <Text style={styles.title} numberOfLines={1}>
                {t.radar.title}
              </Text>
              <View style={styles.countPill}>
                <Ionicons name="car-outline" size={13} color={theme.accent} />
                <Text style={styles.countPillText}>
                  {serviceState.vehiclesAhead} {t.radar.vehiclesAheadPill}
                </Text>
              </View>
            </View>

            <Pressable
              onPress={onClose}
              style={({ pressed }) => [
                styles.closeButton,
                pressed && styles.pressed,
              ]}
              accessibilityRole="button"
              accessibilityLabel={t.radar.close}
              hitSlop={8}
            >
              <Ionicons name="close" size={20} color={theme.textPrimary} />
            </Pressable>
          </View>

          {/* Protocol v1.1 Privacy Guarantee Strip */}
          <View style={styles.privacyStrip}>
            <Ionicons
              name="shield-checkmark-outline"
              size={16}
              color={theme.accent}
              style={styles.privacyIcon}
            />
            <Text style={styles.privacyText}>{t.radar.privacyNote}</Text>
          </View>

          {/* Polar Distance Radar */}
          <View style={styles.radarContainer}>
            <View style={styles.radarCircle}>
              {/* Subtle Inner 25% & 75% Guide Rings */}
              <View
                style={[
                  styles.radarRing,
                  {
                    width: radarSize * 0.75,
                    height: radarSize * 0.75,
                    borderRadius: radarSize * 0.375,
                    borderColor: isDark
                      ? "rgba(148, 163, 184, 0.12)"
                      : "rgba(15, 23, 42, 0.08)",
                  },
                ]}
              />
              {/* 50% Distance Ring */}
              <View
                style={[
                  styles.radarRing,
                  {
                    width: radarSize * 0.5,
                    height: radarSize * 0.5,
                    borderRadius: radarSize * 0.25,
                    borderColor: isDark
                      ? "rgba(16, 185, 129, 0.26)"
                      : "rgba(5, 150, 105, 0.22)",
                  },
                ]}
              />
              {/* 25% Distance Ring */}
              <View
                style={[
                  styles.radarRing,
                  {
                    width: radarSize * 0.25,
                    height: radarSize * 0.25,
                    borderRadius: radarSize * 0.125,
                    borderColor: isDark
                      ? "rgba(148, 163, 184, 0.14)"
                      : "rgba(15, 23, 42, 0.09)",
                  },
                ]}
              />

              {/* Crosshair Axes */}
              <View style={styles.axisVertical} />
              <View style={styles.axisHorizontal} />

              {/* Forward FOV Cone Boundary Lines & Soft Glow */}
              <View
                pointerEvents="none"
                style={[
                  styles.fovLineRotator,
                  { transform: [{ rotate: `${-fovHalfDeg}deg` }] },
                ]}
              >
                <View style={styles.fovLineHalf} />
              </View>
              <View
                pointerEvents="none"
                style={[
                  styles.fovLineRotator,
                  { transform: [{ rotate: `${fovHalfDeg}deg` }] },
                ]}
              >
                <View style={styles.fovLineHalf} />
              </View>
              <View pointerEvents="none" style={styles.fovConeFillWrap}>
                <View
                  style={[
                    styles.fovConeFill,
                    {
                      width: fovDiamondSide,
                      height: fovDiamondSide,
                      marginTop: fovDiamondMarginTop,
                      transform: [{ scaleX: fovScaleX }, { rotate: "45deg" }],
                    },
                  ]}
                />
              </View>

              {/* Ahead Axis Pill */}
              <View style={styles.aheadBadge}>
                <Text style={styles.aheadBadgeText}>{t.radar.aheadLabel}</Text>
              </View>

              {/* Range Ring Labels */}
              <Text style={styles.outerRangeLabel}>
                {Math.round(maxRangeM)}
                {t.driving.metersUnit}
              </Text>
              <Text style={styles.midRangeLabel}>
                {halfRangeM}
                {t.driving.metersUnit}
              </Text>

              {/* Driver Center Chevron Badge */}
              <View style={styles.driverAnchor}>
                <View style={styles.driverHalo} />
                <View style={styles.driverCore}>
                  <Ionicons name="arrow-up" size={14} color="#FFFFFF" />
                </View>
                <Text style={styles.driverYouLabel}>{t.radar.you}</Text>
              </View>

              {/* Real Hazard Pins (100% Protocol v1.1 — no fake vehicle pins) */}
              {plottedHazards.map(({ hazard, x, y, visual }) => {
                const isSelected = selectedHazard?.hazardId === hazard.hazardId;
                return (
                  <Pressable
                    key={hazard.hazardId}
                    onPress={() => handleSelectHazard(hazard.hazardId)}
                    hitSlop={8}
                    style={[
                      styles.hazardPinSlot,
                      {
                        left: x - 34,
                        top: y - 16,
                        zIndex: isSelected ? 20 : 10,
                      },
                    ]}
                    accessibilityRole="button"
                    accessibilityLabel={`${getHazardLabel(hazard, t, uiLang)} ${Math.round(hazard.distanceM)}${t.driving.metersUnit}`}
                  >
                    <View style={styles.pinCenterStack}>
                      <View
                        style={[
                          styles.pinGlow,
                          {
                            backgroundColor: visual.glow,
                            transform: [{ scale: isSelected ? 1.25 : 1 }],
                          },
                        ]}
                      />
                      <View
                        style={[
                          styles.pinCore,
                          {
                            backgroundColor: visual.color,
                            borderColor: isSelected ? "#FFFFFF" : "rgba(255,255,255,0.75)",
                            borderWidth: isSelected ? 2.5 : 1.5,
                          },
                        ]}
                      >
                        <Ionicons name={visual.icon} size={13} color="#FFFFFF" />
                      </View>
                    </View>
                    <View
                      style={[
                        styles.pinDistPill,
                        isSelected && styles.pinDistPillSelected,
                      ]}
                    >
                      <Text style={styles.pinDistText}>
                        {Math.round(hazard.distanceM)}
                        {t.driving.metersUnit}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}

              {/* Empty State Overlay inside bottom of radar */}
              {sortedHazards.length === 0 && (
                <View style={styles.emptyOverlay}>
                  <Text style={styles.emptyTitle} numberOfLines={1}>
                    {t.radar.noHazards}
                  </Text>
                  <Text style={styles.emptySub} numberOfLines={2}>
                    {t.radar.noHazardsSub}
                  </Text>
                </View>
              )}
            </View>
          </View>

          {/* Selected Hazard Inspection & Compact Scrollable List */}
          {sortedHazards.length > 0 ? (
            <View style={styles.listSection}>
              {selectedHazard && (
                <View style={styles.detailCard}>
                  <View style={styles.detailTopRow}>
                    <View style={styles.detailLabelRow}>
                      <View
                        style={[
                          styles.detailDot,
                          {
                            backgroundColor:
                              getHazardVisual(selectedHazard).color,
                          },
                        ]}
                      />
                      <Text style={styles.detailTitle} numberOfLines={1}>
                        {getHazardLabel(selectedHazard, t, uiLang)}
                      </Text>
                    </View>
                    <Text style={styles.detailDistance}>
                      {Math.round(selectedHazard.distanceM)}
                      {t.driving.metersUnit}
                    </Text>
                  </View>

                  <View style={styles.detailMetaRow}>
                    <Text style={styles.detailMetaText}>
                      {selectedHazard.reports} {t.radar.reports} ·{" "}
                      {Math.round(selectedHazard.confidence * 100)}%{" "}
                      {t.radar.confidence}
                    </Text>
                    {!headingKnown && (
                      <View style={styles.bearingChip}>
                        <Ionicons
                          name="compass-outline"
                          size={12}
                          color={theme.textSecondary}
                        />
                        <Text style={styles.bearingChipText}>
                          {t.radar.unknownBearing}
                        </Text>
                      </View>
                    )}
                  </View>
                </View>
              )}

              <ScrollView
                style={styles.hazardList}
                contentContainerStyle={styles.hazardListContent}
                showsVerticalScrollIndicator={false}
                bounces={false}
              >
                {sortedHazards.map((hz) => {
                  const visual = getHazardVisual(hz);
                  const isSelected = selectedHazard?.hazardId === hz.hazardId;
                  return (
                    <Pressable
                      key={hz.hazardId}
                      onPress={() => handleSelectHazard(hz.hazardId)}
                      style={({ pressed }) => [
                        styles.hazardRow,
                        isSelected && styles.hazardRowSelected,
                        pressed && styles.pressed,
                      ]}
                      accessibilityRole="button"
                    >
                      <View
                        style={[
                          styles.hazardRowDot,
                          { backgroundColor: visual.color },
                        ]}
                      />
                      <View style={styles.hazardRowTextCol}>
                        <Text style={styles.hazardRowTitle} numberOfLines={1}>
                          {getHazardLabel(hz, t, uiLang)}
                        </Text>
                        <Text style={styles.hazardRowMeta} numberOfLines={1}>
                          {hz.reports} {t.radar.reports} ·{" "}
                          {Math.round(hz.confidence * 100)}%{" "}
                          {t.radar.confidence}
                        </Text>
                      </View>
                      <Text style={styles.hazardRowDist}>
                        {Math.round(hz.distanceM)}
                        {t.driving.metersUnit}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            </View>
          ) : (
            <View style={styles.clearFooterNote}>
              <Ionicons
                name="checkmark-circle-outline"
                size={18}
                color={theme.accent}
              />
              <Text style={styles.clearFooterText}>
                {t.radar.noHazards}
              </Text>
            </View>
          )}
        </View>
      </View>
    </Modal>
  );
}

function createStyles(theme: AppTheme, radarSize: number) {
  const isDark = theme.mode === "dark";
  const center = radarSize / 2;

  return StyleSheet.create({
    modalRoot: {
      flex: 1,
      justifyContent: "flex-end",
    },
    backdrop: {
      position: "absolute",
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      backgroundColor: theme.overlayBackdrop,
    },
    sheet: {
      backgroundColor: theme.surface,
      borderTopLeftRadius: 28,
      borderTopRightRadius: 28,
      maxHeight: "92%",
      borderTopWidth: isDark ? 1 : 0,
      borderColor: theme.border,
      paddingHorizontal: 20,
      gap: 12,
      ...Platform.select({
        ios: {
          shadowColor: "#000000",
          shadowOffset: { width: 0, height: -8 },
          shadowOpacity: isDark ? 0.5 : 0.16,
          shadowRadius: 24,
        },
        android: {
          elevation: 20,
        },
        default: {},
      }),
    },
    handleRow: {
      alignItems: "center",
      paddingTop: 10,
    },
    handleBar: {
      width: 38,
      height: 4,
      borderRadius: 2,
      backgroundColor: theme.borderStrong,
    },
    header: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 10,
    },
    headerLeft: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      flex: 1,
      minWidth: 0,
      flexWrap: "wrap",
    },
    title: {
      fontSize: 20,
      fontWeight: "800",
      letterSpacing: -0.4,
      color: theme.textPrimary,
    },
    countPill: {
      flexDirection: "row",
      alignItems: "center",
      gap: 5,
      paddingHorizontal: 10,
      paddingVertical: 5,
      borderRadius: 999,
      backgroundColor: theme.accentBg,
      borderWidth: 1,
      borderColor: isDark
        ? "rgba(16, 185, 129, 0.35)"
        : "rgba(5, 150, 105, 0.25)",
    },
    countPillText: {
      fontSize: 12,
      fontWeight: "700",
      color: theme.accent,
      fontVariant: ["tabular-nums"],
    },
    closeButton: {
      width: 34,
      height: 34,
      borderRadius: 17,
      backgroundColor: theme.surfaceMuted,
      alignItems: "center",
      justifyContent: "center",
    },
    privacyStrip: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      backgroundColor: theme.surfaceMuted,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: theme.border,
      paddingHorizontal: 11,
      paddingVertical: 8,
    },
    privacyIcon: {
      flexShrink: 0,
    },
    privacyText: {
      flex: 1,
      fontSize: 11.5,
      lineHeight: 15.5,
      fontWeight: "500",
      color: theme.textSecondary,
    },
    radarContainer: {
      alignItems: "center",
      justifyContent: "center",
      paddingVertical: 4,
    },
    radarCircle: {
      width: radarSize,
      height: radarSize,
      borderRadius: radarSize / 2,
      backgroundColor: isDark ? "#0B111E" : "#F0F7F4",
      borderWidth: 1.5,
      borderColor: isDark
        ? "rgba(16, 185, 129, 0.30)"
        : "rgba(5, 150, 105, 0.24)",
      alignItems: "center",
      justifyContent: "center",
      overflow: "hidden",
      position: "relative",
    },
    radarRing: {
      position: "absolute",
      borderWidth: 1,
    },
    axisVertical: {
      position: "absolute",
      top: 0,
      bottom: 0,
      width: 1,
      backgroundColor: isDark
        ? "rgba(148, 163, 184, 0.14)"
        : "rgba(15, 23, 42, 0.08)",
    },
    axisHorizontal: {
      position: "absolute",
      left: 0,
      right: 0,
      height: 1,
      backgroundColor: isDark
        ? "rgba(148, 163, 184, 0.14)"
        : "rgba(15, 23, 42, 0.08)",
    },
    fovLineRotator: {
      position: "absolute",
      width: 1.5,
      height: radarSize,
      alignItems: "center",
    },
    fovLineHalf: {
      width: 1.5,
      height: center,
      backgroundColor: isDark
        ? "rgba(16, 185, 129, 0.28)"
        : "rgba(5, 150, 105, 0.22)",
    },
    fovConeFillWrap: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      height: center,
      alignItems: "center",
      overflow: "hidden",
    },
    fovConeFill: {
      backgroundColor: isDark
        ? "rgba(16, 185, 129, 0.10)"
        : "rgba(5, 150, 105, 0.08)",
    },
    aheadBadge: {
      position: "absolute",
      top: 8,
      paddingHorizontal: 8,
      paddingVertical: 2,
      borderRadius: 999,
      backgroundColor: isDark
        ? "rgba(6, 43, 34, 0.88)"
        : "rgba(255, 255, 255, 0.88)",
      borderWidth: 1,
      borderColor: isDark
        ? "rgba(52, 211, 153, 0.3)"
        : "rgba(5, 150, 105, 0.22)",
    },
    aheadBadgeText: {
      fontSize: 9.5,
      fontWeight: "800",
      letterSpacing: 1,
      color: theme.accent,
    },
    outerRangeLabel: {
      position: "absolute",
      top: 26,
      fontSize: 10,
      fontWeight: "700",
      color: theme.textMuted,
      fontVariant: ["tabular-nums"],
    },
    midRangeLabel: {
      position: "absolute",
      top: center * 0.5 + 3,
      fontSize: 10,
      fontWeight: "700",
      color: theme.textMuted,
      fontVariant: ["tabular-nums"],
    },
    driverAnchor: {
      position: "absolute",
      left: center - 24,
      top: center - 16,
      width: 48,
      alignItems: "center",
      zIndex: 5,
    },
    driverHalo: {
      position: "absolute",
      top: -6,
      width: 44,
      height: 44,
      borderRadius: 22,
      backgroundColor: isDark
        ? "rgba(16, 185, 129, 0.20)"
        : "rgba(5, 150, 105, 0.16)",
    },
    driverCore: {
      width: 32,
      height: 32,
      borderRadius: 16,
      backgroundColor: theme.accent,
      borderWidth: 2,
      borderColor: "#FFFFFF",
      alignItems: "center",
      justifyContent: "center",
      shadowColor: "#047857",
      shadowOffset: { width: 0, height: 3 },
      shadowOpacity: 0.4,
      shadowRadius: 6,
      elevation: 4,
    },
    driverYouLabel: {
      marginTop: 2,
      fontSize: 9.5,
      fontWeight: "800",
      color: theme.textSecondary,
    },
    hazardPinSlot: {
      position: "absolute",
      width: 68,
      alignItems: "center",
    },
    pinCenterStack: {
      width: 32,
      height: 32,
      alignItems: "center",
      justifyContent: "center",
    },
    pinGlow: {
      position: "absolute",
      width: 32,
      height: 32,
      borderRadius: 16,
    },
    pinCore: {
      width: 24,
      height: 24,
      borderRadius: 12,
      alignItems: "center",
      justifyContent: "center",
      shadowColor: "#000000",
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.3,
      shadowRadius: 4,
      elevation: 4,
    },
    pinDistPill: {
      marginTop: 1,
      paddingHorizontal: 5,
      paddingVertical: 1,
      borderRadius: 999,
      backgroundColor: isDark
        ? "rgba(11, 18, 32, 0.9)"
        : "rgba(255, 255, 255, 0.94)",
      borderWidth: 1,
      borderColor: theme.borderStrong,
    },
    pinDistPillSelected: {
      borderColor: theme.accent,
    },
    pinDistText: {
      fontSize: 9.5,
      fontWeight: "800",
      color: theme.textPrimary,
      fontVariant: ["tabular-nums"],
    },
    emptyOverlay: {
      position: "absolute",
      bottom: 20,
      left: 26,
      right: 26,
      alignItems: "center",
      backgroundColor: isDark
        ? "rgba(18, 23, 35, 0.88)"
        : "rgba(255, 255, 255, 0.9)",
      borderRadius: 14,
      borderWidth: 1,
      borderColor: theme.border,
      paddingHorizontal: 12,
      paddingVertical: 9,
      gap: 2,
    },
    emptyTitle: {
      fontSize: 12.5,
      fontWeight: "700",
      color: theme.textPrimary,
      textAlign: "center",
    },
    emptySub: {
      fontSize: 10.5,
      lineHeight: 14,
      color: theme.textSecondary,
      textAlign: "center",
    },
    listSection: {
      gap: 8,
    },
    detailCard: {
      backgroundColor: isDark ? theme.surfaceMuted : "#F7F9FB",
      borderRadius: 14,
      borderWidth: 1,
      borderColor: theme.borderStrong,
      paddingHorizontal: 13,
      paddingVertical: 10,
      gap: 4,
    },
    detailTopRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 10,
    },
    detailLabelRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      flex: 1,
      minWidth: 0,
    },
    detailDot: {
      width: 10,
      height: 10,
      borderRadius: 5,
    },
    detailTitle: {
      fontSize: 14.5,
      fontWeight: "800",
      color: theme.textPrimary,
      flexShrink: 1,
    },
    detailDistance: {
      fontSize: 16,
      fontWeight: "800",
      color: theme.textPrimary,
      fontVariant: ["tabular-nums"],
    },
    detailMetaRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      flexWrap: "wrap",
      gap: 8,
    },
    detailMetaText: {
      fontSize: 12,
      fontWeight: "600",
      color: theme.textSecondary,
      fontVariant: ["tabular-nums"],
    },
    bearingChip: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      paddingHorizontal: 8,
      paddingVertical: 2,
      borderRadius: 999,
      backgroundColor: theme.surface,
      borderWidth: 1,
      borderColor: theme.border,
    },
    bearingChipText: {
      fontSize: 10.5,
      fontWeight: "600",
      color: theme.textSecondary,
    },
    hazardList: {
      maxHeight: 132,
    },
    hazardListContent: {
      gap: 6,
    },
    hazardRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: 12,
      backgroundColor: theme.surface,
      borderWidth: 1,
      borderColor: theme.border,
    },
    hazardRowSelected: {
      borderColor: theme.accent,
      backgroundColor: theme.accentBg,
    },
    hazardRowDot: {
      width: 9,
      height: 9,
      borderRadius: 4.5,
    },
    hazardRowTextCol: {
      flex: 1,
      minWidth: 0,
      gap: 1,
    },
    hazardRowTitle: {
      fontSize: 13,
      fontWeight: "700",
      color: theme.textPrimary,
    },
    hazardRowMeta: {
      fontSize: 11,
      color: theme.textSecondary,
      fontVariant: ["tabular-nums"],
    },
    hazardRowDist: {
      fontSize: 13.5,
      fontWeight: "800",
      color: theme.textPrimary,
      fontVariant: ["tabular-nums"],
    },
    clearFooterNote: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 7,
      paddingVertical: 10,
      paddingHorizontal: 14,
      borderRadius: 14,
      backgroundColor: theme.accentBg,
      borderWidth: 1,
      borderColor: isDark
        ? "rgba(16, 185, 129, 0.3)"
        : "rgba(5, 150, 105, 0.22)",
    },
    clearFooterText: {
      fontSize: 13,
      fontWeight: "700",
      color: theme.successText,
    },
    pressed: {
      opacity: 0.78,
    },
  });
}
