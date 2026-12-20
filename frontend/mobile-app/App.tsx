import React from "react";
import { View } from "react-native";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider } from "react-native-safe-area-context";
import {
  PreferencesProvider,
  usePreferences,
} from "./src/context/PreferencesContext";
import { DriverHUD } from "./src/screens/DriverHUD";
import { OnboardingScreen } from "./src/screens/OnboardingScreen";

function RootNavigator(): React.JSX.Element {
  const { hydrated, hasCompletedOnboarding, theme } = usePreferences();

  if (!hydrated) {
    return (
      <View style={{ flex: 1, backgroundColor: theme.bg }}>
        <StatusBar style={theme.statusBarStyle} />
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: theme.bg }}>
      <StatusBar style={theme.statusBarStyle} />
      {hasCompletedOnboarding ? <DriverHUD /> : <OnboardingScreen />}
    </View>
  );
}

export default function App(): React.JSX.Element {
  return (
    <SafeAreaProvider>
      <PreferencesProvider>
        <RootNavigator />
      </PreferencesProvider>
    </SafeAreaProvider>
  );
}
