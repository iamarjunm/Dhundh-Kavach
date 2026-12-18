import React, { useEffect, useRef, useState } from "react";
import {
  Animated,
  Easing,
  Platform,
  Pressable,
  SafeAreaView,
  ScrollView,
  StatusBar as RNStatusBar,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { StatusBar } from "expo-status-bar";
import {
  MANUAL_KIND_LABELS,
  type AlertFrame,
  type AlertUrgency,
  type DriverLanguage,
  type ManualKind,
  getClipCaption,
  msToKmh,
} from "@dhundh-kavach/shared";
import { WSS_URL } from "../config/env";
import {
  type AudioAlertServiceState,
  audioAlertService,
  resolveClipAsset,
} from "../services/audioAlertService";
import {
  type BackgroundLocationState,
  backgroundLocationService,
} from "../services/backgroundLocationService";
import type { ConnectionState } from "../services/wsClient";

const MANUAL_REPORT_TILES: ReadonlyArray<{
  kind: ManualKind;
  shortLabel: string;
  accentColor: string;
  bgColor: string;
  borderColor: string;
}> = [
  {
    kind: "accident",
    shortLabel: "Accident",
    accentColor: "#FCA5A5",
    bgColor: "rgba(220, 38, 38, 0.14)",
    borderColor: "rgba(239, 68, 68, 0.35)",
  },
  {
    kind: "stopped",
    shortLabel: "Stopped",
    accentColor: "#FDBA74",
    bgColor: "rgba(234, 88, 12, 0.14)",
    borderColor: "rgba(249, 115, 22, 0.35)",
  },
  {
    kind: "object",
    shortLabel: "Object",
    accentColor: "#FDE047",
    bgColor: "rgba(202, 138, 4, 0.14)",
    borderColor: "rgba(234, 179, 8, 0.35)",
  },
  {
    kind: "fog",
    shortLabel: "Thick Fog",
    accentColor: "#BAE6FD",
    bgColor: "rgba(14, 165, 233, 0.14)",
    borderColor: "rgba(56, 189, 248, 0.35)",
  },
];

const URGENCY_RANK: Record<AlertUrgency, number> = {
  advisory: 1,
  warning: 2,
  critical: 3,
};

function getConnectionDisplay(
  state: ConnectionState,
  reconnectAttempt: number,
  closeCode: number | null
): { label: string; color: string; pillBg: string; pillBorder: string } {
  if (state === "CONNECTED") {
    return {
      label: "Connected",
      color: "#22C55E",
      pillBg: "rgba(22, 163, 74, 0.14)",
      pillBorder: "rgba(34, 197, 94, 0.35)",
    };
  }
  if (state === "CONNECTING" || state === "RECONNECTING") {
    const suffix = reconnectAttempt > 0 ? ` (${reconnectAttempt})` : "";
    return {
      label: `Reconnecting${suffix}`,
      color: "#F59E0B",
      pillBg: "rgba(245, 158, 11, 0.14)",
      pillBorder: "rgba(245, 158, 11, 0.35)",
    };
  }
  if (state === "ERROR") {
    return {
      label: closeCode ? `Error ${closeCode}` : "Error",
      color: "#F87171",
      pillBg: "rgba(220, 38, 38, 0.22)",
      pillBorder: "rgba(248, 113, 113, 0.55)",
    };
  }
  return {
    label: "Offline",
    color: "#EF4444",
    pillBg: "rgba(239, 68, 68, 0.12)",
    pillBorder: "rgba(239, 68, 68, 0.28)",
  };
}

function getUrgencyBadgeLabel(
  alert: AlertFrame,
  audioState: AudioAlertServiceState
): string {
  const urgencyWord = alert.urgency.toUpperCase();
  if (audioState.muted) {
    return `${urgencyWord} • MUTED`;
  }
  if (
    alert.urgency === "critical" &&
    audioState.repeatingCriticalHazardIds.includes(alert.hazardId)
  ) {
    return "CRITICAL • 4s REPEAT";
  }
  if (
    audioState.isPlaying &&
    audioState.activeAlert?.alertId === alert.alertId
  ) {
    return `${urgencyWord} • VOICE`;
  }
  return urgencyWord;
}

function getAudioPreloadSummary(audioState: AudioAlertServiceState): string {
  if (audioState.preloaded) {
    return "3 / 3 MP3 tracks preloaded";
  }
  return "0 / 3 preloaded (visual fallback active)";
}

function formatShortSid(sid: string): string {
  return sid.length > 8 ? `${sid.slice(0, 8)}…` : sid;
}

export function DriverHUD(): React.JSX.Element {
  const flashAnim = useRef(new Animated.Value(0)).current;
  const standbyPulseAnim = useRef(new Animated.Value(0)).current;
  const liveDotAnim = useRef(new Animated.Value(0)).current;

  const [serviceState, setServiceState] = useState<BackgroundLocationState>(() =>
    backgroundLocationService.getState()
  );
  const [audioState, setAudioState] = useState<AudioAlertServiceState>(() =>
    audioAlertService.getState()
  );
  const [activeAlert, setActiveAlert] = useState<AlertFrame | null>(null);
  const [diagnosticsExpanded, setDiagnosticsExpanded] = useState(false);
  const [demoToolsExpanded, setDemoToolsExpanded] = useState(false);

  useEffect(() => {
    void audioAlertService.preloadAll();

    const unsubService = backgroundLocationService.subscribe((nextState) => {
      setServiceState(nextState);
    });

    const unsubAudio = audioAlertService.subscribe((nextAudio) => {
      setAudioState(nextAudio);
    });

    const unsubAlert = backgroundLocationService.onAlert((alert) => {
      setActiveAlert((prev) => {
        if (!prev || prev.hazardId === alert.hazardId) {
          return alert;
        }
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
      unsubClear();
      unsubAlert();
      unsubAudio();
      unsubService();
    };
  }, []);

  useEffect(() => {
    if (!serviceState.isDriving) {
      setActiveAlert(null);
      setDemoToolsExpanded(false);
      audioAlertService.clearAll();
    }
  }, [serviceState.isDriving]);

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
          duration: 380,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: false,
        }),
        Animated.timing(flashAnim, {
          toValue: 0,
          duration: 380,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: false,
        }),
      ])
    );

    loop.start();
    return () => {
      loop.stop();
    };
  }, [activeAlert, flashAnim]);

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
          duration: 1800,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
        Animated.timing(standbyPulseAnim, {
          toValue: 0,
          duration: 1800,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
      ])
    );

    loop.start();
    return () => {
      loop.stop();
    };
  }, [serviceState.isDriving, standbyPulseAnim]);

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
          duration: 950,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
        Animated.timing(liveDotAnim, {
          toValue: 0,
          duration: 950,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
      ])
    );

    loop.start();
    return () => {
      loop.stop();
    };
  }, [serviceState.isDriving, liveDotAnim]);

  const handleToggleDriving = () => {
    if (!serviceState.isDriving) {
      // Unlock audio synchronously inside the user gesture before starting drive.
      audioAlertService.unlockAudio();
      void backgroundLocationService.startDriving();
      return;
    }

    setActiveAlert(null);
    audioAlertService.clearAll();
    void backgroundLocationService.stopDriving();
  };

  const handleToggleLanguage = () => {
    const nextLang: DriverLanguage = serviceState.lang === "hi" ? "en" : "hi";
    backgroundLocationService.setLanguage(nextLang);
  };

  const handleReportManualHazard = (kind: ManualKind) => {
    backgroundLocationService.sendManualHazard(kind);
  };

  const handleDemoBrake = () => {
    backgroundLocationService.triggerDemoBrake();
  };

  const handleDemoCrash = () => {
    backgroundLocationService.triggerDemoCrash();
  };

  const handleAcknowledgeAlert = () => {
    if (!activeAlert) return;
    audioAlertService.acknowledgeHazard(activeAlert.hazardId);
    setActiveAlert(null);
  };

  const handleToggleMute = () => {
    audioAlertService.toggleMuted();
  };

  const {
    isDriving,
    connectionState,
    reconnectAttempt,
    lastCloseCode,
    connectionErrorMessage,
    lang,
    sid,
    seq,
    queuedHazardsCount,
    telemetry,
    config,
    vehiclesAhead,
    lastError,
    lastHeartbeatTime,
    hasGpsFix,
    lastHazardNotice,
  } = serviceState;

  const statusDisplay = getConnectionDisplay(
    connectionState,
    reconnectAttempt,
    lastCloseCode
  );

  const criticalBannerBg = flashAnim.interpolate({
    inputRange: [0, 1],
    outputRange: ["#7F1D1D", "#DC2626"],
  });

  const criticalBannerBorder = flashAnim.interpolate({
    inputRange: [0, 1],
    outputRange: ["#FCA5A5", "#FFFFFF"],
  });

  const pulseRingScale = standbyPulseAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [1, 1.24],
  });

  const pulseRingOpacity = standbyPulseAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [0.55, 0.12],
  });

  const liveDotScale = liveDotAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [1, 1.35],
  });

  const liveDotOpacity = liveDotAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [1, 0.45],
  });

  const displaySpeedKmh = msToKmh(telemetry.speed);
  const headingLabel =
    telemetry.heading === null
      ? "Heading —"
      : `Heading ${Math.round(telemetry.heading)}°`;

  const hasVisibility = config.visibilityM !== null;
  const isLowConfidence = activeAlert !== null && activeAlert.confidence < 0.5;
  const alertCaptions = activeAlert
    ? getClipCaption(activeAlert.clipKey, activeAlert.manualKind)
    : null;
  const primaryCaption =
    alertCaptions && (lang === "hi" ? alertCaptions.hi : alertCaptions.en);
  const secondaryCaption =
    alertCaptions && (lang === "hi" ? alertCaptions.en : alertCaptions.hi);
  const manualTitle =
    activeAlert?.kind === "manual" && activeAlert.manualKind
      ? MANUAL_KIND_LABELS[activeAlert.manualKind].title
      : null;

  return (
    <SafeAreaView style={styles.safeArea}>
      <StatusBar style="light" />
      <ScrollView
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        {/* 1. Minimal Top Bar */}
        <View style={styles.topBar}>
          <Text style={styles.brandTitle}>Dhundh Kavach</Text>

          <View style={styles.topBarPills}>
            <Pressable
              style={({ pressed }) => [
                styles.compactPill,
                styles.langPill,
                pressed && styles.pillPressed,
              ]}
              onPress={handleToggleLanguage}
              accessibilityRole="button"
              accessibilityLabel={`Switch language, currently ${
                lang === "hi" ? "Hindi" : "English"
              }`}
            >
              <Text style={styles.langPillText}>
                {lang === "hi" ? "HI" : "EN"}
              </Text>
            </Pressable>

            <View
              style={[
                styles.compactPill,
                {
                  backgroundColor: statusDisplay.pillBg,
                  borderColor: statusDisplay.pillBorder,
                },
              ]}
            >
              <View
                style={[
                  styles.statusDot,
                  { backgroundColor: statusDisplay.color },
                ]}
              />
              <Text style={styles.compactPillText}>{statusDisplay.label}</Text>
            </View>

            <Pressable
              style={({ pressed }) => [
                styles.compactPill,
                audioState.muted ? styles.soundPillMuted : styles.soundPillOn,
                pressed && styles.pillPressed,
              ]}
              onPress={handleToggleMute}
              accessibilityRole="button"
              accessibilityLabel={
                audioState.muted ? "Unmute audio alerts" : "Mute audio alerts"
              }
            >
              <View
                style={[
                  styles.soundDot,
                  {
                    backgroundColor: audioState.muted ? "#EF4444" : "#38BDF8",
                  },
                ]}
              />
              <Text style={styles.compactPillText}>
                {audioState.muted ? "Muted" : "Sound"}
              </Text>
            </Pressable>
          </View>
        </View>

        {/* Fatal 4400 Error Banner */}
        {connectionState === "ERROR" && connectionErrorMessage && (
          <View style={styles.protocolErrorBanner}>
            <Text style={styles.protocolErrorTitle}>
              Connection Halted ({lastCloseCode ?? "ERROR"})
            </Text>
            <Text style={styles.protocolErrorBody}>
              {connectionErrorMessage}
            </Text>
          </View>
        )}

        {/* 2. Urgency-Driven Hazard Alert Banner */}
        {activeAlert && alertCaptions && (
          <Animated.View
            style={[
              styles.alertBanner,
              activeAlert.urgency === "advisory" && styles.alertBannerAdvisory,
              activeAlert.urgency === "warning" && styles.alertBannerWarning,
              activeAlert.urgency === "critical" && {
                backgroundColor: criticalBannerBg,
                borderColor: criticalBannerBorder,
              },
              isLowConfidence && styles.alertBannerLowConfidence,
            ]}
          >
            <View style={styles.alertTopRow}>
              <View style={styles.alertAudioCuePill}>
                <View
                  style={[
                    styles.alertCueDot,
                    activeAlert.urgency === "advisory" &&
                      styles.alertCueDotAdvisory,
                  ]}
                />
                <Text style={styles.alertAudioCueText}>
                  {getUrgencyBadgeLabel(activeAlert, audioState)}
                </Text>
              </View>
              <Text style={styles.alertMetaText}>
                {activeAlert.reports}{" "}
                {activeAlert.reports === 1 ? "report" : "reports"} •{" "}
                {Math.round(activeAlert.confidence * 100)}% conf
              </Text>
            </View>

            <View style={styles.alertCalloutRow}>
              <Text style={styles.alertDistanceCallout}>
                {Math.round(activeAlert.distanceM)} m AHEAD
              </Text>
              {manualTitle && (
                <View style={styles.manualKindChip}>
                  <Text style={styles.manualKindChipText}>{manualTitle}</Text>
                </View>
              )}
            </View>

            <Text style={styles.alertPrimaryCaption}>{primaryCaption}</Text>
            <Text style={styles.alertSecondaryCaption}>{secondaryCaption}</Text>

            <Text style={styles.alertClipMeta}>
              Clip {activeAlert.clipKey} •{" "}
              {resolveClipAsset(activeAlert.clipKey).fileName}
            </Text>

            <Pressable
              style={({ pressed }) => [
                styles.acknowledgeButton,
                activeAlert.urgency === "advisory" &&
                  styles.acknowledgeButtonAdvisory,
                pressed && styles.buttonPressed,
              ]}
              onPress={handleAcknowledgeAlert}
              accessibilityRole="button"
              accessibilityLabel="Acknowledge hazard alert"
            >
              <Text
                style={[
                  styles.acknowledgeButtonText,
                  activeAlert.urgency === "advisory" &&
                    styles.acknowledgeButtonTextAdvisory,
                ]}
              >
                Acknowledge
              </Text>
            </Pressable>
          </Animated.View>
        )}

        {/* 3. Calm Standby Screen (!isDriving) OR 4. Driving Cockpit (isDriving) */}
        {!isDriving ? (
          <View style={styles.standbyWrapper}>
            <View style={styles.standbyHeroCard}>
              <View style={styles.shieldVisualWrap}>
                <Animated.View
                  style={[
                    styles.shieldPulseRing,
                    {
                      opacity: pulseRingOpacity,
                      transform: [{ scale: pulseRingScale }],
                    },
                  ]}
                />
                <View style={styles.shieldCoreCircle}>
                  <View style={styles.shieldEmblemOuter}>
                    <View style={styles.shieldEmblemInner} />
                  </View>
                </View>
              </View>

              <Text style={styles.standbyHeadline}>Fog Shield Ready</Text>
              <Text style={styles.standbySubtitle}>
                Tap below before entering dense fog for calm Hindi/English voice
                warnings and real-time hazard protection.
              </Text>

              <Pressable
                style={({ pressed }) => [
                  styles.startDrivingButton,
                  pressed && styles.buttonPressed,
                ]}
                onPress={handleToggleDriving}
                accessibilityRole="button"
                accessibilityLabel="Start Driving"
              >
                <Text style={styles.startDrivingButtonText}>Start Driving</Text>
              </Pressable>
            </View>

            {/* Collapsed-by-default Demo & Diagnostics Drawer */}
            <View style={styles.drawerCard}>
              <Pressable
                style={({ pressed }) => [
                  styles.drawerHeader,
                  pressed && styles.drawerHeaderPressed,
                ]}
                onPress={() => setDiagnosticsExpanded((prev) => !prev)}
                accessibilityRole="button"
                accessibilityState={{ expanded: diagnosticsExpanded }}
              >
                <Text style={styles.drawerTitle}>Demo & Diagnostics</Text>
                <Text style={styles.drawerChevron}>
                  {diagnosticsExpanded ? "Hide" : "Show"}
                </Text>
              </Pressable>

              {diagnosticsExpanded && (
                <View style={styles.drawerBody}>
                  <View style={styles.diagRow}>
                    <Text style={styles.diagLabel}>WebSocket Endpoint</Text>
                    <Text style={styles.diagValue} numberOfLines={1}>
                      {WSS_URL}
                    </Text>
                  </View>
                  <View style={styles.diagRow}>
                    <Text style={styles.diagLabel}>Session ID (sid)</Text>
                    <Text style={styles.diagValue}>{formatShortSid(sid)}</Text>
                  </View>
                  <View style={styles.diagRow}>
                    <Text style={styles.diagLabel}>Language</Text>
                    <Text style={styles.diagValue}>
                      {lang === "hi" ? "Hindi (hi)" : "English (en)"}
                    </Text>
                  </View>
                  <View style={styles.diagRow}>
                    <Text style={styles.diagLabel}>Audio Preload</Text>
                    <Text style={styles.diagValue}>
                      {getAudioPreloadSummary(audioState)}
                    </Text>
                  </View>
                  <View style={styles.diagRow}>
                    <Text style={styles.diagLabel}>Audio Status</Text>
                    <Text style={styles.diagValue}>
                      {audioState.lastActionStatus}
                    </Text>
                  </View>
                  <View style={styles.diagRow}>
                    <Text style={styles.diagLabel}>Config Ping Cadence</Text>
                    <Text style={styles.diagValue}>
                      {(config.pingIntervalMs / 1000).toFixed(1)}s /{" "}
                      {config.pingDistanceM}m
                    </Text>
                  </View>
                </View>
              )}
            </View>
          </View>
        ) : (
          <View style={styles.cockpitWrapper}>
            {/* Protection Active + Optional Fog Mode Pills */}
            <View style={styles.activeProtectionRow}>
              <View style={styles.protectionPill}>
                <Animated.View
                  style={[
                    styles.protectionLiveDot,
                    {
                      opacity: liveDotOpacity,
                      transform: [{ scale: liveDotScale }],
                    },
                  ]}
                />
                <Text style={styles.protectionPillText}>
                  Background Protection Active
                </Text>
              </View>

              {config.fogMode && (
                <View style={styles.fogModePill}>
                  <View style={styles.fogModeDot} />
                  <Text style={styles.fogModePillText}>Fog Mode</Text>
                </View>
              )}
            </View>

            {/* Hero Speedometer Card */}
            <View style={styles.speedHeroCard}>
              <Text style={styles.speedHeroLabel}>CURRENT SPEED</Text>
              <View style={styles.speedReadoutRow}>
                <Text style={styles.speedHeroValue}>{displaySpeedKmh}</Text>
                <Text style={styles.speedHeroUnit}>km/h</Text>
              </View>
              <Text style={styles.headingSubtitle}>{headingLabel}</Text>
            </View>

            {/* Clean 2-Column Row: Vehicles Ahead & Visibility / GPS */}
            <View style={styles.twoColRow}>
              <View style={styles.metricCard}>
                <Text style={styles.metricCardLabel}>VEHICLES AHEAD</Text>
                <Text style={styles.metricCardValue}>{vehiclesAhead}</Text>
                <View
                  style={[
                    styles.metricBadge,
                    vehiclesAhead > 0
                      ? styles.activeAheadBadge
                      : styles.clearVisibilityBadge,
                  ]}
                >
                  <Text
                    style={[
                      styles.metricBadgeText,
                      vehiclesAhead > 0
                        ? styles.activeAheadBadgeText
                        : styles.clearVisibilityBadgeText,
                    ]}
                  >
                    {vehiclesAhead > 0 ? "In corridor" : "Clear ahead"}
                  </Text>
                </View>
              </View>

              <View style={styles.metricCard}>
                <Text style={styles.metricCardLabel}>
                  {hasVisibility ? "VISIBILITY" : "GPS ACCURACY"}
                </Text>
                <Text style={styles.metricCardValue}>
                  {hasVisibility
                    ? `${Math.round(config.visibilityM as number)} m`
                    : `±${Math.round(telemetry.acc)} m`}
                </Text>
                <View
                  style={[
                    styles.metricBadge,
                    hasVisibility
                      ? styles.fogRiskBadge
                      : hasGpsFix
                        ? styles.liveGpsBadge
                        : styles.simGpsBadge,
                  ]}
                >
                  <View
                    style={[
                      styles.gpsMiniDot,
                      {
                        backgroundColor: hasVisibility
                          ? "#F59E0B"
                          : hasGpsFix
                            ? "#22C55E"
                            : "#94A3B8",
                      },
                    ]}
                  />
                  <Text
                    style={[
                      styles.metricBadgeText,
                      hasVisibility
                        ? styles.fogRiskBadgeText
                        : hasGpsFix
                          ? styles.liveGpsBadgeText
                          : styles.simGpsBadgeText,
                    ]}
                  >
                    {hasVisibility
                      ? config.fogMode
                        ? "Fog Advisory"
                        : "Reported"
                      : hasGpsFix
                        ? "Live GPS"
                        : "Standby GPS"}
                  </Text>
                </View>
              </View>
            </View>

            {/* Compact 4-Tile Manual Hazard Report Bar */}
            <View style={styles.reportSection}>
              <Text style={styles.reportSectionLabel}>REPORT HAZARD</Text>
              <View style={styles.reportTileRow}>
                {MANUAL_REPORT_TILES.map((tile) => (
                  <Pressable
                    key={tile.kind}
                    style={({ pressed }) => [
                      styles.reportTile,
                      {
                        backgroundColor: tile.bgColor,
                        borderColor: tile.borderColor,
                      },
                      pressed && styles.buttonPressed,
                    ]}
                    onPress={() => handleReportManualHazard(tile.kind)}
                    accessibilityRole="button"
                    accessibilityLabel={`Report ${MANUAL_KIND_LABELS[tile.kind].title}`}
                  >
                    <View
                      style={[
                        styles.reportTileDot,
                        { backgroundColor: tile.accentColor },
                      ]}
                    />
                    <Text
                      style={[styles.reportTileText, { color: tile.accentColor }]}
                      numberOfLines={1}
                    >
                      {tile.shortLabel}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </View>

            {/* Prominent Stop Driving Button */}
            <Pressable
              style={({ pressed }) => [
                styles.stopDrivingButton,
                pressed && styles.buttonPressed,
              ]}
              onPress={handleToggleDriving}
              accessibilityRole="button"
              accessibilityLabel="Stop Driving"
            >
              <Text style={styles.stopDrivingButtonText}>Stop Driving</Text>
            </Pressable>

            {/* Collapsed-by-default Demo Tools Drawer */}
            <View style={styles.drawerCard}>
              <Pressable
                style={({ pressed }) => [
                  styles.drawerHeader,
                  pressed && styles.drawerHeaderPressed,
                ]}
                onPress={() => setDemoToolsExpanded((prev) => !prev)}
                accessibilityRole="button"
                accessibilityState={{ expanded: demoToolsExpanded }}
              >
                <Text style={styles.drawerTitle}>Demo Tools</Text>
                <Text style={styles.drawerChevron}>
                  {demoToolsExpanded ? "Hide" : "Show"}
                </Text>
              </Pressable>

              {demoToolsExpanded && (
                <View style={styles.drawerBody}>
                  <View style={styles.demoButtonRow}>
                    <Pressable
                      style={({ pressed }) => [
                        styles.demoBrakeButton,
                        styles.demoHighButton,
                        pressed && styles.buttonPressed,
                      ]}
                      onPress={handleDemoBrake}
                      accessibilityRole="button"
                    >
                      <Text style={styles.demoBrakeButtonText}>
                        Test Two-Stage Brake
                      </Text>
                    </Pressable>

                    <Pressable
                      style={({ pressed }) => [
                        styles.demoBrakeButton,
                        styles.demoCriticalButton,
                        pressed && styles.buttonPressed,
                      ]}
                      onPress={handleDemoCrash}
                      accessibilityRole="button"
                    >
                      <Text style={styles.demoBrakeButtonText}>Test Crash</Text>
                    </Pressable>
                  </View>

                  {lastHazardNotice && (
                    <Text style={styles.brakeNoticeText}>
                      {lastHazardNotice}
                    </Text>
                  )}

                  {lastError && (
                    <Text style={styles.errorNoticeText}>
                      Last Error: {lastError.code} — {lastError.message}
                    </Text>
                  )}

                  <View style={styles.diagRow}>
                    <Text style={styles.diagLabel}>Session ID (sid)</Text>
                    <Text style={styles.diagValue}>{formatShortSid(sid)}</Text>
                  </View>
                  <View style={styles.diagRow}>
                    <Text style={styles.diagLabel}>Ping Sequence (seq)</Text>
                    <Text style={styles.diagValue}>{seq}</Text>
                  </View>
                  <View style={styles.diagRow}>
                    <Text style={styles.diagLabel}>Queued Hazards</Text>
                    <Text style={styles.diagValue}>{queuedHazardsCount}</Text>
                  </View>
                  <View style={styles.diagRow}>
                    <Text style={styles.diagLabel}>Last Heartbeat</Text>
                    <Text style={styles.diagValue}>{lastHeartbeatTime}</Text>
                  </View>
                  <View style={styles.diagRow}>
                    <Text style={styles.diagLabel}>brakeThresholdMs2</Text>
                    <Text style={styles.diagValue}>
                      {config.brakeThresholdMs2} m/s²
                    </Text>
                  </View>
                  <View style={styles.diagRow}>
                    <Text style={styles.diagLabel}>alertRadiusM</Text>
                    <Text style={styles.diagValue}>
                      {config.alertRadiusM} m
                    </Text>
                  </View>
                  <View style={styles.diagRow}>
                    <Text style={styles.diagLabel}>pingIntervalMs</Text>
                    <Text style={styles.diagValue}>
                      {config.pingIntervalMs} ms
                    </Text>
                  </View>
                  <View style={styles.diagRow}>
                    <Text style={styles.diagLabel}>WebSocket Endpoint</Text>
                    <Text style={styles.diagValue} numberOfLines={1}>
                      {WSS_URL}
                    </Text>
                  </View>
                </View>
              )}
            </View>
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

export default DriverHUD;

const TOP_SAFE_INSET =
  Platform.OS === "android" ? (RNStatusBar.currentHeight ?? 36) : 0;

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: "#050811",
    paddingTop: TOP_SAFE_INSET,
  },
  scrollContent: {
    flexGrow: 1,
    paddingHorizontal: 18,
    paddingTop: 20,
    paddingBottom: Platform.OS === "android" ? 56 : 44,
    gap: 16,
  },

  /* 1. Minimal Top Bar */
  topBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingVertical: 4,
  },
  brandTitle: {
    color: "#FFFFFF",
    fontSize: 21,
    fontWeight: "800",
    letterSpacing: -0.3,
  },
  topBarPills: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  compactPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  compactPillText: {
    color: "#F8FAFC",
    fontSize: 11,
    fontWeight: "700",
  },
  langPill: {
    backgroundColor: "#0F172A",
    borderColor: "#334155",
  },
  langPillText: {
    color: "#E2E8F0",
    fontSize: 11,
    fontWeight: "800",
    letterSpacing: 0.4,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  soundPillOn: {
    backgroundColor: "rgba(56, 189, 248, 0.12)",
    borderColor: "rgba(56, 189, 248, 0.3)",
  },
  soundPillMuted: {
    backgroundColor: "rgba(239, 68, 68, 0.18)",
    borderColor: "rgba(239, 68, 68, 0.45)",
  },
  soundDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  pillPressed: {
    opacity: 0.78,
  },

  protocolErrorBanner: {
    backgroundColor: "rgba(127, 29, 29, 0.45)",
    borderColor: "rgba(248, 113, 113, 0.55)",
    borderWidth: 1,
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 2,
  },
  protocolErrorTitle: {
    color: "#FCA5A5",
    fontSize: 12,
    fontWeight: "800",
  },
  protocolErrorBody: {
    color: "#FEE2E2",
    fontSize: 12,
    fontWeight: "600",
  },

  /* 2. Urgency-Driven Alert Banner */
  alertBanner: {
    borderRadius: 20,
    borderWidth: 2.5,
    padding: 18,
    gap: 10,
  },
  alertBannerAdvisory: {
    backgroundColor: "#78350F",
    borderColor: "#FBBF24",
  },
  alertBannerWarning: {
    backgroundColor: "#991B1B",
    borderColor: "#F87171",
  },
  alertBannerLowConfidence: {
    opacity: 0.76,
    borderWidth: 1.5,
  },
  alertTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  alertAudioCuePill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: "rgba(0, 0, 0, 0.36)",
    borderWidth: 1,
    borderColor: "rgba(255, 255, 255, 0.28)",
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  alertCueDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
    backgroundColor: "#FEF08A",
  },
  alertCueDotAdvisory: {
    backgroundColor: "#FDE68A",
  },
  alertAudioCueText: {
    color: "#FEF08A",
    fontSize: 11,
    fontWeight: "800",
    letterSpacing: 0.5,
  },
  alertMetaText: {
    color: "#FEE2E2",
    fontSize: 11,
    fontWeight: "700",
    fontVariant: ["tabular-nums"],
  },
  alertCalloutRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 10,
  },
  alertDistanceCallout: {
    color: "#FEF08A",
    fontSize: 32,
    fontWeight: "900",
    letterSpacing: 0.4,
    fontVariant: ["tabular-nums"],
  },
  manualKindChip: {
    backgroundColor: "rgba(0, 0, 0, 0.32)",
    borderWidth: 1,
    borderColor: "rgba(255, 255, 255, 0.3)",
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  manualKindChipText: {
    color: "#FFFFFF",
    fontSize: 12,
    fontWeight: "800",
    letterSpacing: 0.3,
  },
  alertPrimaryCaption: {
    color: "#FFFFFF",
    fontSize: 20,
    fontWeight: "800",
    lineHeight: 28,
  },
  alertSecondaryCaption: {
    color: "#FEE2E2",
    fontSize: 15,
    fontWeight: "600",
    lineHeight: 21,
  },
  alertClipMeta: {
    color: "rgba(255, 255, 255, 0.72)",
    fontSize: 11,
    fontWeight: "600",
  },
  acknowledgeButton: {
    marginTop: 4,
    minHeight: 54,
    backgroundColor: "#FFFFFF",
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 14,
  },
  acknowledgeButtonAdvisory: {
    backgroundColor: "#FEF3C7",
  },
  acknowledgeButtonText: {
    color: "#7F1D1D",
    fontSize: 16,
    fontWeight: "900",
    letterSpacing: 0.4,
  },
  acknowledgeButtonTextAdvisory: {
    color: "#78350F",
  },

  /* 3. Calm Standby Screen */
  standbyWrapper: {
    flex: 1,
    justifyContent: "space-between",
    gap: 18,
    paddingTop: 12,
  },
  standbyHeroCard: {
    backgroundColor: "#0B1120",
    borderRadius: 24,
    borderWidth: 1,
    borderColor: "#1E293B",
    paddingHorizontal: 22,
    paddingVertical: 32,
    alignItems: "center",
    gap: 16,
  },
  shieldVisualWrap: {
    width: 112,
    height: 112,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 4,
  },
  shieldPulseRing: {
    position: "absolute",
    width: 96,
    height: 96,
    borderRadius: 48,
    borderWidth: 2,
    borderColor: "#22C55E",
    backgroundColor: "rgba(22, 163, 74, 0.14)",
  },
  shieldCoreCircle: {
    width: 72,
    height: 72,
    borderRadius: 36,
    backgroundColor: "rgba(22, 163, 74, 0.18)",
    borderWidth: 1.5,
    borderColor: "#22C55E",
    alignItems: "center",
    justifyContent: "center",
  },
  shieldEmblemOuter: {
    width: 28,
    height: 32,
    borderTopLeftRadius: 6,
    borderTopRightRadius: 6,
    borderBottomLeftRadius: 16,
    borderBottomRightRadius: 16,
    borderWidth: 2.5,
    borderColor: "#4ADE80",
    alignItems: "center",
    justifyContent: "center",
  },
  shieldEmblemInner: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: "#4ADE80",
  },
  standbyHeadline: {
    color: "#F8FAFC",
    fontSize: 26,
    fontWeight: "800",
    letterSpacing: -0.3,
    textAlign: "center",
  },
  standbySubtitle: {
    color: "#94A3B8",
    fontSize: 14,
    lineHeight: 21,
    textAlign: "center",
    maxWidth: 320,
  },
  startDrivingButton: {
    marginTop: 8,
    width: "100%",
    minHeight: 68,
    backgroundColor: "#16A34A",
    borderRadius: 18,
    borderWidth: 1,
    borderColor: "#22C55E",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 20,
  },
  startDrivingButtonText: {
    color: "#FFFFFF",
    fontSize: 20,
    fontWeight: "800",
    letterSpacing: 0.4,
  },

  /* 4. Glanceable Driving Cockpit */
  cockpitWrapper: {
    gap: 14,
  },
  activeProtectionRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  protectionPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: "rgba(22, 163, 74, 0.14)",
    borderWidth: 1,
    borderColor: "rgba(34, 197, 94, 0.35)",
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
  },
  protectionLiveDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: "#22C55E",
  },
  protectionPillText: {
    color: "#86EFAC",
    fontSize: 12,
    fontWeight: "700",
    letterSpacing: 0.3,
  },
  fogModePill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: "rgba(245, 158, 11, 0.16)",
    borderWidth: 1,
    borderColor: "rgba(245, 158, 11, 0.45)",
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
  },
  fogModeDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
    backgroundColor: "#F59E0B",
  },
  fogModePillText: {
    color: "#FCD34D",
    fontSize: 12,
    fontWeight: "800",
    letterSpacing: 0.3,
  },
  speedHeroCard: {
    backgroundColor: "#0B1120",
    borderRadius: 24,
    borderWidth: 1,
    borderColor: "#1E293B",
    paddingVertical: 26,
    paddingHorizontal: 20,
    alignItems: "center",
    gap: 6,
  },
  speedHeroLabel: {
    color: "#64748B",
    fontSize: 11,
    fontWeight: "800",
    letterSpacing: 1.4,
  },
  speedReadoutRow: {
    flexDirection: "row",
    alignItems: "baseline",
    justifyContent: "center",
    gap: 8,
  },
  speedHeroValue: {
    color: "#FFFFFF",
    fontSize: 72,
    fontWeight: "900",
    lineHeight: 80,
    fontVariant: ["tabular-nums"],
  },
  speedHeroUnit: {
    color: "#94A3B8",
    fontSize: 18,
    fontWeight: "700",
  },
  headingSubtitle: {
    color: "#94A3B8",
    fontSize: 14,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  twoColRow: {
    flexDirection: "row",
    gap: 12,
  },
  metricCard: {
    flex: 1,
    backgroundColor: "#0B1120",
    borderRadius: 20,
    borderWidth: 1,
    borderColor: "#1E293B",
    padding: 16,
    gap: 10,
    justifyContent: "space-between",
  },
  metricCardLabel: {
    color: "#64748B",
    fontSize: 11,
    fontWeight: "800",
    letterSpacing: 1,
  },
  metricCardValue: {
    color: "#F8FAFC",
    fontSize: 32,
    fontWeight: "800",
    fontVariant: ["tabular-nums"],
  },
  metricBadge: {
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
  },
  metricBadgeText: {
    fontSize: 11,
    fontWeight: "700",
  },
  activeAheadBadge: {
    backgroundColor: "rgba(56, 189, 248, 0.14)",
    borderColor: "rgba(56, 189, 248, 0.35)",
  },
  activeAheadBadgeText: {
    color: "#7DD3FC",
  },
  fogRiskBadge: {
    backgroundColor: "rgba(245, 158, 11, 0.14)",
    borderColor: "rgba(245, 158, 11, 0.35)",
  },
  fogRiskBadgeText: {
    color: "#FBBF24",
  },
  clearVisibilityBadge: {
    backgroundColor: "rgba(100, 116, 139, 0.16)",
    borderColor: "rgba(100, 116, 139, 0.3)",
  },
  clearVisibilityBadgeText: {
    color: "#CBD5E1",
  },
  liveGpsBadge: {
    backgroundColor: "rgba(22, 163, 74, 0.14)",
    borderColor: "rgba(34, 197, 94, 0.35)",
  },
  liveGpsBadgeText: {
    color: "#86EFAC",
  },
  simGpsBadge: {
    backgroundColor: "rgba(100, 116, 139, 0.16)",
    borderColor: "rgba(100, 116, 139, 0.3)",
  },
  simGpsBadgeText: {
    color: "#CBD5E1",
  },
  gpsMiniDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },

  /* 4-Tile Manual Report Hazard Bar */
  reportSection: {
    backgroundColor: "#0B1120",
    borderRadius: 18,
    borderWidth: 1,
    borderColor: "#1E293B",
    padding: 14,
    gap: 10,
  },
  reportSectionLabel: {
    color: "#64748B",
    fontSize: 11,
    fontWeight: "800",
    letterSpacing: 1.1,
  },
  reportTileRow: {
    flexDirection: "row",
    gap: 8,
  },
  reportTile: {
    flex: 1,
    minHeight: 54,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 4,
    paddingVertical: 8,
    gap: 5,
  },
  reportTileDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  reportTileText: {
    fontSize: 11,
    fontWeight: "800",
    textAlign: "center",
  },

  stopDrivingButton: {
    minHeight: 62,
    backgroundColor: "#DC2626",
    borderRadius: 18,
    borderWidth: 1,
    borderColor: "#EF4444",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 20,
  },
  stopDrivingButtonText: {
    color: "#FFFFFF",
    fontSize: 19,
    fontWeight: "800",
    letterSpacing: 0.4,
  },

  /* Shared Pressable Feedback & Collapsible Drawers */
  buttonPressed: {
    transform: [{ scale: 0.985 }],
    opacity: 0.92,
  },
  drawerCard: {
    backgroundColor: "#0B1120",
    borderRadius: 16,
    borderWidth: 1,
    borderColor: "#1E293B",
    overflow: "hidden",
  },
  drawerHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  drawerHeaderPressed: {
    backgroundColor: "#111827",
  },
  drawerTitle: {
    color: "#94A3B8",
    fontSize: 13,
    fontWeight: "700",
    letterSpacing: 0.3,
  },
  drawerChevron: {
    color: "#64748B",
    fontSize: 12,
    fontWeight: "700",
  },
  drawerBody: {
    borderTopWidth: 1,
    borderTopColor: "#1E293B",
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 10,
  },
  diagRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  diagLabel: {
    color: "#64748B",
    fontSize: 12,
    fontWeight: "600",
  },
  diagValue: {
    color: "#CBD5E1",
    fontSize: 12,
    fontWeight: "600",
    flexShrink: 1,
    textAlign: "right",
    fontVariant: ["tabular-nums"],
  },
  demoButtonRow: {
    flexDirection: "row",
    gap: 10,
    marginBottom: 2,
  },
  demoBrakeButton: {
    flex: 1,
    minHeight: 46,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 10,
    paddingVertical: 10,
  },
  demoHighButton: {
    backgroundColor: "#D97706",
  },
  demoCriticalButton: {
    backgroundColor: "#B91C1C",
  },
  demoBrakeButtonText: {
    color: "#FFFFFF",
    fontSize: 12,
    fontWeight: "800",
    textAlign: "center",
  },
  brakeNoticeText: {
    color: "#FBBF24",
    fontSize: 12,
    fontWeight: "700",
  },
  errorNoticeText: {
    color: "#FCA5A5",
    fontSize: 12,
    fontWeight: "700",
  },
});
