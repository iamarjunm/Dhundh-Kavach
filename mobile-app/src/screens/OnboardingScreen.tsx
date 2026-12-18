import React, { useMemo } from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { LinearGradient } from "expo-linear-gradient";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { DriverLanguage } from "@dhundh-kavach/shared";
import { usePreferences } from "../context/PreferencesContext";
import type { UiLanguage } from "../i18n/translations";
import type { AppTheme } from "../theme/theme";

function triggerSelectionHaptic(): void {
  try {
    void Haptics.selectionAsync().catch(() => {});
  } catch {
    // Ignore on unsupported web/runtime environments
  }
}

function triggerImpactHaptic(): void {
  try {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
  } catch {
    // Ignore on unsupported web/runtime environments
  }
}

type IoniconName = React.ComponentProps<typeof Ionicons>["name"];

interface FeatureMeta {
  icon: IoniconName;
  tintLight: string;
  bgLight: string;
  tintDark: string;
  bgDark: string;
}

const FEATURE_META: readonly [FeatureMeta, FeatureMeta, FeatureMeta] = [
  {
    icon: "radio",
    tintLight: "#059669",
    bgLight: "#ECFDF5",
    tintDark: "#34D399",
    bgDark: "#062B22",
  },
  {
    icon: "volume-high",
    tintLight: "#2563EB",
    bgLight: "#EFF6FF",
    tintDark: "#60A5FA",
    bgDark: "#0F1E3A",
  },
  {
    icon: "lock-closed",
    tintLight: "#475569",
    bgLight: "#EEF2F6",
    tintDark: "#CBD5E1",
    bgDark: "#1C2434",
  },
];

