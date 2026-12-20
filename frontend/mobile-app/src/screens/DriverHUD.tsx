import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Animated,
  Easing,
  Image,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { LinearGradient } from "expo-linear-gradient";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  type AlertFrame,
  type AlertUrgency,
  type ManualKind,
  getClipCaption,
  msToKmh,
} from "@dhundh-kavach/shared";
import { RoadAheadModal } from "../components/RoadAheadModal";
import { SettingsModal } from "../components/SettingsModal";
import { SignalBars, getSignalBarColor } from "../components/SignalBars";
import { usePreferences } from "../context/PreferencesContext";
import type { TranslationStrings } from "../i18n/translations";
import {
  type AudioAlertServiceState,
  audioAlertService,
} from "../services/audioAlertService";
import {
  type BackgroundLocationState,
  type GpsSignalLevel,
  backgroundLocationService,
} from "../services/backgroundLocationService";
import type { ConnectionState } from "../services/wsClient";
import type { AppTheme } from "../theme/theme";

const LOGO_ASSET = require("../../assets/logo.png");

const URGENCY_RANK: Record<AlertUrgency, number> = {
  advisory: 1,
  warning: 2,
  critical: 3,
};

type IoniconName = React.ComponentProps<typeof Ionicons>["name"];

function triggerLightHaptic(): void {
  try {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
  } catch {
    // Ignore on unsupported web/runtime environments
  }
}

function triggerMediumHaptic(): void {
  try {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(
      () => {}
    );
  } catch {
    // Ignore on unsupported web/runtime environments
  }
}

function triggerSelectionHaptic(): void {
  try {
    void Haptics.selectionAsync().catch(() => {});
  } catch {
    // Ignore on unsupported web/runtime environments
  }
}

function getConnectionStatus(
  state: ConnectionState,
  reconnectAttempt: number,
  theme: AppTheme,
  t: TranslationStrings
): { label: string; color: string } {
  if (state === "CONNECTED") {
    return { label: t.status.connected, color: theme.success };
  }
  if (state === "CONNECTING") {
    return { label: t.status.connecting, color: theme.warning };
  }
  if (state === "RECONNECTING") {
    const suffix = reconnectAttempt > 0 ? ` (${reconnectAttempt})` : "";
    return { label: `${t.status.reconnecting}${suffix}`, color: theme.warning };
  }
  if (state === "ERROR") {
    return { label: t.status.error, color: theme.danger };
  }
  return { label: t.status.offline, color: theme.textMuted };
}

function getGpsQualityLabel(
  level: GpsSignalLevel,
  gpsStale: boolean,
  t: TranslationStrings
): string {
  if (level === "strong") return t.driving.gpsStrong;
  if (level === "good") return t.driving.gpsGood;
  if (level === "fair") return t.driving.gpsFair;
  if (level === "weak") return t.driving.gpsWeak;
  return gpsStale ? t.driving.gpsReacquiring : t.driving.gpsSearching;
}

function getUrgencyIcon(urgency: AlertUrgency): IoniconName {
  if (urgency === "critical") return "alert-circle";
  if (urgency === "warning") return "warning";
  return "information-circle";
}

function getUrgencyLabel(
  alert: AlertFrame,
  audioState: AudioAlertServiceState,
  t: TranslationStrings
): string {
  const base =
    alert.urgency === "critical"
      ? t.alert.critical
      : alert.urgency === "warning"
        ? t.alert.warning
        : t.alert.advisory;

  if (audioState.muted) {
    return `${base} · ${t.alert.voiceMuted}`;
  }
  if (
    alert.urgency === "critical" &&
    audioState.repeatingCriticalHazardIds.includes(alert.hazardId)
  ) {
    return `${base} · ${t.alert.repeating}`;
  }
  return base;
}

interface ToastState {
  message: string;
  tone: "success" | "warning";
}

