import AsyncStorage from "@react-native-async-storage/async-storage";
import type { DriverLanguage, VehicleClass } from "@dhundh-kavach/shared";
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type TranslationStrings,
  type UiLanguage,
  getTranslations,
} from "../i18n/translations";
import { backgroundLocationService } from "../services/backgroundLocationService";
import { type AppTheme, type ThemeMode, getTheme } from "../theme/theme";

const STORAGE_KEYS = {
  onboardingDone: "dk_onboarding_done_v1",
  uiLang: "dk_ui_lang_v1",
  voiceLang: "dk_voice_lang_v1",
  themeMode: "dk_theme_mode_v1",
  vehicleClass: "dk_vehicle_class_v1",
} as const;

const DEFAULTS = {
  hasCompletedOnboarding: false,
  uiLang: "en" as UiLanguage,
  voiceLang: "hi" as DriverLanguage,
  themeMode: "light" as ThemeMode,
  vehicleClass: "car" as VehicleClass,
};

function isUiLanguage(value: string | null): value is UiLanguage {
  return value === "en" || value === "hi";
}

function isDriverLanguage(value: string | null): value is DriverLanguage {
  return value === "en" || value === "hi";
}

function isThemeMode(value: string | null): value is ThemeMode {
  return value === "light" || value === "dark";
}

function isVehicleClass(value: string | null): value is VehicleClass {
  return (
    value === "car" ||
    value === "truck" ||
    value === "bus" ||
    value === "motorcycle"
  );
}

async function safeGetItem(key: string): Promise<string | null> {
  try {
    return await AsyncStorage.getItem(key);
  } catch {
    return null;
  }
}

async function safeSetItem(key: string, value: string): Promise<void> {
  try {
    await AsyncStorage.setItem(key, value);
  } catch {
    // Ignore storage write failures on restricted web/runtime environments
  }
}

export interface PreferencesContextValue {
  hydrated: boolean;
  hasCompletedOnboarding: boolean;
  uiLang: UiLanguage;
  voiceLang: DriverLanguage;
  themeMode: ThemeMode;
  vehicleClass: VehicleClass;
  theme: AppTheme;
  t: TranslationStrings;
  completeOnboarding: () => void;
  replayOnboarding: () => void;
  setUiLang: (lang: UiLanguage) => void;
  setVoiceLang: (lang: DriverLanguage) => void;
  setThemeMode: (mode: ThemeMode) => void;
  setVehicleClass: (cls: VehicleClass) => void;
  toggleTheme: () => void;
}

const DEFAULT_CONTEXT_VALUE: PreferencesContextValue = {
  hydrated: false,
  hasCompletedOnboarding: DEFAULTS.hasCompletedOnboarding,
  uiLang: DEFAULTS.uiLang,
  voiceLang: DEFAULTS.voiceLang,
  themeMode: DEFAULTS.themeMode,
  vehicleClass: DEFAULTS.vehicleClass,
  theme: getTheme(DEFAULTS.themeMode),
  t: getTranslations(DEFAULTS.uiLang),
  completeOnboarding: () => {
    // No-op outside PreferencesProvider
  },
  replayOnboarding: () => {
    // No-op outside PreferencesProvider
  },
  setUiLang: () => {
    // No-op outside PreferencesProvider
  },
  setVoiceLang: () => {
    // No-op outside PreferencesProvider
  },
  setThemeMode: () => {
    // No-op outside PreferencesProvider
  },
  setVehicleClass: () => {
    // No-op outside PreferencesProvider
  },
  toggleTheme: () => {
    // No-op outside PreferencesProvider
  },
};

const PreferencesContext = createContext<PreferencesContextValue>(
  DEFAULT_CONTEXT_VALUE
);