export function OnboardingScreen(): React.JSX.Element {
  const insets = useSafeAreaInsets();
  const { theme, uiLang, voiceLang, t, setUiLang, setVoiceLang, completeOnboarding } =
    usePreferences();

  const styles = useMemo(() => createStyles(theme), [theme]);

  const handleSelectUiLang = (lang: UiLanguage) => {
    if (lang === uiLang) return;
    triggerSelectionHaptic();
    setUiLang(lang);
  };

  const handleSelectVoiceLang = (lang: DriverLanguage) => {
    if (lang === voiceLang) return;
    triggerSelectionHaptic();
    setVoiceLang(lang);
  };

  const handleGetStarted = () => {
    triggerImpactHaptic();
    completeOnboarding();
  };

  const uiOptions: ReadonlyArray<{ value: UiLanguage; label: string }> = [
    { value: "en", label: t.onboarding.langEnglish },
    { value: "hi", label: t.onboarding.langHindi },
  ];

  const voiceOptions: ReadonlyArray<{ value: DriverLanguage; label: string }> = [
    { value: "hi", label: t.onboarding.langHindi },
    { value: "en", label: t.onboarding.langEnglish },
  ];

  return (
    <View style={styles.root}>
      <ScrollView
        style={styles.flex}
        contentContainerStyle={[
          styles.scrollContent,
          {
            paddingTop: Math.max(insets.top + 20, 36),
            paddingBottom: Math.max(insets.bottom + 20, 28),
          },
        ]}
        showsVerticalScrollIndicator={false}
        bounces={false}
      >
        <View style={styles.container}>
          {/* Hero Emblem & Editorial Title */}
          <View style={styles.heroSection}>
            <View style={styles.emblemHalo}>
              <LinearGradient
                colors={["#059669", "#047857"]}
                start={{ x: 0, y: 0 }}
                end={{ x: 1, y: 1 }}
                style={styles.emblemBadge}
              >
                <Ionicons name="shield-checkmark" size={38} color="#FFFFFF" />
              </LinearGradient>
            </View>

            <Text style={styles.brandName}>{t.brand.name}</Text>
            <Text style={styles.headline}>{t.onboarding.headline}</Text>
            <Text style={styles.subtitle}>{t.onboarding.subtitle}</Text>
          </View>

          {/* 3 Clean Borderless Feature Rows */}
          <View style={styles.featuresList}>
            {t.onboarding.features.map((feature, index) => {
              const meta = FEATURE_META[index];
              const iconColor =
                theme.mode === "dark" ? meta.tintDark : meta.tintLight;
              const iconBg = theme.mode === "dark" ? meta.bgDark : meta.bgLight;

              return (
                <View key={meta.icon} style={styles.featureRow}>
                  <View
                    style={[styles.featureIconCircle, { backgroundColor: iconBg }]}
                  >
                    <Ionicons name={meta.icon} size={22} color={iconColor} />
                  </View>
                  <View style={styles.featureCopy}>
                    <Text style={styles.featureTitle}>{feature.title}</Text>
                    <Text style={styles.featureDesc}>
                      {feature.description}
                    </Text>
                  </View>
                </View>
              );
            })}
          </View>

          {/* Language Selection Cards */}
          <View style={styles.preferencesSection}>
            <View style={styles.pickerCard}>
              <View style={styles.pickerLabelRow}>
                <Ionicons
                  name="language-outline"
                  size={17}
                  color={theme.accent}
                />
                <Text style={styles.pickerLabel}>
                  {t.onboarding.appTextLanguage}
                </Text>
              </View>
              <View style={styles.segmentedTrack}>
                {uiOptions.map((option) => {
                  const active = uiLang === option.value;
                  return (
                    <Pressable
                      key={option.value}
                      style={({ pressed }) => [
                        styles.segmentedOption,
                        active && styles.segmentedOptionActive,
                        pressed && styles.pressed,
                      ]}
                      onPress={() => handleSelectUiLang(option.value)}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                    >
                      <Text
                        style={[
                          styles.segmentedText,
                          active && styles.segmentedTextActive,
                        ]}
                      >
                        {option.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View style={styles.pickerCard}>
              <View style={styles.pickerLabelRow}>
                <Ionicons
                  name="volume-medium-outline"
                  size={17}
                  color={theme.accent}
                />
                <Text style={styles.pickerLabel}>
                  {t.onboarding.voiceAlertsLanguage}
                </Text>
              </View>
              <View style={styles.segmentedTrack}>
                {voiceOptions.map((option) => {
                  const active = voiceLang === option.value;
                  return (
                    <Pressable
                      key={option.value}
                      style={({ pressed }) => [
                        styles.segmentedOption,
                        active && styles.segmentedOptionActive,
                        pressed && styles.pressed,
                      ]}
                      onPress={() => handleSelectVoiceLang(option.value)}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                    >
                      <Text
                        style={[
                          styles.segmentedText,
                          active && styles.segmentedTextActive,
                        ]}
                      >
                        {option.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          </View>

          {/* Primary CTA */}
          <View style={styles.footer}>
            <Pressable
              onPress={handleGetStarted}
              style={({ pressed }) => [
                styles.ctaWrapper,
                pressed && styles.ctaPressed,
              ]}
              accessibilityRole="button"
            >
              <LinearGradient
                colors={["#059669", "#047857"]}
                start={{ x: 0, y: 0 }}
                end={{ x: 1, y: 0 }}
                style={styles.ctaGradient}
              >
                <Text style={styles.ctaText}>{t.onboarding.getStarted}</Text>
                <Ionicons name="arrow-forward" size={20} color="#FFFFFF" />
              </LinearGradient>
            </Pressable>
          </View>
        </View>
      </ScrollView>
    </View>
  );
}

function createStyles(theme: AppTheme) {
  const isDark = theme.mode === "dark";

  return StyleSheet.create({
    root: {
      flex: 1,
      backgroundColor: theme.bg,
    },
    flex: {
      flex: 1,
    },
    scrollContent: {
      flexGrow: 1,
      paddingHorizontal: 24,
      justifyContent: "center",
    },
    container: {
      width: "100%",
      maxWidth: 460,
      alignSelf: "center",
      flexGrow: 1,
      justifyContent: "space-between",
      gap: 28,
    },
    heroSection: {
      alignItems: "center",
      paddingTop: 4,
    },
    emblemHalo: {
      width: 102,
      height: 102,
      borderRadius: 51,
      backgroundColor: isDark
        ? "rgba(16, 185, 129, 0.14)"
        : "rgba(5, 150, 105, 0.10)",
      alignItems: "center",
      justifyContent: "center",
      marginBottom: 20,
    },
    emblemBadge: {
      width: 78,
      height: 78,
      borderRadius: 26,
      alignItems: "center",
      justifyContent: "center",
      shadowColor: "#047857",
      shadowOffset: { width: 0, height: 10 },
      shadowOpacity: isDark ? 0.5 : 0.3,
      shadowRadius: 18,
      elevation: 8,
    },
    brandName: {
      fontSize: 15,
      fontWeight: "700",
      letterSpacing: 0.6,
      textTransform: "uppercase",
      color: theme.accent,
      marginBottom: 10,
    },
    headline: {
      fontSize: 28,
      lineHeight: 35,
      fontWeight: "800",
      letterSpacing: -0.6,
      color: theme.textPrimary,
      textAlign: "center",
      marginBottom: 10,
    },
    subtitle: {
      fontSize: 15,
      lineHeight: 22,
      fontWeight: "400",
      color: theme.textSecondary,
      textAlign: "center",
      paddingHorizontal: 6,
    },
    featuresList: {
      gap: 18,
      paddingHorizontal: 2,
    },
    featureRow: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 14,
    },
    featureIconCircle: {
      width: 44,
      height: 44,
      borderRadius: 22,
      alignItems: "center",
      justifyContent: "center",
      marginTop: 2,
    },
    featureCopy: {
      flex: 1,
      gap: 3,
    },
    featureTitle: {
      fontSize: 15,
      fontWeight: "700",
      color: theme.textPrimary,
      letterSpacing: -0.2,
    },
    featureDesc: {
      fontSize: 13.5,
      lineHeight: 19.5,
      color: theme.textSecondary,
    },
    preferencesSection: {
      gap: 12,
    },
    pickerCard: {
      backgroundColor: theme.surface,
      borderRadius: 18,
      padding: 14,
      gap: 10,
      borderWidth: 1,
      borderColor: theme.border,
      ...Platform.select({
        ios: {
          shadowColor: "#0B1220",
          shadowOffset: { width: 0, height: 6 },
          shadowOpacity: isDark ? 0 : 0.045,
          shadowRadius: 14,
        },
        android: {
          elevation: isDark ? 0 : 1,
        },
        default: {},
      }),
    },
    pickerLabelRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      paddingHorizontal: 2,
    },
    pickerLabel: {
      fontSize: 13,
      fontWeight: "700",
      color: theme.textSecondary,
      letterSpacing: 0.1,
    },
    segmentedTrack: {
      flexDirection: "row",
      backgroundColor: theme.surfaceMuted,
      borderRadius: 12,
      padding: 4,
      gap: 4,
    },
    segmentedOption: {
      flex: 1,
      minHeight: 42,
      borderRadius: 9,
      alignItems: "center",
      justifyContent: "center",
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
      fontSize: 14.5,
      fontWeight: "600",
      color: theme.textSecondary,
    },
    segmentedTextActive: {
      color: theme.textPrimary,
      fontWeight: "700",
    },
    footer: {
      paddingTop: 4,
    },
    ctaWrapper: {
      borderRadius: 16,
      shadowColor: "#047857",
      shadowOffset: { width: 0, height: 8 },
      shadowOpacity: isDark ? 0.45 : 0.25,
      shadowRadius: 16,
      elevation: 6,
    },
    ctaPressed: {
      opacity: 0.92,
      transform: [{ scale: 0.985 }],
    },
    ctaGradient: {
      minHeight: 58,
      borderRadius: 16,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 10,
      paddingHorizontal: 24,
    },
    ctaText: {
      fontSize: 17,
      fontWeight: "700",
      color: "#FFFFFF",
      letterSpacing: 0.2,
    },
    pressed: {
      opacity: 0.85,
    },
  });
}
