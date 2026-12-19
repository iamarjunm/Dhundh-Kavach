import React, { useMemo, useState } from "react";
import {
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
import type { DriverLanguage } from "@dhundh-kavach/shared";
import { usePreferences } from "../context/PreferencesContext";
import type { UiLanguage } from "../i18n/translations";
import type { AppTheme } from "../theme/theme";

const LOGO_ASSET = require("../../assets/logo.png");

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
  const { height } = useWindowDimensions();
  const isCompact = height < 720;

  const [step, setStep] = useState<1 | 2>(1);
  const {
    theme,
    uiLang,
    voiceLang,
    t,
    setUiLang,
    setVoiceLang,
    completeOnboarding,
  } = usePreferences();

  const styles = useMemo(
    () => createStyles(theme, isCompact),
    [theme, isCompact]
  );

  const handleNext = () => {
    triggerSelectionHaptic();
    setStep(2);
  };

  const handleBack = () => {
    triggerSelectionHaptic();
    setStep(1);
  };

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
    <View
      style={[
        styles.root,
        {
          paddingTop: Math.max(insets.top + (isCompact ? 10 : 16), 20),
          paddingBottom: Math.max(insets.bottom + (isCompact ? 12 : 20), 18),
        },
      ]}
    >
      <View style={styles.container}>
        {/* Top Navigation Row & Progress Dots */}
        <View
          style={styles.topRow}
          accessibilityLabel={`${t.onboarding.stepOf} ${step} / 2`}
        >
          {step === 2 ? (
            <Pressable
              onPress={handleBack}
              style={({ pressed }) => [
                styles.backButton,
                pressed && styles.pressed,
              ]}
              accessibilityRole="button"
              accessibilityLabel={t.onboarding.back}
              hitSlop={8}
            >
              <Ionicons
                name="arrow-back"
                size={20}
                color={theme.textPrimary}
              />
            </Pressable>
          ) : (
            <View style={styles.topSpacer} />
          )}

          <View style={styles.dotsRow}>
            <View
              style={[styles.progressDot, step === 1 && styles.progressDotActive]}
            />
            <View
              style={[styles.progressDot, step === 2 && styles.progressDotActive]}
            />
          </View>

          <View style={styles.topSpacer} />
        </View>

        {step === 1 ? (
          /* Step 1: Introduction */
          <>
            <View style={styles.stepOneCenter}>
              <View style={styles.heroSection}>
                <View style={styles.emblemHalo}>
                  <View style={styles.logoFrame}>
                    <Image
                      source={LOGO_ASSET}
                      style={styles.logoImage}
                      resizeMode="cover"
                    />
                  </View>
                </View>

                <Text style={styles.brandName}>{t.brand.name}</Text>
                <Text style={styles.headline}>{t.onboarding.headline}</Text>
                <Text style={styles.subtitle}>{t.onboarding.subtitle}</Text>
              </View>

              <View style={styles.featuresList}>
                {t.onboarding.features.map((feature, index) => {
                  const meta = FEATURE_META[index];
                  const iconColor =
                    theme.mode === "dark" ? meta.tintDark : meta.tintLight;
                  const iconBg =
                    theme.mode === "dark" ? meta.bgDark : meta.bgLight;

                  return (
                    <View key={meta.icon} style={styles.featureRow}>
                      <View
                        style={[
                          styles.featureIconCircle,
                          { backgroundColor: iconBg },
                        ]}
                      >
                        <Ionicons name={meta.icon} size={20} color={iconColor} />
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
            </View>

            <View style={styles.footer}>
              <Pressable
                onPress={handleNext}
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
                  <Text style={styles.ctaText}>{t.onboarding.next}</Text>
                  <Ionicons name="arrow-forward" size={20} color="#FFFFFF" />
                </LinearGradient>
              </Pressable>
            </View>
          </>
        ) : (
          /* Step 2: Language Selection */
          <>
            <View style={styles.stepTwoCenter}>
              <View style={styles.heroSection}>
                <View style={styles.langHalo}>
                  <LinearGradient
                    colors={["#059669", "#047857"]}
                    start={{ x: 0, y: 0 }}
                    end={{ x: 1, y: 1 }}
                    style={styles.langBadge}
                  >
                    <Ionicons name="language" size={34} color="#FFFFFF" />
                  </LinearGradient>
                </View>

                <Text style={styles.stepTwoTitle}>
                  {t.onboarding.chooseLanguagesTitle}
                </Text>
                <Text style={styles.subtitle}>
                  {t.onboarding.chooseLanguagesSubtitle}
                </Text>
              </View>

              <View style={styles.preferencesSection}>
                <View style={styles.pickerCard}>
                  <View style={styles.pickerLabelRow}>
                    <Ionicons
                      name="language-outline"
                      size={18}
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
                      size={18}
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
            </View>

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
                  <Ionicons name="checkmark-circle-outline" size={21} color="#FFFFFF" />
                  <Text style={styles.ctaText}>{t.onboarding.getStarted}</Text>
                  <Ionicons name="arrow-forward" size={20} color="#FFFFFF" />
                </LinearGradient>
              </Pressable>
            </View>
          </>
        )}
      </View>
    </View>
  );
}

function createStyles(theme: AppTheme, isCompact: boolean) {
  const isDark = theme.mode === "dark";

  return StyleSheet.create({
    root: {
      flex: 1,
      backgroundColor: theme.bg,
      paddingHorizontal: 22,
    },
    container: {
      flex: 1,
      width: "100%",
      maxWidth: 460,
      alignSelf: "center",
      justifyContent: "space-between",
    },
    topRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      minHeight: 38,
    },
    topSpacer: {
      width: 38,
      height: 38,
    },
    backButton: {
      width: 38,
      height: 38,
      borderRadius: 19,
      backgroundColor: theme.surface,
      borderWidth: 1,
      borderColor: theme.border,
      alignItems: "center",
      justifyContent: "center",
    },
    dotsRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 7,
    },
    progressDot: {
      width: 8,
      height: 8,
      borderRadius: 4,
      backgroundColor: theme.borderStrong,
    },
    progressDotActive: {
      width: 24,
      backgroundColor: theme.accent,
    },
    stepOneCenter: {
      flex: 1,
      justifyContent: "space-evenly",
      gap: isCompact ? 14 : 22,
      paddingVertical: isCompact ? 4 : 10,
    },
    stepTwoCenter: {
      flex: 1,
      justifyContent: "center",
      gap: isCompact ? 22 : 30,
      paddingVertical: isCompact ? 6 : 12,
    },
    heroSection: {
      alignItems: "center",
    },
    emblemHalo: {
      width: isCompact ? 88 : 102,
      height: isCompact ? 88 : 102,
      borderRadius: isCompact ? 44 : 51,
      backgroundColor: isDark
        ? "rgba(16, 185, 129, 0.14)"
        : "rgba(5, 150, 105, 0.10)",
      alignItems: "center",
      justifyContent: "center",
      marginBottom: isCompact ? 12 : 18,
    },
    logoFrame: {
      width: isCompact ? 68 : 78,
      height: isCompact ? 68 : 78,
      borderRadius: isCompact ? 20 : 24,
      overflow: "hidden",
      backgroundColor: "#0B1220",
      borderWidth: 1.5,
      borderColor: isDark
        ? "rgba(52, 211, 153, 0.35)"
        : "rgba(5, 150, 105, 0.25)",
      shadowColor: "#047857",
      shadowOffset: { width: 0, height: 10 },
      shadowOpacity: isDark ? 0.5 : 0.28,
      shadowRadius: 16,
      elevation: 8,
    },
    logoImage: {
      width: "100%",
      height: "100%",
    },
    langHalo: {
      width: isCompact ? 84 : 96,
      height: isCompact ? 84 : 96,
      borderRadius: isCompact ? 42 : 48,
      backgroundColor: isDark
        ? "rgba(16, 185, 129, 0.14)"
        : "rgba(5, 150, 105, 0.10)",
      alignItems: "center",
      justifyContent: "center",
      marginBottom: isCompact ? 14 : 20,
    },
    langBadge: {
      width: isCompact ? 64 : 74,
      height: isCompact ? 64 : 74,
      borderRadius: isCompact ? 20 : 24,
      alignItems: "center",
      justifyContent: "center",
      shadowColor: "#047857",
      shadowOffset: { width: 0, height: 10 },
      shadowOpacity: isDark ? 0.5 : 0.3,
      shadowRadius: 16,
      elevation: 8,
    },
    brandName: {
      fontSize: 13.5,
      fontWeight: "700",
      letterSpacing: 0.7,
      textTransform: "uppercase",
      color: theme.accent,
      marginBottom: isCompact ? 6 : 8,
    },
    headline: {
      fontSize: isCompact ? 23 : 27,
      lineHeight: isCompact ? 29 : 34,
      fontWeight: "800",
      letterSpacing: -0.5,
      color: theme.textPrimary,
      textAlign: "center",
      marginBottom: isCompact ? 6 : 9,
    },
    stepTwoTitle: {
      fontSize: isCompact ? 24 : 28,
      lineHeight: isCompact ? 30 : 35,
      fontWeight: "800",
      letterSpacing: -0.5,
      color: theme.textPrimary,
      textAlign: "center",
      marginBottom: isCompact ? 6 : 10,
    },
    subtitle: {
      fontSize: isCompact ? 13.5 : 14.5,
      lineHeight: isCompact ? 19 : 21,
      fontWeight: "400",
      color: theme.textSecondary,
      textAlign: "center",
      paddingHorizontal: 6,
    },
    featuresList: {
      gap: isCompact ? 11 : 15,
      paddingHorizontal: 2,
    },
    featureRow: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 12,
    },
    featureIconCircle: {
      width: isCompact ? 38 : 42,
      height: isCompact ? 38 : 42,
      borderRadius: isCompact ? 19 : 21,
      alignItems: "center",
      justifyContent: "center",
      marginTop: 1,
    },
    featureCopy: {
      flex: 1,
      gap: 2,
    },
    featureTitle: {
      fontSize: isCompact ? 14 : 15,
      fontWeight: "700",
      color: theme.textPrimary,
      letterSpacing: -0.2,
    },
    featureDesc: {
      fontSize: isCompact ? 12.5 : 13,
      lineHeight: isCompact ? 17 : 18.5,
      color: theme.textSecondary,
    },
    preferencesSection: {
      gap: isCompact ? 12 : 14,
    },
    pickerCard: {
      backgroundColor: theme.surface,
      borderRadius: 18,
      padding: isCompact ? 13 : 16,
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
      fontSize: 13.5,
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
      minHeight: isCompact ? 42 : 46,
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
      fontSize: 15,
      fontWeight: "600",
      color: theme.textSecondary,
    },
    segmentedTextActive: {
      color: theme.textPrimary,
      fontWeight: "700",
    },
    footer: {
      paddingTop: isCompact ? 8 : 12,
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
      minHeight: isCompact ? 52 : 56,
      borderRadius: 16,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 9,
      paddingHorizontal: 24,
    },
    ctaText: {
      fontSize: 16.5,
      fontWeight: "700",
      color: "#FFFFFF",
      letterSpacing: 0.2,
    },
    pressed: {
      opacity: 0.82,
    },
  });
}
