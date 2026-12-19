export type UiLanguage = "en" | "hi";

export interface OnboardingFeature {
  title: string;
  description: string;
}

export interface TranslationStrings {
  brand: {
    name: string;
    tagline: string;
  };
  onboarding: {
    headline: string;
    subtitle: string;
    features: [OnboardingFeature, OnboardingFeature, OnboardingFeature];
    appTextLanguage: string;
    voiceAlertsLanguage: string;
    getStarted: string;
    langEnglish: string;
    langHindi: string;
    next: string;
    back: string;
    stepOf: string;
    chooseLanguagesTitle: string;
    chooseLanguagesSubtitle: string;
  };
  status: {
    connected: string;
    connecting: string;
    reconnecting: string;
    offline: string;
    error: string;
  };
  standby: {
    title: string;
    subtitle: string;
    startDriving: string;
    screenLockedNote: string;
  };
  driving: {
    backgroundProtectionActive: string;
    fogMode: string;
    speed: string;
    kmh: string;
    heading: string;
    vehiclesAhead: string;
    withinAlertRange: string;
    visibility: string;
    gpsSignal: string;
    liveGps: string;
    acquiringFix: string;
    stopDriving: string;
    metersUnit: string;
    gpsStrong: string;
    gpsGood: string;
    gpsFair: string;
    gpsWeak: string;
    gpsSearching: string;
    gpsReacquiring: string;
    offlineCapsule: string;
    reconnectingCapsule: string;
    gpsFallbackCapsule: string;
    errorCapsule: string;
    offlineFallbackTitle: string;
    offlineFallbackBody: string;
    gpsFallbackTitle: string;
    gpsFallbackBody: string;
    protocolErrorTitle: string;
    queuedHazards: string;
    retryNow: string;
    nearestHazardAt: string;
    nearestVehicleAt: string;
    roadClearAhead: string;
    tapToViewRadar: string;
  };
  radar: {
    title: string;
    close: string;
    vehiclesAheadPill: string;
    privacyNote: string;
    noHazards: string;
    noHazardsSub: string;
    you: string;
    aheadLabel: string;
    reports: string;
    confidence: string;
    distance: string;
    unknownBearing: string;
    closeVehicles: string;
    heatmapLegend: string;
    attribution: string;
  };
  hazards: {
    reportHazard: string;
    accident: string;
    stoppedVehicle: string;
    roadObject: string;
    thickFog: string;
    reportSent: string;
    fogSignalSent: string;
    queuedOffline: string;
  };
  alert: {
    metersAhead: string;
    acknowledge: string;
    advisory: string;
    warning: string;
    critical: string;
    reports: string;
    confidence: string;
    voiceMuted: string;
    repeating: string;
    easeTo: string;
    curveWarning: string;
    cornerLimited: string;
  };
  settings: {
    title: string;
    appearance: string;
    light: string;
    dark: string;
    appTextLanguage: string;
    voiceAlertLanguage: string;
    vehicleClass: string;
    vehicleCar: string;
    vehicleTruck: string;
    vehicleBus: string;
    vehicleMoto: string;
    alertSound: string;
    soundOn: string;
    muted: string;
    welcomeGuide: string;
    replayIntroduction: string;
    backgroundService: string;
    active: string;
    standby: string;
    protocolVersion: string;
    gpsSignal: string;
    serverEndpoint: string;
    close: string;
  };
}

