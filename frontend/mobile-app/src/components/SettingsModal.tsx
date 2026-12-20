import React, { useMemo } from "react";
import {
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { DriverLanguage, VehicleClass } from "@dhundh-kavach/shared";
import { WSS_URL } from "../config/env";
import { usePreferences } from "../context/PreferencesContext";
import type { UiLanguage } from "../i18n/translations";
import { SignalBars } from "./SignalBars";
import {
  type AudioAlertServiceState,
  audioAlertService,
} from "../services/audioAlertService";
import type { BackgroundLocationState } from "../services/backgroundLocationService";
import type { ConnectionState } from "../services/wsClient";
import type { AppTheme, ThemeMode } from "../theme/theme";

function triggerSelectionHaptic(): void {
  try {
    void Haptics.selectionAsync().catch(() => {});
  } catch {
    // Ignore on unsupported web/runtime environments
  }
}

export interface SettingsModalProps {
  visible: boolean;
  onClose: () => void;
  audioState: AudioAlertServiceState;
  serviceState: BackgroundLocationState;
}

function getConnectionLabel(
  state: ConnectionState,
  t: ReturnType<typeof usePreferences>["t"]
): { label: string; dotColor: string } {
  if (state === "CONNECTED") {
    return { label: t.status.connected, dotColor: "#10B981" };
  }
  if (state === "CONNECTING") {
    return { label: t.status.connecting, dotColor: "#F59E0B" };
  }
  if (state === "RECONNECTING") {
    return { label: t.status.reconnecting, dotColor: "#F59E0B" };
  }
  if (state === "ERROR") {
    return { label: t.status.error, dotColor: "#EF4444" };
  }
  return { label: t.status.offline, dotColor: "#94A3B8" };
}

export function SettingsModal({
  visible,
  onClose,
  audioState,
  serviceState,
}: SettingsModalProps): React.JSX.Element {
  const insets = useSafeAreaInsets();
  const {
    theme,
    themeMode,
    uiLang,
    voiceLang,
    vehicleClass,
    t,
    setThemeMode,
    setUiLang,
    setVoiceLang,
    setVehicleClass,
    replayOnboarding,
  } = usePreferences();

  const styles = useMemo(() => createStyles(theme), [theme]);

  const handleThemeSelect = (mode: ThemeMode) => {
    if (mode === themeMode) return;
    triggerSelectionHaptic();
    setThemeMode(mode);
  };

  const handleUiLangSelect = (lang: UiLanguage) => {
    if (lang === uiLang) return;
    triggerSelectionHaptic();
    setUiLang(lang);
  };

  const handleVoiceLangSelect = (lang: DriverLanguage) => {
    if (lang === voiceLang) return;
    triggerSelectionHaptic();
    setVoiceLang(lang);
  };

  const handleVehicleClassSelect = (cls: VehicleClass) => {
    if (cls === vehicleClass) return;
    triggerSelectionHaptic();
    setVehicleClass(cls);
  };

  const vehicleClassOptions: ReadonlyArray<{
    cls: VehicleClass;
    label: string;
    icon: React.ComponentProps<typeof Ionicons>["name"];
  }> = [
    { cls: "car", label: t.settings.vehicleCar, icon: "car-outline" },
    { cls: "truck", label: t.settings.vehicleTruck, icon: "cube-outline" },
    { cls: "bus", label: t.settings.vehicleBus, icon: "bus-outline" },
    {
      cls: "motorcycle",
      label: t.settings.vehicleMoto,
      icon: "bicycle-outline",
    },
  ];

  const handleToggleSound = (enabled: boolean) => {
    triggerSelectionHaptic();
    audioAlertService.setMuted(!enabled);
  };

  const handleReplayOnboarding = () => {
    triggerSelectionHaptic();
    onClose();
    replayOnboarding();
  };

  const connectionInfo = getConnectionLabel(serviceState.connectionState, t);
  const serviceActive = serviceState.isDriving;
  const fogModeActive = serviceState.config.fogMode === true;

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
          accessibilityLabel={t.settings.close}
        />

        <View
          style={[
            styles.sheet,
            { paddingBottom: Math.max(insets.bottom + 18, 28) },
          ]}
        >
          {/* Grab Handle */}
          <View style={styles.handleRow}>
            <View style={styles.handleBar} />
          </View>

          {/* Header */}
          <View style={styles.header}>
            <Text style={styles.title}>{t.settings.title}</Text>
            <Pressable
              onPress={onClose}
              style={({ pressed }) => [
                styles.closeButton,
                pressed && styles.pressed,
              ]}
              accessibilityRole="button"
              accessibilityLabel={t.settings.close}
              hitSlop={8}
            >
              <Ionicons name="close" size={20} color={theme.textPrimary} />
            </Pressable>
          </View>

          <ScrollView
            showsVerticalScrollIndicator={false}
            bounces={false}
            contentContainerStyle={styles.scrollBody}
          >
            {/* Appearance */}
            <View style={styles.section}>
              <Text style={styles.sectionLabel}>{t.settings.appearance}</Text>
              <View style={styles.segmentedTrack}>
                <Pressable
                  style={({ pressed }) => [
                    styles.segmentedOption,
                    themeMode === "light" && styles.segmentedOptionActive,
                    pressed && styles.pressed,
                  ]}
                  onPress={() => handleThemeSelect("light")}
                  accessibilityRole="button"
                  accessibilityState={{ selected: themeMode === "light" }}
                >
                  <Ionicons
                    name="sunny-outline"
                    size={16}
                    color={
                      themeMode === "light"
                        ? theme.textPrimary
                        : theme.textSecondary
                    }
                  />
                  <Text
                    style={[
                      styles.segmentedText,
                      themeMode === "light" && styles.segmentedTextActive,
                    ]}
                  >
                    {t.settings.light}
                  </Text>
                </Pressable>

                <Pressable
                  style={({ pressed }) => [
                    styles.segmentedOption,
                    themeMode === "dark" && styles.segmentedOptionActive,
                    pressed && styles.pressed,
                  ]}
                  onPress={() => handleThemeSelect("dark")}
                  accessibilityRole="button"
                  accessibilityState={{ selected: themeMode === "dark" }}
                >
                  <Ionicons
                    name="moon-outline"
                    size={16}
                    color={
                      themeMode === "dark"
                        ? theme.textPrimary
                        : theme.textSecondary
                    }
                  />
                  <Text
                    style={[
                      styles.segmentedText,
                      themeMode === "dark" && styles.segmentedTextActive,
                    ]}
                  >
                    {t.settings.dark}
                  </Text>
                </Pressable>
              </View>
            </View>

            {/* App Text Language */}
            <View style={styles.section}>
              <Text style={styles.sectionLabel}>
                {t.settings.appTextLanguage}
              </Text>
              <View style={styles.segmentedTrack}>
                <Pressable
                  style={({ pressed }) => [
                    styles.segmentedOption,
                    uiLang === "en" && styles.segmentedOptionActive,
                    pressed && styles.pressed,
                  ]}
                  onPress={() => handleUiLangSelect("en")}
                  accessibilityRole="button"
                  accessibilityState={{ selected: uiLang === "en" }}
                >
                  <Text
                    style={[
                      styles.segmentedText,
                      uiLang === "en" && styles.segmentedTextActive,
                    ]}
                  >
                    {t.onboarding.langEnglish}
                  </Text>
                </Pressable>

                <Pressable
                  style={({ pressed }) => [
                    styles.segmentedOption,
                    uiLang === "hi" && styles.segmentedOptionActive,
                    pressed && styles.pressed,
                  ]}
                  onPress={() => handleUiLangSelect("hi")}
                  accessibilityRole="button"
                  accessibilityState={{ selected: uiLang === "hi" }}
                >
                  <Text
                    style={[
                      styles.segmentedText,
                      uiLang === "hi" && styles.segmentedTextActive,
                    ]}
                  >
                    {t.onboarding.langHindi}
                  </Text>
                </Pressable>
              </View>
            </View>

            {/* Voice Alert Language */}
            <View style={styles.section}>
              <Text style={styles.sectionLabel}>
                {t.settings.voiceAlertLanguage}
              </Text>
              <View style={styles.segmentedTrack}>
                <Pressable
                  style={({ pressed }) => [
                    styles.segmentedOption,
                    voiceLang === "hi" && styles.segmentedOptionActive,
                    pressed && styles.pressed,
                  ]}
                  onPress={() => handleVoiceLangSelect("hi")}
                  accessibilityRole="button"
                  accessibilityState={{ selected: voiceLang === "hi" }}
                >
                  <Text
                    style={[
                      styles.segmentedText,
                      voiceLang === "hi" && styles.segmentedTextActive,
                    ]}
                  >
                    {t.onboarding.langHindi}
                  </Text>
                </Pressable>

                <Pressable
                  style={({ pressed }) => [
                    styles.segmentedOption,
                    voiceLang === "en" && styles.segmentedOptionActive,
                    pressed && styles.pressed,
                  ]}
                  onPress={() => handleVoiceLangSelect("en")}
                  accessibilityRole="button"
                  accessibilityState={{ selected: voiceLang === "en" }}
                >
                  <Text
                    style={[
                      styles.segmentedText,
                      voiceLang === "en" && styles.segmentedTextActive,
                    ]}
                  >
                    {t.onboarding.langEnglish}
                  </Text>
                </Pressable>
              </View>
            </View>

            {/* Vehicle Class */}
            <View style={styles.section}>
              <Text style={styles.sectionLabel}>
                {t.settings.vehicleClass}
              </Text>
              <View style={styles.segmentedTrack}>
                {vehicleClassOptions.map((option) => {
                  const selected = vehicleClass === option.cls;
                  return (
                    <Pressable
                      key={option.cls}
                      style={({ pressed }) => [
                        styles.vehicleOption,
                        selected && styles.segmentedOptionActive,
                        pressed && styles.pressed,
                      ]}
                      onPress={() => handleVehicleClassSelect(option.cls)}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                    >
                      <Ionicons
                        name={option.icon}
                        size={17}
                        color={selected ? theme.accent : theme.textSecondary}
                      />
                      <Text
                        style={[
                          styles.vehicleOptionText,
                          selected && styles.segmentedTextActive,
                        ]}
                        numberOfLines={1}
                      >
                        {option.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {/* Grouped Rows: Sound + Welcome Guide */}
            <View style={styles.groupCard}>
              <View style={styles.row}>
                <View style={styles.rowLeft}>
                  <View
                    style={[
                      styles.rowIconBadge,
                      {
                        backgroundColor: audioState.muted
                          ? theme.dangerBg
                          : theme.accentBg,
                      },
                    ]}
                  >
                    <Ionicons
                      name={
                        audioState.muted
                          ? "volume-mute-outline"
                          : "volume-high-outline"
                      }
                      size={18}
                      color={audioState.muted ? theme.danger : theme.accent}
                    />
                  </View>
                  <View style={styles.rowTextBlock}>
                    <Text style={styles.rowTitle}>{t.settings.alertSound}</Text>
                    <Text style={styles.rowSubtitle}>
                      {audioState.muted
                        ? t.settings.muted
                        : t.settings.soundOn}
                    </Text>
                  </View>
                </View>

                <Switch
                  value={!audioState.muted}
                  onValueChange={handleToggleSound}
                  trackColor={{
                    false: theme.borderStrong,
                    true: theme.accent,
                  }}
                  thumbColor="#FFFFFF"
                  ios_backgroundColor={theme.borderStrong}
                />
              </View>

              <View style={styles.rowDivider} />

              <Pressable
                onPress={handleReplayOnboarding}
                style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
                accessibilityRole="button"
              >
                <View style={styles.rowLeft}>
                  <View
                    style={[
                      styles.rowIconBadge,
                      { backgroundColor: theme.surfaceMuted },
                    ]}
                  >
                    <Ionicons
                      name="sparkles-outline"
                      size={18}
                      color={theme.textPrimary}
                    />
                  </View>
                  <View style={styles.rowTextBlock}>
                    <Text style={styles.rowTitle}>
                      {t.settings.welcomeGuide}
                    </Text>
                    <Text style={styles.rowSubtitle}>
                      {t.settings.replayIntroduction}
                    </Text>
                  </View>
                </View>

                <Ionicons
                  name="chevron-forward"
                  size={18}
                  color={theme.textMuted}
                />
              </Pressable>
            </View>

            {/* Compact Status Footer */}
            <View style={styles.statusFooter}>
              <View style={styles.statusFooterLeft}>
                <View style={styles.footerItem}>
                  <View
                    style={[
                      styles.footerDot,
                      {
                        backgroundColor: serviceActive
                          ? theme.success
                          : theme.textMuted,
                      },
                    ]}
                  />
                  <Text style={styles.footerText}>
                    {t.settings.backgroundService}:{" "}
                    <Text style={styles.footerTextStrong}>
                      {serviceActive
                        ? t.settings.active
                        : t.settings.standby}
                    </Text>
                  </Text>
                </View>

                <View style={styles.footerItem}>
                  <View
                    style={[
                      styles.footerDot,
                      { backgroundColor: connectionInfo.dotColor },
                    ]}
                  />
                  <Text style={styles.footerText}>{connectionInfo.label}</Text>
                </View>

                <View style={styles.footerItem}>
                  <SignalBars
                    bars={serviceState.gpsSignalBars}
                    size="sm"
                    theme={theme}
                    accessibilityLabel={t.settings.gpsSignal}
                  />
                  <Text style={styles.footerText}>
                    {t.settings.gpsSignal}:{" "}
                    <Text style={[styles.footerTextStrong, styles.tabularText]}>
                      {serviceState.isDriving &&
                      serviceState.hasGpsFix &&
                      !serviceState.gpsStale
                        ? `±${Math.round(serviceState.telemetry.acc)}${t.driving.metersUnit}`
                        : t.settings.standby}
                    </Text>
                  </Text>
                </View>

                <View style={styles.footerItem}>
                  <Ionicons
                    name="server-outline"
                    size={12}
                    color={theme.textMuted}
                  />
                  <Text
                    style={styles.serverEndpointText}
                    numberOfLines={1}
                    ellipsizeMode="middle"
                  >
                    {t.settings.serverEndpoint}:{" "}
                    <Text style={styles.footerTextStrong}>{WSS_URL}</Text>
                  </Text>
                </View>

                {serviceState.queuedHazardsCount > 0 && (
                  <View style={styles.queuedChip}>
                    <Ionicons
                      name="cloud-upload-outline"
                      size={12}
                      color={theme.warningText}
                    />
                    <Text style={styles.queuedChipText}>
                      {serviceState.queuedHazardsCount}{" "}
                      {t.driving.queuedHazards}
                    </Text>
                  </View>
                )}
              </View>

              <View style={styles.statusFooterRight}>
                {fogModeActive && (
                  <View style={styles.fogChip}>
                    <Ionicons
                      name="cloud-outline"
                      size={12}
                      color={theme.warningText}
                    />
                    <Text style={styles.fogChipText}>{t.driving.fogMode}</Text>
                  </View>
                )}
                <Text style={styles.protocolText}>
                  {t.settings.protocolVersion}
                </Text>
              </View>
            </View>
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

function createStyles(theme: AppTheme) {
  const isDark = theme.mode === "dark";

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
      maxHeight: "88%",
      borderTopWidth: isDark ? 1 : 0,
      borderColor: theme.border,
      paddingHorizontal: 22,
      ...Platform.select({
        ios: {
          shadowColor: "#000000",
          shadowOffset: { width: 0, height: -8 },
          shadowOpacity: isDark ? 0.45 : 0.14,
          shadowRadius: 24,
        },
        android: {
          elevation: 18,
        },
        default: {},
      }),
    },
    handleRow: {
      alignItems: "center",
      paddingTop: 10,
      paddingBottom: 6,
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
      paddingTop: 6,
      paddingBottom: 16,
    },
    title: {
      fontSize: 21,
      fontWeight: "800",
      letterSpacing: -0.4,
      color: theme.textPrimary,
    },
    closeButton: {
      width: 34,
      height: 34,
      borderRadius: 17,
      backgroundColor: theme.surfaceMuted,
      alignItems: "center",
      justifyContent: "center",
    },
    scrollBody: {
      gap: 18,
      paddingBottom: 4,
    },
    section: {
      gap: 8,
    },
    sectionLabel: {
      fontSize: 12.5,
      fontWeight: "700",
      color: theme.textSecondary,
      letterSpacing: 0.2,
      paddingHorizontal: 2,
    },
    segmentedTrack: {
      flexDirection: "row",
      backgroundColor: theme.surfaceMuted,
      borderRadius: 13,
      padding: 4,
      gap: 4,
    },
    segmentedOption: {
      flex: 1,
      minHeight: 42,
      borderRadius: 10,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 6,
    },
    segmentedOptionActive: {
      backgroundColor: isDark ? "#252F44" : "#FFFFFF",
      shadowColor: "#0B1220",
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: isDark ? 0.3 : 0.08,
      shadowRadius: 5,
      elevation: 2,
    },
    segmentedText: {
      fontSize: 14,
      fontWeight: "600",
      color: theme.textSecondary,
    },
    segmentedTextActive: {
      color: theme.textPrimary,
      fontWeight: "700",
    },
    vehicleOption: {
      flex: 1,
      minHeight: 50,
      borderRadius: 10,
      alignItems: "center",
      justifyContent: "center",
      gap: 3,
      paddingHorizontal: 4,
      paddingVertical: 6,
    },
    vehicleOptionText: {
      fontSize: 12,
      fontWeight: "600",
      color: theme.textSecondary,
    },
    groupCard: {
      backgroundColor: isDark ? theme.surfaceMuted : "#F7F9FB",
      borderRadius: 18,
      borderWidth: 1,
      borderColor: theme.border,
      overflow: "hidden",
    },
    row: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingHorizontal: 14,
      paddingVertical: 13,
      minHeight: 62,
    },
    rowPressed: {
      opacity: 0.72,
    },
    rowLeft: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
      flex: 1,
      paddingRight: 10,
    },
    rowIconBadge: {
      width: 36,
      height: 36,
      borderRadius: 11,
      alignItems: "center",
      justifyContent: "center",
    },
    rowTextBlock: {
      flex: 1,
      gap: 2,
    },
    rowTitle: {
      fontSize: 15,
      fontWeight: "700",
      color: theme.textPrimary,
    },
    rowSubtitle: {
      fontSize: 12.5,
      color: theme.textSecondary,
    },
    rowDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: theme.borderStrong,
      marginLeft: 62,
    },
    statusFooter: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      flexWrap: "wrap",
      gap: 10,
      paddingTop: 12,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.border,
    },
    statusFooterLeft: {
      gap: 4,
      flex: 1,
      minWidth: 0,
      flexShrink: 1,
    },
    footerItem: {
      flexDirection: "row",
      alignItems: "center",
      gap: 7,
      minWidth: 0,
    },
    footerDot: {
      width: 7,
      height: 7,
      borderRadius: 3.5,
    },
    footerText: {
      fontSize: 12,
      color: theme.textSecondary,
    },
    serverEndpointText: {
      flex: 1,
      fontSize: 11.5,
      color: theme.textSecondary,
    },
    footerTextStrong: {
      color: theme.textPrimary,
      fontWeight: "700",
    },
    tabularText: {
      fontVariant: ["tabular-nums"],
    },
    queuedChip: {
      flexDirection: "row",
      alignItems: "center",
      alignSelf: "flex-start",
      gap: 4,
      marginTop: 2,
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: 999,
      backgroundColor: theme.warningBg,
      borderWidth: 1,
      borderColor: theme.warningBorder,
    },
    queuedChipText: {
      fontSize: 11,
      fontWeight: "700",
      color: theme.warningText,
      fontVariant: ["tabular-nums"],
    },
    statusFooterRight: {
      alignItems: "flex-end",
      gap: 5,
    },
    fogChip: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: 999,
      backgroundColor: theme.warningBg,
      borderWidth: 1,
      borderColor: theme.warningBorder,
    },
    fogChipText: {
      fontSize: 11,
      fontWeight: "700",
      color: theme.warningText,
    },
    protocolText: {
      fontSize: 11.5,
      fontWeight: "600",
      color: theme.textMuted,
      letterSpacing: 0.2,
    },
    pressed: {
      opacity: 0.8,
    },
  });
}