export function DriverHUD(): React.JSX.Element {
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const isCompact = height < 740;

  const { theme, themeMode, uiLang, t, toggleTheme } = usePreferences();

  const flashAnim = useRef(new Animated.Value(0)).current;
  const standbyPulseAnim = useRef(new Animated.Value(0)).current;
  const liveDotAnim = useRef(new Animated.Value(0)).current;
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [serviceState, setServiceState] = useState<BackgroundLocationState>(
    () => backgroundLocationService.getState()
  );
  const [audioState, setAudioState] = useState<AudioAlertServiceState>(() =>
    audioAlertService.getState()
  );
  const [activeAlert, setActiveAlert] = useState<AlertFrame | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [radarOpen, setRadarOpen] = useState(false);
  const [hazardToast, setHazardToast] = useState<ToastState | null>(null);

  const hasAlert = activeAlert !== null;
  const telemetryMode = serviceState.telemetryMode;
  const showFallbackBanner =
    telemetryMode === "offline_fallback" ||
    telemetryMode === "gps_fallback" ||
    telemetryMode === "error";
  const isTightStack = isCompact && (hasAlert || showFallbackBanner);

  const styles = useMemo(
    () => createStyles(theme, isCompact, hasAlert, isTightStack),
    [theme, isCompact, hasAlert, isTightStack]
  );

  useEffect(() => {
    void audioAlertService.preloadAll();

    const unsubService = backgroundLocationService.subscribe((nextState) => {
      setServiceState(nextState);
    });
    const unsubAudio = audioAlertService.subscribe((nextAudio) => {
      setAudioState(nextAudio);
    });
    const unsubAlert = backgroundLocationService.onAlert((alert) => {
      backgroundLocationService.recordAlertPlayed(alert);
      setActiveAlert((prev) => {
        if (!prev || prev.hazardId === alert.hazardId) return alert;
        return URGENCY_RANK[alert.urgency] >= URGENCY_RANK[prev.urgency]
          ? alert
          : prev;
      });
      void audioAlertService.playAlert(alert).then((result) => {
        backgroundLocationService.sendAck(alert, result);
      });
    });
    const unsubClear = backgroundLocationService.onClear((clearFrame) => {
      audioAlertService.clearHazard(clearFrame.hazardId);
      setActiveAlert((prev) =>
        prev?.hazardId === clearFrame.hazardId ? null : prev
      );
    });

    return () => {
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current);
      }
      unsubClear();
      unsubAlert();
      unsubAudio();
      unsubService();
    };
  }, []);

  useEffect(() => {
    if (!serviceState.isDriving) {
      setActiveAlert(null);
      setRadarOpen(false);
      setHazardToast(null);
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
      audioAlertService.clearAll();
    }
  }, [serviceState.isDriving]);

  // Smooth critical alert flashing red pulse
  useEffect(() => {
    if (!activeAlert || activeAlert.urgency !== "critical") {
      flashAnim.stopAnimation();
      flashAnim.setValue(0);
      return;
    }

    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(flashAnim, {
          toValue: 1,
          duration: 460,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: false,
        }),
        Animated.timing(flashAnim, {
          toValue: 0,
          duration: 460,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: false,
        }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [activeAlert, flashAnim]);

  // Standby breathing radar ring
  useEffect(() => {
    if (serviceState.isDriving) {
      standbyPulseAnim.stopAnimation();
      standbyPulseAnim.setValue(0);
      return;
    }

    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(standbyPulseAnim, {
          toValue: 1,
          duration: 2100,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
        Animated.timing(standbyPulseAnim, {
          toValue: 0,
          duration: 2100,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [serviceState.isDriving, standbyPulseAnim]);

  // Active driving pulsing emerald dot
  useEffect(() => {
    if (!serviceState.isDriving) {
      liveDotAnim.stopAnimation();
      liveDotAnim.setValue(0);
      return;
    }

    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(liveDotAnim, {
          toValue: 1,
          duration: 1000,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
        Animated.timing(liveDotAnim, {
          toValue: 0,
          duration: 1000,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [serviceState.isDriving, liveDotAnim]);

  const showToast = (message: string, tone: "success" | "warning") => {
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current);
    }
    setHazardToast({ message, tone });
    toastTimerRef.current = setTimeout(() => {
      setHazardToast(null);
      toastTimerRef.current = null;
    }, 3200);
  };

  const handleStartDriving = () => {
    triggerMediumHaptic();
    audioAlertService.unlockAudio();
    void backgroundLocationService.startDriving();
  };

  const handleStopDriving = () => {
    triggerMediumHaptic();
    setActiveAlert(null);
    setRadarOpen(false);
    audioAlertService.clearAll();
    void backgroundLocationService.stopDriving();
  };

  const handleToggleMute = () => {
    triggerSelectionHaptic();
    audioAlertService.toggleMuted();
  };

  const handleToggleTheme = () => {
    triggerSelectionHaptic();
    toggleTheme();
  };

  const handleOpenSettings = () => {
    triggerLightHaptic();
    setSettingsOpen(true);
  };

  const handleOpenRadar = () => {
    triggerLightHaptic();
    setRadarOpen(true);
  };

  const handleRetryNow = () => {
    triggerLightHaptic();
    backgroundLocationService.reconnectNow();
  };

  const handleAcknowledgeAlert = () => {
    triggerLightHaptic();
    audioAlertService.acknowledgeHazard(activeAlert?.hazardId);
    setActiveAlert(null);
  };

  const handleReportHazard = (kind: ManualKind) => {
    triggerMediumHaptic();
    const sent = backgroundLocationService.sendManualHazard(kind);
    if (!sent) {
      showToast(t.hazards.queuedOffline, "warning");
      return;
    }
    showToast(
      kind === "fog" ? t.hazards.fogSignalSent : t.hazards.reportSent,
      "success"
    );
  };

  const statusInfo = getConnectionStatus(
    serviceState.connectionState,
    serviceState.reconnectAttempt,
    theme,
    t
  );

  const speedKmh = msToKmh(serviceState.telemetry.speed);
  const headingText =
    serviceState.telemetry.heading !== null
      ? `${Math.round(serviceState.telemetry.heading)}°`
      : "—";
  const visibilityM = serviceState.config.visibilityM;
  const fogModeActive = serviceState.config.fogMode === true;
  const hasLiveAccuracy = serviceState.hasGpsFix && !serviceState.gpsStale;
  const gpsQualityLabel = getGpsQualityLabel(
    serviceState.gpsSignalLevel,
    serviceState.gpsStale,
    t
  );
  const isReconnecting =
    serviceState.connectionState === "CONNECTING" ||
    serviceState.connectionState === "RECONNECTING";
  const canRetryConnection = serviceState.lastCloseCode !== 4400;

  const aheadVehicles = serviceState.traffic.filter((v) => v.ahead);
  const nearestVehicleAheadM =
    aheadVehicles.length > 0
      ? Math.round(Math.min(...aheadVehicles.map((v) => v.distanceM)))
      : null;
  const nearestHazardM =
    serviceState.hazards.length > 0
      ? Math.round(Math.min(...serviceState.hazards.map((h) => h.distanceM)))
      : null;
  const vehiclesAheadSubtitle =
    nearestVehicleAheadM !== null
      ? `${t.driving.nearestVehicleAt} ${nearestVehicleAheadM}${t.driving.metersUnit}`
      : nearestHazardM !== null
        ? `${t.driving.nearestHazardAt} ${nearestHazardM}${t.driving.metersUnit}`
        : t.driving.roadClearAhead;

  const capsuleMeta =
    telemetryMode === "live"
      ? {
          bg: theme.successBg,
          border: theme.successBorder,
          dot: theme.success,
          text: theme.successText,
          label: t.driving.backgroundProtectionActive,
          pulse: true,
        }
      : telemetryMode === "gps_fallback"
        ? {
            bg: theme.warningBg,
            border: theme.warningBorder,
            dot: theme.warning,
            text: theme.warningText,
            label: t.driving.gpsFallbackCapsule,
            pulse: false,
          }
        : telemetryMode === "offline_fallback"
          ? isReconnecting
            ? {
                bg: theme.warningBg,
                border: theme.warningBorder,
                dot: theme.warning,
                text: theme.warningText,
                label: t.driving.reconnectingCapsule,
                pulse: true,
              }
            : {
                bg: theme.dangerBg,
                border: theme.dangerBorder,
                dot: theme.danger,
                text: theme.dangerText,
                label: t.driving.offlineCapsule,
                pulse: false,
              }
          : {
              bg: theme.dangerBg,
              border: theme.dangerBorder,
              dot: theme.danger,
              text: theme.dangerText,
              label: t.driving.errorCapsule,
              pulse: false,
            };

  const animatedCriticalBg = flashAnim.interpolate({
    inputRange: [0, 1],
    outputRange: ["#991B1B", "#DC2626"],
  });
  const animatedCriticalBorder = flashAnim.interpolate({
    inputRange: [0, 1],
    outputRange: ["rgba(252,165,165,0.45)", "rgba(255,255,255,0.92)"],
  });

  const outerRingScale = standbyPulseAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [1, 1.38],
  });
  const outerRingOpacity = standbyPulseAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [0.42, 0.04],
  });
  const innerRingScale = standbyPulseAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [1, 1.18],
  });
  const innerRingOpacity = standbyPulseAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [0.55, 0.14],
  });

  const liveDotScale = liveDotAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [0.85, 1.3],
  });
  const liveDotOpacity = liveDotAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [0.65, 1],
  });

  const isDark = themeMode === "dark";

  const hazardTiles: ReadonlyArray<{
    kind: ManualKind;
    label: string;
    icon: IoniconName;
    iconColor: string;
    iconBg: string;
  }> = [
    {
      kind: "accident",
      label: t.hazards.accident,
      icon: "warning-outline",
      iconColor: isDark ? "#F87171" : "#DC2626",
      iconBg: isDark ? "#2F1418" : "#FEE2E2",
    },
    {
      kind: "stopped",
      label: t.hazards.stoppedVehicle,
      icon: "hand-left-outline",
      iconColor: isDark ? "#FBBF24" : "#D97706",
      iconBg: isDark ? "#2F2009" : "#FEF3C7",
    },
    {
      kind: "object",
      label: t.hazards.roadObject,
      icon: "alert-circle-outline",
      iconColor: isDark ? "#93C5FD" : "#2563EB",
      iconBg: isDark ? "#13223D" : "#DBEAFE",
    },
    {
      kind: "fog",
      label: t.hazards.thickFog,
      icon: "cloud-outline",
      iconColor: isDark ? "#34D399" : "#059669",
      iconBg: isDark ? "#082D24" : "#D1FAE5",
    },
  ];

  const renderAlertBanner = () => {
    if (!activeAlert) return null;

    const caption = getClipCaption(activeAlert.clipKey, activeAlert.manualKind);
    const primaryCaption = uiLang === "hi" ? caption.hi : caption.en;
    const secondaryCaption = uiLang === "hi" ? caption.en : caption.hi;
    const isSoftened = activeAlert.confidence < 0.5;
    const isCritical = activeAlert.urgency === "critical";
    const isAdvisory = activeAlert.urgency === "advisory";

    const hasPhysicsChips =
      activeAlert.advisedSpeedKmh !== undefined ||
      activeAlert.timeToHazardS !== undefined ||
      activeAlert.cornerLimited === true ||
      activeAlert.onCurve === true;

    const bannerContent = (
      <>
        <View style={styles.alertHeaderRow}>
          <View style={styles.alertUrgencyPill}>
            <Ionicons
              name={getUrgencyIcon(activeAlert.urgency)}
              size={13}
              color="#FFFFFF"
            />
            <Text style={styles.alertUrgencyText} numberOfLines={1}>
              {getUrgencyLabel(activeAlert, audioState, t)}
            </Text>
          </View>

          <View style={styles.alertDistanceRow}>
            <Text style={styles.alertDistanceValue}>
              {Math.round(activeAlert.distanceM)}
            </Text>
            <Text style={styles.alertDistanceUnit}>{t.alert.metersAhead}</Text>
          </View>
        </View>

        <View style={styles.alertCaptionBlock}>
          <Text style={styles.alertPrimaryCaption} numberOfLines={1}>
            {primaryCaption}
          </Text>
          {!isTightStack && (
            <Text style={styles.alertSecondaryCaption} numberOfLines={1}>
              {secondaryCaption}
            </Text>
          )}
        </View>

        {hasPhysicsChips && (
          <View style={styles.alertPhysicsRow}>
            {activeAlert.advisedSpeedKmh !== undefined && (
              <View style={styles.alertPhysicsChip}>
                <Ionicons name="speedometer-outline" size={11} color="#FFFFFF" />
                <Text style={styles.alertPhysicsText} numberOfLines={1}>
                  {t.alert.easeTo} {Math.round(activeAlert.advisedSpeedKmh)}{" "}
                  {t.driving.kmh}
                </Text>
              </View>
            )}
            {activeAlert.timeToHazardS !== undefined && (
              <View style={styles.alertPhysicsChip}>
                <Ionicons name="timer-outline" size={11} color="#FFFFFF" />
                <Text style={styles.alertPhysicsText} numberOfLines={1}>
                  {activeAlert.timeToHazardS.toFixed(1)}s
                </Text>
              </View>
            )}
            {activeAlert.cornerLimited ? (
              <View style={styles.alertCurveLimitedChip}>
                <Ionicons name="warning-outline" size={11} color="#FEF3C7" />
                <Text style={styles.alertCurveLimitedText} numberOfLines={1}>
                  {t.alert.cornerLimited}
                </Text>
              </View>
            ) : activeAlert.onCurve ? (
              <View style={styles.alertPhysicsChip}>
                <Ionicons name="git-branch-outline" size={11} color="#FFFFFF" />
                <Text style={styles.alertPhysicsText} numberOfLines={1}>
                  {t.alert.curveWarning}
                </Text>
              </View>
            ) : null}
          </View>
        )}

        <View style={styles.alertFooterRow}>
          <View style={styles.alertMetaChip}>
            <Text style={styles.alertMetaText} numberOfLines={1}>
              {activeAlert.reports} {t.alert.reports} ·{" "}
              {Math.round(activeAlert.confidence * 100)}% {t.alert.confidence}
            </Text>
          </View>

          <Pressable
            onPress={handleAcknowledgeAlert}
            style={({ pressed }) => [
              styles.ackButton,
              pressed && styles.pressed,
            ]}
            accessibilityRole="button"
          >
            <Ionicons name="checkmark" size={14} color="#0F172A" />
            <Text style={styles.ackButtonText}>{t.alert.acknowledge}</Text>
          </Pressable>
        </View>
      </>
    );

    if (isCritical) {
      return (
        <Animated.View
          style={[
            styles.alertBanner,
            isSoftened && styles.alertSoftened,
            {
              backgroundColor: animatedCriticalBg,
              borderColor: animatedCriticalBorder,
            },
          ]}
        >
          {bannerContent}
        </Animated.View>
      );
    }

    return (
      <View
        style={[
          styles.alertBanner,
          isSoftened && styles.alertSoftened,
          isAdvisory ? styles.alertAdvisory : styles.alertWarning,
        ]}
      >
        {bannerContent}
      </View>
    );
  };

  return (
    <View style={styles.root}>
      {/* Minimal Icon-Only Top Bar with Crisp Logo */}
      <View
        style={[
          styles.topBar,
          { paddingTop: Math.max(insets.top + (isCompact ? 6 : 10), 16) },
        ]}
      >
        <View style={styles.brandRow}>
          <View style={styles.topLogoFrame}>
            <Image
              source={LOGO_ASSET}
              style={styles.topLogoImage}
              resizeMode="cover"
            />
          </View>
          <View style={styles.brandBlock}>
            <Text style={styles.brandTitle} numberOfLines={1}>
              {t.brand.name}
            </Text>
            <View style={styles.statusRow}>
              <View
                style={[
                  styles.statusDot,
                  { backgroundColor: statusInfo.color },
                ]}
              />
              <Text style={styles.statusLabel} numberOfLines={1}>
                {statusInfo.label}
              </Text>
            </View>
          </View>
        </View>

        <View style={styles.topIconActions}>
          <Pressable
            onPress={handleToggleMute}
            style={({ pressed }) => [
              styles.circleIconBtn,
              audioState.muted && styles.circleIconBtnMuted,
              pressed && styles.pressed,
            ]}
            accessibilityRole="button"
            accessibilityLabel={
              audioState.muted ? t.settings.muted : t.settings.soundOn
            }
          >
            <Ionicons
              name={
                audioState.muted
                  ? "volume-mute-outline"
                  : "volume-high-outline"
              }
              size={19}
              color={audioState.muted ? theme.danger : theme.textPrimary}
            />
          </Pressable>

          <Pressable
            onPress={handleToggleTheme}
            style={({ pressed }) => [
              styles.circleIconBtn,
              pressed && styles.pressed,
            ]}
            accessibilityRole="button"
            accessibilityLabel={
              themeMode === "light" ? t.settings.dark : t.settings.light
            }
          >
            <Ionicons
              name={themeMode === "light" ? "moon-outline" : "sunny-outline"}
              size={19}
              color={theme.textPrimary}
            />
          </Pressable>

          <Pressable
            onPress={handleOpenSettings}
            style={({ pressed }) => [
              styles.circleIconBtn,
              pressed && styles.pressed,
            ]}
            accessibilityRole="button"
            accessibilityLabel={t.settings.title}
          >
            <Ionicons
              name="settings-outline"
              size={19}
              color={theme.textPrimary}
            />
          </Pressable>
        </View>
      </View>

      {/* Non-Scrolling Single-Screen Main Content */}
      <View
        style={[
          styles.mainArea,
          { paddingBottom: Math.max(insets.bottom + (isCompact ? 10 : 14), 14) },
        ]}
      >
        <View style={styles.contentInner}>
          {/* Urgency-Driven Alert Banner */}
          {renderAlertBanner()}

          {!serviceState.isDriving ? (
            /* Standby State */
            <View style={styles.standbyBody}>
              <View style={styles.standbyHero}>
                <View style={styles.radarStage}>
                  <Animated.View
                    style={[
                      styles.radarRingOuter,
                      {
                        opacity: outerRingOpacity,
                        transform: [{ scale: outerRingScale }],
                      },
                    ]}
                  />
                  <Animated.View
                    style={[
                      styles.radarRingInner,
                      {
                        opacity: innerRingOpacity,
                        transform: [{ scale: innerRingScale }],
                      },
                    ]}
                  />
                  <LinearGradient
                    colors={["#059669", "#047857"]}
                    start={{ x: 0, y: 0 }}
                    end={{ x: 1, y: 1 }}
                    style={styles.standbyShieldCircle}
                  >
                    <View style={styles.standbyLogoFrame}>
                      <Image
                        source={LOGO_ASSET}
                        style={styles.standbyLogoImage}
                        resizeMode="cover"
                      />
                    </View>
                  </LinearGradient>
                </View>

                <Text style={styles.standbyTitle}>{t.standby.title}</Text>
                <Text style={styles.standbySubtitle}>{t.standby.subtitle}</Text>
              </View>

              <View style={styles.standbyActionBlock}>
                <Pressable
                  onPress={handleStartDriving}
                  style={({ pressed }) => [
                    styles.startBtnWrapper,
                    pressed && styles.btnPressed,
                  ]}
                  accessibilityRole="button"
                >
                  <LinearGradient
                    colors={["#059669", "#047857"]}
                    start={{ x: 0, y: 0 }}
                    end={{ x: 1, y: 0 }}
                    style={styles.startBtnGradient}
                  >
                    <Ionicons name="navigate" size={21} color="#FFFFFF" />
                    <Text style={styles.startBtnText}>
                      {t.standby.startDriving}
                    </Text>
                  </LinearGradient>
                </Pressable>

                <View style={styles.lockNoteRow}>
                  <Ionicons
                    name="lock-closed-outline"
                    size={14}
                    color={theme.textMuted}
                  />
                  <Text style={styles.lockNoteText}>
                    {t.standby.screenLockedNote}
                  </Text>
                </View>
              </View>
            </View>
          ) : (
            /* Active Driving State — Zero-Scroll Balanced Layout */
            <View style={styles.drivingBody}>
              {/* Top Section: Capsules + Compact Fallback Banner */}
              <View style={styles.statusSection}>
                <View style={styles.capsulesRow}>
                  <View
                    style={[
                      styles.protectionCapsule,
                      {
                        backgroundColor: capsuleMeta.bg,
                        borderColor: capsuleMeta.border,
                      },
                    ]}
                  >
                    {capsuleMeta.pulse ? (
                      <Animated.View
                        style={[
                          styles.liveDot,
                          {
                            backgroundColor: capsuleMeta.dot,
                            opacity: liveDotOpacity,
                            transform: [{ scale: liveDotScale }],
                          },
                        ]}
                      />
                    ) : (
                      <View
                        style={[
                          styles.liveDot,
                          { backgroundColor: capsuleMeta.dot },
                        ]}
                      />
                    )}
                    <Text
                      style={[
                        styles.protectionCapsuleText,
                        { color: capsuleMeta.text },
                      ]}
                      numberOfLines={1}
                    >
                      {capsuleMeta.label}
                    </Text>
                  </View>

                  {fogModeActive && (
                    <View style={styles.fogCapsule}>
                      <Ionicons
                        name="cloud-outline"
                        size={13}
                        color={theme.warningText}
                      />
                      <Text style={styles.fogCapsuleText}>
                        {t.driving.fogMode}
                      </Text>
                    </View>
                  )}
                </View>

                {showFallbackBanner &&
                  (telemetryMode === "gps_fallback" ? (
                    <View
                      style={[
                        styles.fallbackBanner,
                        styles.fallbackBannerWarning,
                      ]}
                    >
                      <Ionicons
                        name="locate-outline"
                        size={16}
                        color={theme.warning}
                      />
                      <Text
                        style={[
                          styles.fallbackTitle,
                          { color: theme.warningText },
                        ]}
                        numberOfLines={1}
                      >
                        {serviceState.gpsStale || !serviceState.hasGpsFix
                          ? t.driving.gpsReacquiring
                          : t.driving.gpsFallbackTitle}
                      </Text>
                      <SignalBars
                        bars={serviceState.gpsSignalBars}
                        size="sm"
                        theme={theme}
                        accessibilityLabel={gpsQualityLabel}
                      />
                    </View>
                  ) : (
                    <View
                      style={[
                        styles.fallbackBanner,
                        telemetryMode === "error" || !isReconnecting
                          ? styles.fallbackBannerDanger
                          : styles.fallbackBannerWarning,
                      ]}
                    >
                      <Ionicons
                        name={
                          telemetryMode === "error"
                            ? "alert-circle-outline"
                            : "cloud-offline-outline"
                        }
                        size={16}
                        color={
                          telemetryMode === "error" || !isReconnecting
                            ? theme.danger
                            : theme.warning
                        }
                      />
                      <View style={styles.fallbackTextCol}>
                        <Text
                          style={[
                            styles.fallbackTitle,
                            {
                              color:
                                telemetryMode === "error" || !isReconnecting
                                  ? theme.dangerText
                                  : theme.warningText,
                            },
                          ]}
                          numberOfLines={1}
                        >
                          {telemetryMode === "error"
                            ? t.driving.protocolErrorTitle
                            : t.driving.offlineFallbackTitle}
                        </Text>
                        {serviceState.queuedHazardsCount > 0 && (
                          <Text style={styles.fallbackQueueInline} numberOfLines={1}>
                            {serviceState.queuedHazardsCount}{" "}
                            {t.driving.queuedHazards}
                          </Text>
                        )}
                      </View>

                      {canRetryConnection && (
                        <Pressable
                          onPress={handleRetryNow}
                          style={({ pressed }) => [
                            styles.fallbackRetryBtn,
                            {
                              borderColor:
                                telemetryMode === "error" || !isReconnecting
                                  ? theme.dangerBorder
                                  : theme.warningBorder,
                              backgroundColor: theme.surface,
                            },
                            pressed && styles.pressed,
                          ]}
                          accessibilityRole="button"
                        >
                          <Ionicons
                            name="refresh-outline"
                            size={12}
                            color={
                              telemetryMode === "error" || !isReconnecting
                                ? theme.dangerText
                                : theme.warningText
                            }
                          />
                          <Text
                            style={[
                              styles.fallbackRetryText,
                              {
                                color:
                                  telemetryMode === "error" || !isReconnecting
                                    ? theme.dangerText
                                    : theme.warningText,
                              },
                            ]}
                          >
                            {t.driving.retryNow}
                          </Text>
                        </Pressable>
                      )}
                    </View>
                  ))}
              </View>

              {/* Monumental Speedometer Hero Card */}
              <View style={styles.speedCard}>
                <Text style={styles.speedLabel}>{t.driving.speed}</Text>
                <View style={styles.speedValueRow}>
                  <Text style={styles.speedValue}>{speedKmh}</Text>
                  <Text style={styles.speedUnit}>{t.driving.kmh}</Text>
                </View>
                <View style={styles.headingPill}>
                  <Ionicons
                    name="compass-outline"
                    size={15}
                    color={theme.accent}
                  />
                  <Text style={styles.headingText}>
                    {t.driving.heading}{" "}
                    <Text style={styles.headingValue}>{headingText}</Text>
                  </Text>
                </View>
              </View>

              {/* 2-Column Metric Cards */}
              <View style={styles.metricsRow}>
                {/* Tappable Vehicles Ahead Card -> Road Ahead Radar Modal */}
                <Pressable
                  onPress={handleOpenRadar}
                  style={({ pressed }) => [
                    styles.metricCard,
                    styles.metricCardInteractive,
                    pressed && styles.metricCardPressed,
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel={`${t.driving.vehiclesAhead}: ${serviceState.vehiclesAhead}`}
                  accessibilityHint={t.driving.tapToViewRadar}
                >
                  <View style={styles.metricHeaderRow}>
                    <View
                      style={[
                        styles.metricIconBadge,
                        { backgroundColor: theme.accentBg },
                      ]}
                    >
                      <Ionicons
                        name="car-outline"
                        size={17}
                        color={theme.accent}
                      />
                    </View>
                    <View style={styles.radarHintPill}>
                      <Ionicons
                        name="radio-outline"
                        size={12}
                        color={theme.accent}
                      />
                      <Ionicons
                        name="chevron-forward"
                        size={12}
                        color={theme.accent}
                      />
                    </View>
                  </View>
                  <Text style={styles.metricLabel} numberOfLines={1}>
                    {t.driving.vehiclesAhead}
                  </Text>
                  <Text style={styles.metricValue}>
                    {serviceState.vehiclesAhead}
                  </Text>
                  <Text style={styles.metricSub} numberOfLines={1}>
                    {vehiclesAheadSubtitle}
                  </Text>
                </Pressable>

                <View style={styles.metricCard}>
                  <View style={styles.metricHeaderRow}>
                    <View
                      style={[
                        styles.metricIconBadge,
                        {
                          backgroundColor:
                            visibilityM !== null
                              ? theme.warningBg
                              : theme.surfaceMuted,
                        },
                      ]}
                    >
                      <Ionicons
                        name={
                          visibilityM !== null ? "eye-outline" : "radio-outline"
                        }
                        size={17}
                        color={
                          visibilityM !== null
                            ? theme.warning
                            : hasLiveAccuracy
                              ? getSignalBarColor(
                                  serviceState.gpsSignalBars,
                                  theme
                                )
                              : theme.textMuted
                        }
                      />
                    </View>

                    {visibilityM !== null ? (
                      <View style={styles.signalInlinePill}>
                        <SignalBars
                          bars={serviceState.gpsSignalBars}
                          size="sm"
                          theme={theme}
                          accessibilityLabel={gpsQualityLabel}
                        />
                        {hasLiveAccuracy && (
                          <Text style={styles.signalInlineText}>
                            ±{Math.round(serviceState.telemetry.acc)}
                            {t.driving.metersUnit}
                          </Text>
                        )}
                      </View>
                    ) : (
                      <SignalBars
                        bars={serviceState.gpsSignalBars}
                        size="md"
                        theme={theme}
                        accessibilityLabel={gpsQualityLabel}
                      />
                    )}
                  </View>
                  <Text style={styles.metricLabel} numberOfLines={1}>
                    {visibilityM !== null
                      ? t.driving.visibility
                      : t.driving.gpsSignal}
                  </Text>
                  <Text style={styles.metricValue}>
                    {visibilityM !== null
                      ? `${Math.round(visibilityM)}${t.driving.metersUnit}`
                      : hasLiveAccuracy
                        ? `±${Math.round(serviceState.telemetry.acc)}${t.driving.metersUnit}`
                        : "—"}
                  </Text>
                  <Text style={styles.metricSub} numberOfLines={1}>
                    {gpsQualityLabel}
                  </Text>
                </View>
              </View>

              {/* 2×2 Report Hazard Card */}
              <View style={styles.hazardCard}>
                <View style={styles.hazardHeaderRow}>
                  <Text style={styles.hazardSectionTitle} numberOfLines={1}>
                    {t.hazards.reportHazard}
                  </Text>
                  {hazardToast && (
                    <View
                      style={[
                        styles.toastPill,
                        hazardToast.tone === "warning"
                          ? styles.toastWarning
                          : styles.toastSuccess,
                      ]}
                    >
                      <Ionicons
                        name={
                          hazardToast.tone === "warning"
                            ? "cloud-offline-outline"
                            : "checkmark-circle-outline"
                        }
                        size={12}
                        color={
                          hazardToast.tone === "warning"
                            ? theme.warningText
                            : theme.successText
                        }
                      />
                      <Text
                        style={[
                          styles.toastText,
                          {
                            color:
                              hazardToast.tone === "warning"
                                ? theme.warningText
                                : theme.successText,
                          },
                        ]}
                        numberOfLines={1}
                      >
                        {hazardToast.message}
                      </Text>
                    </View>
                  )}
                </View>

                <View style={styles.hazardGrid}>
                  <View style={styles.hazardRow}>
                    {hazardTiles.slice(0, 2).map((tile) => (
                      <Pressable
                        key={tile.kind}
                        onPress={() => handleReportHazard(tile.kind)}
                        style={({ pressed }) => [
                          styles.hazardTile,
                          pressed && styles.hazardTilePressed,
                        ]}
                        accessibilityRole="button"
                      >
                        <View
                          style={[
                            styles.hazardTileIcon,
                            { backgroundColor: tile.iconBg },
                          ]}
                        >
                          <Ionicons
                            name={tile.icon}
                            size={18}
                            color={tile.iconColor}
                          />
                        </View>
                        <Text style={styles.hazardTileLabel} numberOfLines={1}>
                          {tile.label}
                        </Text>
                      </Pressable>
                    ))}
                  </View>

                  <View style={styles.hazardRow}>
                    {hazardTiles.slice(2, 4).map((tile) => (
                      <Pressable
                        key={tile.kind}
                        onPress={() => handleReportHazard(tile.kind)}
                        style={({ pressed }) => [
                          styles.hazardTile,
                          pressed && styles.hazardTilePressed,
                        ]}
                        accessibilityRole="button"
                      >
                        <View
                          style={[
                            styles.hazardTileIcon,
                            { backgroundColor: tile.iconBg },
                          ]}
                        >
                          <Ionicons
                            name={tile.icon}
                            size={18}
                            color={tile.iconColor}
                          />
                        </View>
                        <Text style={styles.hazardTileLabel} numberOfLines={1}>
                          {tile.label}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                </View>
              </View>

              {/* Stop Driving Button */}
              <Pressable
                onPress={handleStopDriving}
                style={({ pressed }) => [
                  styles.stopBtn,
                  pressed && styles.btnPressed,
                ]}
                accessibilityRole="button"
              >
                <Ionicons
                  name="stop-circle-outline"
                  size={21}
                  color="#FFFFFF"
                />
                <Text style={styles.stopBtnText}>{t.driving.stopDriving}</Text>
              </Pressable>
            </View>
          )}
        </View>
      </View>

      <RoadAheadModal
        visible={radarOpen}
        onClose={() => setRadarOpen(false)}
        serviceState={serviceState}
      />

      <SettingsModal
        visible={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        audioState={audioState}
        serviceState={serviceState}
      />
    </View>
  );
}

function createStyles(
  theme: AppTheme,
  isCompact: boolean,
  hasAlert: boolean,
  isTightStack: boolean
) {
  const isDark = theme.mode === "dark";

  const cardShadow = Platform.select({
    ios: {
      shadowColor: "#0B1220",
      shadowOffset: { width: 0, height: 6 },
      shadowOpacity: isDark ? 0 : 0.05,
      shadowRadius: 14,
    },
    android: {
      elevation: isDark ? 0 : 2,
    },
    default: {},
  });

  return StyleSheet.create({
    root: {
      flex: 1,
      backgroundColor: theme.bg,
    },
    topBar: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingHorizontal: 18,
      paddingBottom: isCompact ? 8 : 10,
      maxWidth: 520,
      width: "100%",
      alignSelf: "center",
    },
    brandRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      flex: 1,
      minWidth: 0,
      paddingRight: 10,
    },
    topLogoFrame: {
      width: 28,
      height: 28,
      borderRadius: 8,
      overflow: "hidden",
      backgroundColor: "#0B1220",
      borderWidth: 1,
      borderColor: isDark
        ? "rgba(52, 211, 153, 0.35)"
        : "rgba(15, 23, 42, 0.10)",
    },
    topLogoImage: {
      width: "100%",
      height: "100%",
    },
    brandBlock: {
      flex: 1,
      minWidth: 0,
      gap: 1,
    },
    brandTitle: {
      fontSize: isCompact ? 17 : 19,
      fontWeight: "800",
      letterSpacing: -0.4,
      color: theme.brand,
    },
    statusRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 5,
    },
    statusDot: {
      width: 7,
      height: 7,
      borderRadius: 3.5,
    },
    statusLabel: {
      fontSize: 11.5,
      fontWeight: "600",
      color: theme.textSecondary,
    },
    topIconActions: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
    },
    circleIconBtn: {
      width: isCompact ? 36 : 38,
      height: isCompact ? 36 : 38,
      borderRadius: isCompact ? 18 : 19,
      backgroundColor: theme.surface,
      borderWidth: 1,
      borderColor: theme.border,
      alignItems: "center",
      justifyContent: "center",
      ...Platform.select({
        ios: {
          shadowColor: "#0B1220",
          shadowOffset: { width: 0, height: 3 },
          shadowOpacity: isDark ? 0 : 0.05,
          shadowRadius: 8,
        },
        android: {
          elevation: isDark ? 0 : 1,
        },
        default: {},
      }),
    },
    circleIconBtnMuted: {
      backgroundColor: theme.dangerBg,
      borderColor: theme.dangerBorder,
    },
    mainArea: {
      flex: 1,
      paddingHorizontal: 18,
      paddingTop: 2,
    },
    contentInner: {
      flex: 1,
      width: "100%",
      maxWidth: 480,
      alignSelf: "center",
      justifyContent: "space-between",
      gap: isTightStack ? 8 : isCompact ? 9 : 12,
    },

    /* Alert Banner */
    alertBanner: {
      borderRadius: 20,
      paddingHorizontal: isCompact ? 13 : 16,
      paddingVertical: isTightStack ? 9 : isCompact ? 11 : 13,
      borderWidth: 1.5,
      gap: isTightStack ? 4 : 6,
      shadowColor: "#991B1B",
      shadowOffset: { width: 0, height: 8 },
      shadowOpacity: 0.25,
      shadowRadius: 16,
      elevation: 7,
    },
    alertAdvisory: {
      backgroundColor: "#B45309",
      borderColor: "rgba(253, 230, 138, 0.5)",
      shadowColor: "#B45309",
    },
    alertWarning: {
      backgroundColor: "#B91C1C",
      borderColor: "rgba(254, 202, 202, 0.45)",
      shadowColor: "#B91C1C",
    },
    alertSoftened: {
      opacity: 0.84,
    },
    alertHeaderRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 8,
    },
    alertUrgencyPill: {
      flexDirection: "row",
      alignItems: "center",
      gap: 5,
      backgroundColor: "rgba(0, 0, 0, 0.22)",
      paddingHorizontal: 9,
      paddingVertical: 4,
      borderRadius: 999,
      flexShrink: 1,
    },
    alertUrgencyText: {
      fontSize: 10.5,
      fontWeight: "800",
      letterSpacing: 0.45,
      textTransform: "uppercase",
      color: "#FFFFFF",
    },
    alertDistanceRow: {
      flexDirection: "row",
      alignItems: "baseline",
      gap: 5,
    },
    alertDistanceValue: {
      fontSize: isCompact ? 34 : 40,
      lineHeight: isCompact ? 36 : 42,
      fontWeight: "800",
      color: "#FFFFFF",
      letterSpacing: -1.2,
      fontVariant: ["tabular-nums"],
      includeFontPadding: false,
    },
    alertDistanceUnit: {
      fontSize: isCompact ? 13 : 15,
      fontWeight: "700",
      color: "rgba(255, 255, 255, 0.9)",
    },
    alertCaptionBlock: {
      gap: 1,
    },
    alertPrimaryCaption: {
      fontSize: isCompact ? 14.5 : 15.5,
      lineHeight: isCompact ? 19 : 20,
      fontWeight: "700",
      color: "#FFFFFF",
    },
    alertSecondaryCaption: {
      fontSize: 12,
      lineHeight: 16,
      fontWeight: "500",
      color: "rgba(255, 255, 255, 0.82)",
    },
    alertPhysicsRow: {
      flexDirection: "row",
      alignItems: "center",
      flexWrap: "wrap",
      gap: 5,
    },
    alertPhysicsChip: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      backgroundColor: "rgba(255, 255, 255, 0.18)",
      borderWidth: 1,
      borderColor: "rgba(255, 255, 255, 0.28)",
      paddingHorizontal: 8,
      paddingVertical: 2.5,
      borderRadius: 999,
    },
    alertPhysicsText: {
      fontSize: 10.5,
      fontWeight: "700",
      color: "#FFFFFF",
      fontVariant: ["tabular-nums"],
    },
    alertCurveLimitedChip: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      backgroundColor: "rgba(217, 119, 6, 0.42)",
      borderWidth: 1,
      borderColor: "rgba(253, 230, 138, 0.65)",
      paddingHorizontal: 8,
      paddingVertical: 2.5,
      borderRadius: 999,
    },
    alertCurveLimitedText: {
      fontSize: 10.5,
      fontWeight: "800",
      color: "#FEF3C7",
    },
    alertFooterRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 8,
      marginTop: 1,
    },
    alertMetaChip: {
      backgroundColor: "rgba(0, 0, 0, 0.2)",
      paddingHorizontal: 9,
      paddingVertical: 4,
      borderRadius: 999,
      flexShrink: 1,
    },
    alertMetaText: {
      fontSize: 11,
      fontWeight: "600",
      color: "rgba(255, 255, 255, 0.92)",
    },
    ackButton: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      backgroundColor: "#FFFFFF",
      paddingHorizontal: 13,
      paddingVertical: 6,
      borderRadius: 999,
      minHeight: 32,
      shadowColor: "#000000",
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.14,
      shadowRadius: 5,
      elevation: 3,
    },
    ackButtonText: {
      fontSize: 12.5,
      fontWeight: "800",
      color: "#0F172A",
    },

    /* Standby State */
    standbyBody: {
      flex: 1,
      justifyContent: "space-between",
      paddingVertical: isCompact ? 8 : 18,
    },
    standbyHero: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      paddingBottom: isCompact ? 8 : 20,
    },
    radarStage: {
      width: isCompact ? 156 : 176,
      height: isCompact ? 156 : 176,
      alignItems: "center",
      justifyContent: "center",
      marginBottom: isCompact ? 18 : 24,
    },
    radarRingOuter: {
      position: "absolute",
      width: isCompact ? 136 : 152,
      height: isCompact ? 136 : 152,
      borderRadius: isCompact ? 68 : 76,
      backgroundColor: isDark
        ? "rgba(16, 185, 129, 0.16)"
        : "rgba(5, 150, 105, 0.12)",
    },
    radarRingInner: {
      position: "absolute",
      width: isCompact ? 114 : 128,
      height: isCompact ? 114 : 128,
      borderRadius: isCompact ? 57 : 64,
      borderWidth: 1.5,
      borderColor: isDark
        ? "rgba(52, 211, 153, 0.35)"
        : "rgba(5, 150, 105, 0.28)",
    },
    standbyShieldCircle: {
      width: isCompact ? 96 : 108,
      height: isCompact ? 96 : 108,
      borderRadius: isCompact ? 48 : 54,
      alignItems: "center",
      justifyContent: "center",
      shadowColor: "#047857",
      shadowOffset: { width: 0, height: 14 },
      shadowOpacity: isDark ? 0.55 : 0.32,
      shadowRadius: 24,
      elevation: 10,
    },
    standbyLogoFrame: {
      width: 68,
      height: 68,
      borderRadius: 18,
      overflow: "hidden",
      backgroundColor: "#0B1220",
      borderWidth: 1.5,
      borderColor: "rgba(255, 255, 255, 0.35)",
    },
    standbyLogoImage: {
      width: "100%",
      height: "100%",
    },
    standbyTitle: {
      fontSize: isCompact ? 25 : 28,
      lineHeight: isCompact ? 31 : 34,
      fontWeight: "800",
      letterSpacing: -0.6,
      color: theme.textPrimary,
      textAlign: "center",
      marginBottom: 8,
    },
    standbySubtitle: {
      fontSize: isCompact ? 14 : 15,
      lineHeight: isCompact ? 20 : 22,
      color: theme.textSecondary,
      textAlign: "center",
      paddingHorizontal: 14,
      maxWidth: 380,
    },
    standbyActionBlock: {
      gap: 12,
    },
    startBtnWrapper: {
      borderRadius: 18,
      shadowColor: "#047857",
      shadowOffset: { width: 0, height: 10 },
      shadowOpacity: isDark ? 0.5 : 0.28,
      shadowRadius: 18,
      elevation: 7,
    },
    startBtnGradient: {
      minHeight: isCompact ? 56 : 62,
      borderRadius: 18,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 10,
      paddingHorizontal: 24,
    },
    startBtnText: {
      fontSize: 17.5,
      fontWeight: "800",
      color: "#FFFFFF",
      letterSpacing: 0.2,
    },
    lockNoteRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 6,
      paddingHorizontal: 12,
    },
    lockNoteText: {
      fontSize: 12.5,
      fontWeight: "500",
      color: theme.textMuted,
      textAlign: "center",
    },

    /* Active Driving State */
    drivingBody: {
      flex: 1,
      justifyContent: "space-between",
      gap: isTightStack ? 7 : isCompact ? 9 : 12,
    },
    statusSection: {
      gap: isCompact ? 6 : 8,
    },
    capsulesRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      flexWrap: "wrap",
      gap: 7,
    },
    protectionCapsule: {
      flexDirection: "row",
      alignItems: "center",
      gap: 7,
      paddingHorizontal: 12,
      paddingVertical: isCompact ? 5 : 6,
      borderRadius: 999,
      backgroundColor: theme.successBg,
      borderWidth: 1,
      borderColor: theme.successBorder,
    },
    liveDot: {
      width: 7,
      height: 7,
      borderRadius: 3.5,
      backgroundColor: theme.success,
    },
    protectionCapsuleText: {
      fontSize: 11.5,
      fontWeight: "700",
      color: theme.successText,
      letterSpacing: 0.1,
    },
    fogCapsule: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      paddingHorizontal: 10,
      paddingVertical: isCompact ? 5 : 6,
      borderRadius: 999,
      backgroundColor: theme.warningBg,
      borderWidth: 1,
      borderColor: theme.warningBorder,
    },
    fogCapsuleText: {
      fontSize: 11.5,
      fontWeight: "700",
      color: theme.warningText,
    },

    /* Compact Single-Line Telemetry Fallback Banner */
    fallbackBanner: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      borderRadius: 14,
      borderWidth: 1,
      paddingHorizontal: 11,
      paddingVertical: isCompact ? 6 : 8,
    },
    fallbackBannerWarning: {
      backgroundColor: theme.warningBg,
      borderColor: theme.warningBorder,
    },
    fallbackBannerDanger: {
      backgroundColor: theme.dangerBg,
      borderColor: theme.dangerBorder,
    },
    fallbackTextCol: {
      flex: 1,
      minWidth: 0,
      gap: 1,
    },
    fallbackTitle: {
      fontSize: 12,
      fontWeight: "800",
      letterSpacing: -0.1,
      flexShrink: 1,
    },
    fallbackQueueInline: {
      fontSize: 10.5,
      fontWeight: "600",
      color: theme.textSecondary,
      fontVariant: ["tabular-nums"],
    },
    fallbackRetryBtn: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: 999,
      borderWidth: 1,
      minHeight: 26,
    },
    fallbackRetryText: {
      fontSize: 11,
      fontWeight: "700",
    },

    /* Speedometer Hero Card */
    speedCard: {
      backgroundColor: theme.surface,
      borderRadius: 24,
      borderWidth: 1,
      borderColor: theme.border,
      paddingVertical: hasAlert && isCompact ? 9 : isCompact ? 12 : 18,
      paddingHorizontal: 18,
      alignItems: "center",
      gap: isTightStack ? 2 : 4,
      ...cardShadow,
    },
    speedLabel: {
      fontSize: 11,
      fontWeight: "800",
      letterSpacing: 1.3,
      textTransform: "uppercase",
      color: theme.textMuted,
    },
    speedValueRow: {
      flexDirection: "row",
      alignItems: "baseline",
      justifyContent: "center",
      gap: 6,
    },
    speedValue: {
      fontSize: hasAlert && isCompact ? 48 : isCompact ? 56 : 68,
      lineHeight: hasAlert && isCompact ? 52 : isCompact ? 60 : 72,
      fontWeight: "800",
      color: theme.textPrimary,
      letterSpacing: -2.4,
      fontVariant: ["tabular-nums"],
      includeFontPadding: false,
    },
    speedUnit: {
      fontSize: isCompact ? 16 : 18,
      fontWeight: "700",
      color: theme.textSecondary,
    },
    headingPill: {
      flexDirection: "row",
      alignItems: "center",
      gap: 5,
      backgroundColor: theme.surfaceMuted,
      paddingHorizontal: 12,
      paddingVertical: 5,
      borderRadius: 999,
      marginTop: 2,
    },
    headingText: {
      fontSize: 12.5,
      fontWeight: "600",
      color: theme.textSecondary,
    },
    headingValue: {
      color: theme.textPrimary,
      fontWeight: "700",
      fontVariant: ["tabular-nums"],
    },

    /* 2-Column Metrics */
    metricsRow: {
      flexDirection: "row",
      gap: 10,
    },
    metricCard: {
      flex: 1,
      backgroundColor: theme.surface,
      borderRadius: 20,
      borderWidth: 1,
      borderColor: theme.border,
      padding: isCompact ? 11 : 13,
      gap: 2,
      ...cardShadow,
    },
    metricCardInteractive: {
      borderColor: isDark
        ? "rgba(16, 185, 129, 0.30)"
        : "rgba(5, 150, 105, 0.24)",
    },
    metricCardPressed: {
      opacity: 0.85,
      transform: [{ scale: 0.985 }],
    },
    metricHeaderRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 6,
      marginBottom: isCompact ? 3 : 4,
    },
    metricIconBadge: {
      width: isCompact ? 32 : 34,
      height: isCompact ? 32 : 34,
      borderRadius: 10,
      alignItems: "center",
      justifyContent: "center",
    },
    radarHintPill: {
      flexDirection: "row",
      alignItems: "center",
      gap: 1,
      paddingHorizontal: 6,
      paddingVertical: 4,
      borderRadius: 999,
      backgroundColor: theme.accentBg,
    },
    signalInlinePill: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      paddingHorizontal: 7,
      paddingVertical: 4,
      borderRadius: 999,
      backgroundColor: theme.surfaceMuted,
      borderWidth: 1,
      borderColor: theme.border,
    },
    signalInlineText: {
      fontSize: 10.5,
      fontWeight: "700",
      color: theme.textSecondary,
      fontVariant: ["tabular-nums"],
    },
    metricLabel: {
      fontSize: 11.5,
      fontWeight: "700",
      color: theme.textSecondary,
    },
    metricValue: {
      fontSize: isCompact ? 22 : 26,
      lineHeight: isCompact ? 26 : 30,
      fontWeight: "800",
      color: theme.textPrimary,
      letterSpacing: -0.5,
      fontVariant: ["tabular-nums"],
      includeFontPadding: false,
    },
    metricSub: {
      fontSize: 11,
      fontWeight: "500",
      color: theme.textMuted,
    },

    /* 2x2 Report Hazard Card */
    hazardCard: {
      backgroundColor: theme.surface,
      borderRadius: 20,
      borderWidth: 1,
      borderColor: theme.border,
      padding: isCompact ? 11 : 13,
      gap: isTightStack ? 7 : 9,
      ...cardShadow,
    },
    hazardHeaderRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 8,
      minHeight: 20,
    },
    hazardSectionTitle: {
      fontSize: 12.5,
      fontWeight: "800",
      color: theme.textPrimary,
      letterSpacing: -0.1,
      paddingHorizontal: 2,
      flexShrink: 0,
    },
    toastPill: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: 999,
      borderWidth: 1,
      flexShrink: 1,
    },
    toastSuccess: {
      backgroundColor: theme.successBg,
      borderColor: theme.successBorder,
    },
    toastWarning: {
      backgroundColor: theme.warningBg,
      borderColor: theme.warningBorder,
    },
    toastText: {
      fontSize: 10.5,
      fontWeight: "700",
      flexShrink: 1,
    },
    hazardGrid: {
      gap: isTightStack ? 7 : 8,
    },
    hazardRow: {
      flexDirection: "row",
      gap: isTightStack ? 7 : 8,
    },
    hazardTile: {
      flex: 1,
      minHeight: hasAlert && isCompact ? 56 : isCompact ? 66 : 76,
      backgroundColor: isDark ? theme.surfaceMuted : "#F7F9FB",
      borderRadius: 15,
      borderWidth: 1,
      borderColor: theme.border,
      paddingHorizontal: 8,
      paddingVertical: hasAlert && isCompact ? 6 : isCompact ? 8 : 10,
      alignItems: "center",
      justifyContent: "center",
      gap: hasAlert && isCompact ? 4 : 6,
    },
    hazardTilePressed: {
      opacity: 0.78,
      transform: [{ scale: 0.975 }],
    },
    hazardTileIcon: {
      width: 34,
      height: 34,
      borderRadius: 17,
      alignItems: "center",
      justifyContent: "center",
    },
    hazardTileLabel: {
      fontSize: 12.5,
      lineHeight: 16,
      fontWeight: "700",
      color: theme.textPrimary,
      textAlign: "center",
    },

    /* Stop Button */
    stopBtn: {
      minHeight: isCompact ? 50 : 54,
      borderRadius: 16,
      backgroundColor: theme.stopBtnBg,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 8,
      paddingHorizontal: 22,
      shadowColor: "#DC2626",
      shadowOffset: { width: 0, height: 6 },
      shadowOpacity: isDark ? 0.4 : 0.22,
      shadowRadius: 12,
      elevation: 5,
    },
    stopBtnText: {
      fontSize: 16,
      fontWeight: "800",
      color: "#FFFFFF",
      letterSpacing: 0.2,
    },
    btnPressed: {
      opacity: 0.92,
      transform: [{ scale: 0.985 }],
    },
    pressed: {
      opacity: 0.8,
    },
  });
}