export const TRANSLATIONS: Record<UiLanguage, TranslationStrings> = {
  en: {
    brand: {
      name: "Dhundh Kavach",
      tagline: "Highway Fog Early-Warning Shield",
    },
    onboarding: {
      headline: "See hazards ahead before the fog clears.",
      subtitle:
        "Calm, hands-free voice alerts when vehicles ahead slow sharply, stall, or encounter trouble on foggy corridors.",
      features: [
        {
          title: "Early Hazard Warnings",
          description:
            "Receive spoken distance alerts up to 1 km ahead when a crash, stopped vehicle, or hard deceleration is detected.",
        },
        {
          title: "Screen-Off Protection",
          description:
            "Keeps monitoring silently in the background with your phone locked and stays connected on unstable highway networks.",
        },
        {
          title: "Built for Zero Clutter",
          description:
            "Anonymous by design — no account required. One tap reports accidents, stalled vehicles, road objects, or dense fog.",
        },
      ],
      appTextLanguage: "App Text Language",
      voiceAlertsLanguage: "Voice Alerts Language",
      getStarted: "Get Started",
      langEnglish: "English",
      langHindi: "हिन्दी",
      next: "Next",
      back: "Back",
      stepOf: "Step",
      chooseLanguagesTitle: "Choose Your Languages",
      chooseLanguagesSubtitle:
        "Pick separate languages for app text and calm spoken hazard alerts. You can change both anytime in Settings.",
    },
    status: {
      connected: "Connected",
      connecting: "Connecting",
      reconnecting: "Reconnecting",
      offline: "Offline",
      error: "Error",
    },
    standby: {
      title: "Fog Shield Ready",
      subtitle:
        "Start monitoring before entering low-visibility stretches to receive timely alerts from vehicles ahead.",
      startDriving: "Start Driving",
      screenLockedNote: "Works silently with your screen locked",
    },
    driving: {
      backgroundProtectionActive: "Background Protection Active",
      fogMode: "Fog Mode",
      speed: "Speed",
      kmh: "km/h",
      heading: "Heading",
      vehiclesAhead: "Vehicles Ahead",
      withinAlertRange: "Within alert range",
      visibility: "Visibility",
      gpsSignal: "GPS Signal",
      liveGps: "Live GPS",
      acquiringFix: "Acquiring fix",
      stopDriving: "Stop Driving",
      metersUnit: "m",
      gpsStrong: "Strong",
      gpsGood: "Good",
      gpsFair: "Fair",
      gpsWeak: "Weak · Paused",
      gpsSearching: "Searching",
      gpsReacquiring: "Re-acquiring GPS",
      offlineCapsule: "Offline Fallback",
      reconnectingCapsule: "Reconnecting Shield",
      gpsFallbackCapsule: "Weak GPS · Local Mode",
      errorCapsule: "Connection Error",
      offlineFallbackTitle: "Connection Lost — Local Sensors Active",
      offlineFallbackBody:
        "V2V alerts paused until signal returns. Detected hazards will sync automatically.",
      gpsFallbackTitle: "Weak GPS Signal — Pings Paused",
      gpsFallbackBody:
        "Waiting for a clearer satellite fix within safety accuracy limits.",
      protocolErrorTitle: "Connection Blocked",
      queuedHazards: "queued",
      retryNow: "Retry",
      nearestHazardAt: "Nearest hazard",
      nearestVehicleAt: "Nearest vehicle",
      roadClearAhead: "Road clear ahead",
      tapToViewRadar: "Tap for radar",
    },
    radar: {
      title: "Road Ahead",
      close: "Close",
      vehiclesAheadPill: "vehicles ahead",
      privacyNote:
        "Positions are rounded and carry no identity; stopped vehicles are never shown.",
      noHazards: "No active hazards ahead",
      noHazardsSub:
        "Reported crashes, stalled vehicles, and hard brakes appear here in real time.",
      you: "You",
      aheadLabel: "AHEAD",
      reports: "reports",
      confidence: "confidence",
      distance: "Distance",
      unknownBearing: "Approximate bearing",
      closeVehicles: "Close (≤300m)",
      heatmapLegend: "Density (300–900m)",
      attribution: "© OpenStreetMap contributors · Amazon Location Service",
    },
    hazards: {
      reportHazard: "Report Hazard",
      accident: "Accident",
      stoppedVehicle: "Stopped Vehicle",
      roadObject: "Road Object",
      thickFog: "Thick Fog",
      reportSent: "Report sent",
      fogSignalSent: "Fog signal sent",
      queuedOffline: "Saved offline — will send on reconnect",
    },
    alert: {
      metersAhead: "m ahead",
      acknowledge: "Acknowledge",
      advisory: "Advisory",
      warning: "Warning",
      critical: "Critical",
      reports: "reports",
      confidence: "confidence",
      voiceMuted: "Voice muted",
      repeating: "Repeating",
      easeTo: "Ease to",
      curveWarning: "Curve ahead",
      cornerLimited: "Curve · No Braking Reserve",
    },
    settings: {
      title: "Settings",
      appearance: "Appearance",
      light: "Light",
      dark: "Dark",
      appTextLanguage: "App Text Language",
      voiceAlertLanguage: "Voice Alert Language",
      vehicleClass: "Vehicle Class",
      vehicleCar: "Car",
      vehicleTruck: "Truck",
      vehicleBus: "Bus",
      vehicleMoto: "Moto",
      alertSound: "Alert Sound",
      soundOn: "Sound On",
      muted: "Muted",
      welcomeGuide: "Welcome Guide",
      replayIntroduction: "Replay introduction",
      backgroundService: "Background Service",
      active: "Active",
      standby: "Standby",
      protocolVersion: "Protocol v1.2",
      gpsSignal: "GPS Signal",
      serverEndpoint: "Server",
      close: "Close",
    },
  },
  hi: {
    brand: {
      name: "धुंध कवच",
      tagline: "कोहरे में हाईवे सुरक्षा चेतावनी प्रणाली",
    },
    onboarding: {
      headline: "कोहरा छंटने से पहले ही आगे के खतरे को जानें।",
      subtitle:
        "कोहरे भरे हाईवे पर जब आगे चल रहे वाहन अचानक धीमे हों, रुक जाएं या कोई खतरा हो, तो बिना स्क्रीन देखे शांत वॉइस अलर्ट पाएं।",
      features: [
        {
          title: "समय रहते चेतावनी",
          description:
            "दुर्घटना, खड़े वाहन या अचानक गति कम होने की स्थिति में १ किलोमीटर तक पहले स्पष्ट दूरी के साथ वॉइस सूचना पाएं।",
        },
        {
          title: "लॉक स्क्रीन पर भी सक्रिय",
          description:
            "फोन लॉक रहने पर भी यह बैकग्राउंड में चुपचाप निगरानी करता है और कमजोर नेटवर्क पर भी दोबारा जुड़ जाता है।",
        },
        {
          title: "सरल और सुरक्षित",
          description:
            "किसी खाते या लॉगिन की जरूरत नहीं। एक टैप में दुर्घटना, खड़े वाहन, सड़क पर रुकावट या घने कोहरे की सूचना भेजें।",
        },
      ],
      appTextLanguage: "ऐप की भाषा",
      voiceAlertsLanguage: "वॉइस अलर्ट की भाषा",
      getStarted: "शुरू करें",
      langEnglish: "English",
      langHindi: "हिन्दी",
      next: "आगे बढ़ें",
      back: "पीछे",
      stepOf: "चरण",
      chooseLanguagesTitle: "अपनी भाषा चुनें",
      chooseLanguagesSubtitle:
        "ऐप के टेक्स्ट और शांत वॉइस अलर्ट के लिए अलग-अलग भाषा चुनें। आप इन्हें सेटिंग्स में कभी भी बदल सकते हैं।",
    },
    status: {
      connected: "जुड़ा हुआ",
      connecting: "जुड़ रहा है",
      reconnecting: "पुनः जुड़ रहा है",
      offline: "ऑफलाइन",
      error: "त्रुटि",
    },
    standby: {
      title: "धुंध कवच तैयार है",
      subtitle:
        "कम दृश्यता वाले मार्ग पर निकलने से पहले निगरानी शुरू करें ताकि आगे के वाहनों से समय पर सूचना मिलती रहे।",
      startDriving: "ड्राइविंग शुरू करें",
      screenLockedNote: "आपकी स्क्रीन लॉक रहने पर भी चुपचाप काम करता है",
    },
    driving: {
      backgroundProtectionActive: "बैकग्राउंड सुरक्षा सक्रिय",
      fogMode: "कोहरा मोड",
      speed: "गति",
      kmh: "किमी/घं",
      heading: "दिशा",
      vehiclesAhead: "आगे वाहन",
      withinAlertRange: "चेतावनी सीमा के भीतर",
      visibility: "दृश्यता",
      gpsSignal: "जीपीएस सिग्नल",
      liveGps: "लाइव जीपीएस",
      acquiringFix: "लोकेशन मिल रही है",
      stopDriving: "ड्राइविंग बंद करें",
      metersUnit: "मी",
      gpsStrong: "मज़बूत",
      gpsGood: "अच्छा",
      gpsFair: "सामान्य",
      gpsWeak: "कमज़ोर · रुका हुआ",
      gpsSearching: "खोज रहा है",
      gpsReacquiring: "जीपीएस फिर खोजा जा रहा है",
      offlineCapsule: "ऑफलाइन मोड",
      reconnectingCapsule: "शील्ड पुनः जुड़ रहा है",
      gpsFallbackCapsule: "कमज़ोर जीपीएस",
      errorCapsule: "कनेक्शन त्रुटि",
      offlineFallbackTitle: "नेटवर्क बंद — लोकल सेंसर सक्रिय",
      offlineFallbackBody:
        "सिग्नल आने तक V2V अलर्ट रुके हैं। खतरे अपने आप भेजे जाएंगे।",
      gpsFallbackTitle: "कमज़ोर जीपीएस — पिंग रुके हैं",
      gpsFallbackBody:
        "सुरक्षित सटीकता सीमा के भीतर बेहतर सैटेलाइट सिग्नल की प्रतीक्षा है।",
      protocolErrorTitle: "कनेक्शन अवरुद्ध",
      queuedHazards: "कतार में",
      retryNow: "पुनः प्रयास",
      nearestHazardAt: "नज़दीकी खतरा",
      nearestVehicleAt: "नज़दीकी वाहन",
      roadClearAhead: "आगे रास्ता साफ",
      tapToViewRadar: "रडार देखें",
    },
    radar: {
      title: "आगे का रास्ता",
      close: "बंद करें",
      vehiclesAheadPill: "वाहन आगे",
      privacyNote:
        "लोकेशन लगभग ११मी तक गोल की जाती है और कोई पहचान नहीं होती; रुके हुए वाहन कभी नहीं दिखाए जाते।",
      noHazards: "आगे कोई सक्रिय खतरा नहीं",
      noHazardsSub:
        "दुर्घटना, खड़े वाहन और अचानक ब्रेक की सूचना यहाँ तुरंत दिखती है।",
      you: "आप",
      aheadLabel: "आगे",
      reports: "रिपोर्ट",
      confidence: "विश्वसनीयता",
      distance: "दूरी",
      unknownBearing: "अनुमानित दिशा",
      closeVehicles: "पास (≤300मी)",
      heatmapLegend: "घनत्व (300–900मी)",
      attribution: "© OpenStreetMap contributors · Amazon Location Service",
    },
    hazards: {
      reportHazard: "खतरे की सूचना दें",
      accident: "दुर्घटना",
      stoppedVehicle: "खड़ा वाहन",
      roadObject: "सड़क पर रुकावट",
      thickFog: "घना कोहरा",
      reportSent: "सूचना भेज दी गई",
      fogSignalSent: "कोहरे की सूचना भेज दी गई",
      queuedOffline: "ऑफलाइन सहेजा गया — नेटवर्क आते ही भेजा जाएगा",
    },
    alert: {
      metersAhead: "मी आगे",
      acknowledge: "ठीक है",
      advisory: "सलाह",
      warning: "चेतावनी",
      critical: "गंभीर",
      reports: "रिपोर्ट",
      confidence: "विश्वसनीयता",
      voiceMuted: "आवाज़ बंद",
      repeating: "दोहराया जा रहा है",
      easeTo: "गति कम करें",
      curveWarning: "आगे मोड़",
      cornerLimited: "तीखा मोड़ · सावधानी बरतें",
    },
    settings: {
      title: "सेटिंग्स",
      appearance: "थीम",
      light: "लाइट",
      dark: "डार्क",
      appTextLanguage: "ऐप की भाषा",
      voiceAlertLanguage: "वॉइस अलर्ट की भाषा",
      vehicleClass: "वाहन श्रेणी",
      vehicleCar: "कार",
      vehicleTruck: "ट्रक",
      vehicleBus: "बस",
      vehicleMoto: "बाइक",
      alertSound: "अलर्ट आवाज़",
      soundOn: "आवाज़ चालू",
      muted: "म्यूट",
      welcomeGuide: "परिचय गाइड",
      replayIntroduction: "परिचय फिर देखें",
      backgroundService: "बैकग्राउंड सेवा",
      active: "सक्रिय",
      standby: "तैयार",
      protocolVersion: "प्रोटोकॉल v1.2",
      gpsSignal: "जीपीएस सिग्नल",
      serverEndpoint: "सर्वर",
      close: "बंद करें",
    },
  },
};

export function getTranslations(lang: UiLanguage): TranslationStrings {
  return TRANSLATIONS[lang] ?? TRANSLATIONS.en;
}