export function PreferencesProvider({
  children,
}: {
  children: React.ReactNode;
}): React.JSX.Element {
  const [hydrated, setHydrated] = useState(false);
  const [hasCompletedOnboarding, setHasCompletedOnboarding] = useState<boolean>(
    DEFAULTS.hasCompletedOnboarding
  );
  const [uiLang, setUiLangState] = useState<UiLanguage>(DEFAULTS.uiLang);
  const [voiceLang, setVoiceLangState] = useState<DriverLanguage>(
    DEFAULTS.voiceLang
  );
  const [themeMode, setThemeModeState] = useState<ThemeMode>(DEFAULTS.themeMode);
  const [vehicleClass, setVehicleClassState] = useState<VehicleClass>(
    DEFAULTS.vehicleClass
  );

  // Track user mutations made before AsyncStorage hydration finishes so stale
  // reads never overwrite newer in-session selections.
  const dirtyRef = useRef({
    onboardingDone: false,
    uiLang: false,
    voiceLang: false,
    themeMode: false,
    vehicleClass: false,
  });

  useEffect(() => {
    let cancelled = false;

    const hydrate = async (): Promise<void> => {
      const [
        storedOnboarding,
        storedUiLang,
        storedVoiceLang,
        storedThemeMode,
        storedVehicleClass,
      ] = await Promise.all([
        safeGetItem(STORAGE_KEYS.onboardingDone),
        safeGetItem(STORAGE_KEYS.uiLang),
        safeGetItem(STORAGE_KEYS.voiceLang),
        safeGetItem(STORAGE_KEYS.themeMode),
        safeGetItem(STORAGE_KEYS.vehicleClass),
      ]);

      if (cancelled) {
        return;
      }

      if (!dirtyRef.current.onboardingDone && storedOnboarding !== null) {
        setHasCompletedOnboarding(storedOnboarding === "true");
      }

      if (!dirtyRef.current.uiLang && isUiLanguage(storedUiLang)) {
        setUiLangState(storedUiLang);
      }

      const resolvedVoiceLang: DriverLanguage = isDriverLanguage(storedVoiceLang)
        ? storedVoiceLang
        : DEFAULTS.voiceLang;

      if (!dirtyRef.current.voiceLang) {
        setVoiceLangState(resolvedVoiceLang);
        backgroundLocationService.setLanguage(resolvedVoiceLang);
      }

      if (!dirtyRef.current.themeMode && isThemeMode(storedThemeMode)) {
        setThemeModeState(storedThemeMode);
      }

      const resolvedVehicleClass: VehicleClass = isVehicleClass(
        storedVehicleClass
      )
        ? storedVehicleClass
        : DEFAULTS.vehicleClass;

      if (!dirtyRef.current.vehicleClass) {
        setVehicleClassState(resolvedVehicleClass);
        backgroundLocationService.setVehicleClass(resolvedVehicleClass);
      }

      setHydrated(true);
    };

    void hydrate();

    return () => {
      cancelled = true;
    };
  }, []);

  const completeOnboarding = useCallback((): void => {
    dirtyRef.current.onboardingDone = true;
    setHasCompletedOnboarding(true);
    void safeSetItem(STORAGE_KEYS.onboardingDone, "true");
  }, []);

  const replayOnboarding = useCallback((): void => {
    dirtyRef.current.onboardingDone = true;
    setHasCompletedOnboarding(false);
    void safeSetItem(STORAGE_KEYS.onboardingDone, "false");
  }, []);

  const setUiLang = useCallback((lang: UiLanguage): void => {
    dirtyRef.current.uiLang = true;
    setUiLangState(lang);
    void safeSetItem(STORAGE_KEYS.uiLang, lang);
  }, []);

  const setVoiceLang = useCallback((lang: DriverLanguage): void => {
    dirtyRef.current.voiceLang = true;
    setVoiceLangState(lang);
    backgroundLocationService.setLanguage(lang);
    void safeSetItem(STORAGE_KEYS.voiceLang, lang);
  }, []);

  const setThemeMode = useCallback((mode: ThemeMode): void => {
    dirtyRef.current.themeMode = true;
    setThemeModeState(mode);
    void safeSetItem(STORAGE_KEYS.themeMode, mode);
  }, []);

  const setVehicleClass = useCallback((cls: VehicleClass): void => {
    dirtyRef.current.vehicleClass = true;
    setVehicleClassState(cls);
    backgroundLocationService.setVehicleClass(cls);
    void safeSetItem(STORAGE_KEYS.vehicleClass, cls);
  }, []);

  const toggleTheme = useCallback((): void => {
    dirtyRef.current.themeMode = true;
    setThemeModeState((prev) => {
      const next: ThemeMode = prev === "light" ? "dark" : "light";
      void safeSetItem(STORAGE_KEYS.themeMode, next);
      return next;
    });
  }, []);

  const value = useMemo<PreferencesContextValue>(() => {
    return {
      hydrated,
      hasCompletedOnboarding,
      uiLang,
      voiceLang,
      themeMode,
      vehicleClass,
      theme: getTheme(themeMode),
      t: getTranslations(uiLang),
      completeOnboarding,
      replayOnboarding,
      setUiLang,
      setVoiceLang,
      setThemeMode,
      setVehicleClass,
      toggleTheme,
    };
  }, [
    hydrated,
    hasCompletedOnboarding,
    uiLang,
    voiceLang,
    themeMode,
    vehicleClass,
    completeOnboarding,
    replayOnboarding,
    setUiLang,
    setVoiceLang,
    setThemeMode,
    setVehicleClass,
    toggleTheme,
  ]);

  return React.createElement(PreferencesContext.Provider, { value }, children);
}

export function usePreferences(): PreferencesContextValue {
  return useContext(PreferencesContext);
}
