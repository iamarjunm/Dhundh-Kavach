# Dhundh Kavach — Protocol v1.1 Frontend Monorepo

**Dhundh Kavach** is a real-time fog highway collision-avoidance system. This frontend npm workspaces monorepo implements the **Protocol v1.1** WebSocket contract across the **production driver mobile app** (Expo SDK 58 / React Native) and the **web control room & simulator** (Next.js App Router + Tailwind CSS v4 + `lucide-react` + MapLibre GL JS).

---

## Monorepo Layout

```text
dhundh-kavach/
├── shared/                     # @dhundh-kavach/shared
│   ├── schemas.ts              # Protocol v1.1 TypeScript types, helpers & runtime guards
│   ├── schemas.json            # Draft 2020-12 JSON Schema for all v1.1 frames
│   ├── mock-ws-server.js       # Local Protocol v1.1 WebSocket server (ws://localhost:8080)
│   ├── test-two-phone-sim.js   # Two-phone + control room Protocol v1.1 E2E test suite
│   └── assets/audio/           # Pre-generated Amazon Polly MP3 voice clips & fallback tracks
├── mobile-app/                 # @dhundh-kavach/mobile-app (Expo SDK 58, production role=driver)
│   ├── assets/logo.png         # App icon, splash & brand emblem
│   └── src/
│       ├── config/env.ts       # WSS_URL base URL (+ LAN dev-host auto-discovery), DEFAULT_LANG
│       ├── context/PreferencesContext.tsx  # AsyncStorage prefs (UI lang, voice lang, theme, onboarding)
│       ├── i18n/translations.ts            # Independent English & Hindi UI copy
│       ├── theme/theme.ts                  # Light (default) & Dark automotive palettes
│       ├── services/           # wsClient, audioAlertService (expo-audio), backgroundLocationService
│       ├── components/         # SettingsModal.tsx, SignalBars.tsx, RoadAheadModal.tsx
│       └── screens/DriverHUD.tsx           # Single-screen standby & cockpit (+ 2-step OnboardingScreen)
└── web-dashboard/              # @dhundh-kavach/web-dashboard (Next.js, role=control + role=sim)
    ├── public/logo.png         # Header brand badge & favicon
    └── src/
        ├── app/                # page.tsx, layout.tsx, globals.css, /voice/[...path]/route.ts
        ├── context/            # ThemeContext.tsx (dk_web_theme) & WebSocketContext.tsx
        └── components/
            ├── DashboardShell.tsx          # 2-tab shell (Live Map default + Simulator)
            ├── SignalStrengthBars.tsx      # 4-bar link & telemetry freshness meter
            ├── DemoPhoneAlertModal.tsx     # Ephemeral role=driver ahead-hazard alert tester
            ├── map/            # <LiveMapView /> (full-screen MapLibre GL + floating drawers + Amazon Location)
            └── simulator/      # <HighwaySimulator /> (centered Car 1, zero-overlap, edge cases)
```

---

## System Architecture (Protocol v1.1)

One WebSocket endpoint serves three isolated roles separated by the `role` query parameter:

```text
wss://{apiId}.execute-api.ap-south-1.amazonaws.com/v1?sid={uuid}&role={role}&lang={hi|en}&pv=1
```

```mermaid
flowchart LR
    Driver["Mobile App (role=driver)\nGPS + Accelerometer + expo-audio"]
    Control["Web Live Map (role=control)\nMapLibre GL + Amazon Location"]
    AlertPhone["Web Alert Phone Modal\n(ephemeral role=driver)"]
    Sim["Web Simulator (role=sim)\nComparison & 5-Car Convoy"]
    WS["WebSocket Backend\n(Local Mock or AWS API Gateway /v1)"]
    Weather["Weather API\n(Backend-owned -> fogMode & visibilityM)"]

    Driver -->|"ping, hazard, ack"| WS
    WS -->|"connected, config, hazards, alert, clear"| Driver
    AlertPhone -->|"ping, hazard (one-shot)"| WS
    Control -->|"subscribe, hb"| WS
    WS -->|"connected, fleet, pong"| Control
    Sim -->|"simTick (5 Hz)"| WS
    WS -->|"connected, simAlerts"| Sim
    Weather --> WS
```

| Role | Surface | Sends | Receives |
| :--- | :--- | :--- | :--- |
| `driver` | Mobile App (1 phone = 1 car) & Web `Alert Phone` ephemeral sender | `ping`, `hazard`, `ack` | `connected`, `config`, `hazards`, `alert`, `clear`, `error` |
| `control` | Web Live Map (read-only) | `subscribe`, `hb` | `connected`, `fleet`, `pong`, `error` |
| `sim` | Web Comparison & 5-Car Simulator | `simTick` | `connected`, `simAlerts`, `error` |

> **Isolation guarantee**: `control` is strictly read-only and never receives `sid` values (positions are rounded and anonymous). `sim` virtual vehicles remain invisible to real `driver` clients unless the backend explicitly sets `SIM_VISIBLE=true`.

---

## How Protocol v1.1 Works End-to-End

1. **Handshake first**: Clients never send `ping` or `hazard` until the server returns `{ type: "connected", sid, serverTime, config }`. Detection thresholds (`brakeThresholdMs2`, `brakeMinDurationMs`, `crashThresholdMs2`, `stoppedSeconds`), ping cadence (`pingIntervalMs`, `pingDistanceM`), `maxAccuracyM`, `alertRadiusM`, `fogMode`, and `visibilityM` come authoritatively from `connected.config` and partial `config` updates.
2. **Wire units**: Coordinates use `lat` and `lon` (WGS84). `speed` is always **metres per second (`m/s`)** on the wire and multiplied by `3.6` only for UI display. `heading` is `0–359.9°` clockwise or `null` (sent as `null` when unknown; frozen below `2.8 m/s`).
3. **Two-stage hazard reporting**:
   - Stage 1 fires immediately on accelerometer threshold (`gpsConfirmed: false`, fresh `clientEventId` UUID v4).
   - Stage 2 checks GPS speed drop ~1.4 s later; if confirmed, it resends the **same `clientEventId`** with `gpsConfirmed: true` so the backend deduplicates and escalates confidence (`0.50 → 0.75`).
4. **Voice alerts & `ack`**: Alerts carry `clipKey`, `distanceM`, `distanceBucket` (`1000 | 700 | 500 | 300 | 150`), and `urgency` (`advisory` amber once without interrupting, `warning` red once interrupting, `critical` flashing red repeating every 4 s until `clear`). After playback starts (or fails/mutes), the phone sends `ack` with `played: true | false` and `playedAt`.
5. **Reconnect & offline queue**:
   - Close `1000`: normal close, no retry.
   - Close `4400`: bad query param / wrong `pv`, hard error, no retry.
   - Close `4429`: rate-limited, retry after 30 s minimum.
   - Close `1001` / `1006`: exponential backoff (`1s → 2s → 4s → 8s`, capped at `15s`) with up to 30% random jitter, reusing the persisted `sid` (`dk_driver_sid_v1` on mobile) and resetting `seq = 0`.
   - While offline, **only `hazard` frames** are queued (cap 10, keeping most recent); stale `ping` frames are dropped. Queued hazards flush in order after the reconnect handshake + fresh `ping`.
   - Duplicate `alertId` deliveries are ignored via `seenAlertIds`.

---

## Mobile App (`/mobile-app`, Expo SDK 58, `role=driver`)

The mobile app is **production-only** — it contains no simulation buttons, virtual speed controls, or demo triggers.

### First-Launch Onboarding (`OnboardingScreen`)
- 2-step, zero-scroll welcome guide shown on initial launch (and replayable anytime from Settings):
  - **Step 1 (Overview)**: Brand logo, core value proposition, and 3 concise feature highlights with `Next` CTA.
  - **Step 2 (Languages)**: Independent language pickers persisted in `AsyncStorage`:
    - **App Text Language** (`English` | `हिन्दी`, default `en` — `dk_ui_lang_v1`) controls all UI labels and buttons.
    - **Voice Alert Language** (`हिन्दी` | `English`, default `hi` — `dk_voice_lang_v1`) controls the `lang` query parameter and spoken voice alert clips.
- Onboarding completion (`dk_onboarding_done_v1`) and theme preference (`dk_theme_mode_v1`, default `light`) are persisted alongside the anonymous UUID v4 driver `sid` (`dk_driver_sid_v1`).

### Header & Settings (`SettingsModal`)
- **Icon-only top bar**: Dhundh Kavach logo + brand/status dot on the left; Audio Mute / Unmute, Light / Dark Theme (defaults to Light Mode), and Settings gear icons on the right.
- **Slide-up `SettingsModal`**: Appearance (`Light` / `Dark`), App Text Language, Voice Alert Language, Alert Sound switch, Replay Welcome Guide, Background Service status, compact 4-bar GPS signal readout, and active WebSocket server endpoint readout.

### Background Execution, Sensors & Telemetry Fallback
- **`expo-location` + `expo-task-manager`**: continuous foreground and background GPS streaming (`ping` throttled by `config.pingIntervalMs` and `config.pingDistanceM`), dropping inaccurate (`acc > maxAccuracyM`) or stale (`> 10 s`) fixes automatically.
- **`expo-notifications`**: sticky Android foreground notification reading **`"Dhundh Kavach Active — Monitoring Road Ahead"`** (switching cleanly to offline fallback wording when disconnected) with a **`"Disconnect / Stop Driving"`** action button.
- **`expo-sensors` Accelerometer**: two-stage brake and crash detection (`gpsConfirmed: false` immediately, followed ~1.4 s later by GPS speed-drop confirmation with the same `clientEventId` and `gpsConfirmed: true`).
- **Automated telemetry fallback**: persists the last-known numeric server detection thresholds (`dk_last_config_v1`) for weak-signal cold starts while keeping `fogMode: false` and `visibilityM: null` until live server confirmation; surfaces honest `live` / `gps_fallback` / `offline_fallback` / `error` states with queued hazard count and a `Retry` action (disabled on fatal close code `4400`).
- **Persisted anonymous identity**: UUID v4 `sid` stored in `AsyncStorage` (`dk_driver_sid_v1`) and reused across app restarts and reconnects.

### Standby & Active Driving Cockpit (`DriverHUD.tsx`)
- **Single-screen layout**: Fits cleanly within one phone screen with zero vertical scrolling across standby, active driving, fallback banners, and alert states.
- **Start Driving**: unlocks `expo-audio` inside the tap handler, opens the `role=driver` WebSocket (auto-discovering the LAN dev host in Expo dev builds if `EXPO_PUBLIC_WSS_URL` is unset), waits for `connected`, sends an initial `ping`, starts GPS + accelerometer monitoring, and posts the sticky Android notification.
- **Status Capsule & Fallback Banner**: pulsing **Background Protection Active** indicator (+ **Fog Mode** amber pill when `config.fogMode === true`), or a compact amber/rose fallback banner when offline or in weak/stale GPS mode.
- **Hero Speedometer**: `msToKmh(speed)` (`km/h`) + heading.
- **2-Column Telemetry Cards**:
  - **Vehicles Ahead (Tappable)**: live anonymous count (`hazards.vehiclesAhead`) with nearest active hazard distance (`Nearest hazard Xm` or `Road clear ahead`). Tapping opens **`RoadAheadModal.tsx`**, a polar distance radar plotting every real active hazard at its relative bearing and distance while keeping other vehicles' coordinates anonymous per Protocol v1.1.
  - **GPS Signal / Visibility**: visual 4-bar GPS signal strength meter (`SignalBars.tsx`) with horizontal accuracy (`±Xm`) and localized quality label (`Strong` / `Good` / `Fair` / `Weak · Paused` / `Searching` / `Re-acquiring GPS`); displays `config.visibilityM` alongside the compact GPS bar pill when provided by the server.
- **2×2 Report Hazard Cards**: sends `kind: "manual"` frames with `manualKind`:
  - **Accident** (`accident` → `hz_crash_*`)
  - **Stopped Vehicle** (`stopped` → `hz_stopped_*`)
  - **Road Object** (`object` → `hz_manual_*`)
  - **Thick Fog** (`fog` — raises crowd fog signal toward `config.fogMode`, sends no alert)
- **Stop Driving**: cleanly stops location polling, accelerometer, and sticky notification, and closes the WebSocket with code `1000`.

### Alert Banner (on incoming `alert`)
- Styled by `urgency`:
  - **`advisory`** — amber, plays once without interrupting.
  - **`warning`** — red, plays once interrupting current audio.
  - **`critical`** — flashing red, repeats every **4 s** until `clear`.
- Softened visually when `confidence < 0.5`; shows exact `distanceM`, calm Hindi/English caption, `reports` count, and **Acknowledge**.

---

## Web Dashboard (`/web-dashboard`)

Built with **Next.js App Router**, **Tailwind CSS v4**, **`lucide-react`**, and **MapLibre GL JS**. Defaults to **Light Mode** with a **Dark Mode** toggle persisted in `localStorage` (`dk_web_theme`) that switches both **Tailwind `dark:*` styling** and **MapLibre GL Light/Dark cartography**.

### Top Navigation Bar (`DashboardShell.tsx`)
- **Live Map / Simulator** 2-tab segmented control (`Live Map` default; `HighwaySimulator` stays mounted in the background so `Include Sim` streams live vehicles to the map).
- **`Alert Phone`** button — opens `DemoPhoneAlertModal` (pulses when a live vehicle is present on the corridor).
- **Sound On / Muted** icon toggle — unlocks browser audio and controls playback.
- **Light / Dark Theme** icon toggle (`dk_web_theme`).
- **Connection & Signal Pill** — 4-bar `<SignalStrengthBars />` indicator with status (`Live · control` / `Stale · control` / `Live · sim` / `Reconnecting` / `Error` / `Offline`) and a **Retry** button when offline or errored.

### `Alert Phone` Modal (`DemoPhoneAlertModal.tsx`)
- Dispatches a realistic ahead-hazard test alert to connected driver phones over Protocol v1.1:
  - **Hazard selector**: `Hard Brake` (`kind: "brake"`), `Accident` (`manualKind: "accident"`), `Stopped Vehicle` (`manualKind: "stopped"`), `Object on Road` (`manualKind: "object"`).
  - **Distance ahead**: `150m` (`Critical`), `300m` / `500m` / `700m` (`Warning`), `1000m` (`Advisory`).
  - **Live Voice Preview**: shows the calm Hindi & English caption from `getClipCaption()`, clip key (`hz_*_{distance}`), and a **`Test Audio`** button.
  - **Dispatch flow**: opens an ephemeral `role=driver` WebSocket (fresh UUID v4 `sid`, `lang=hi`, `pv=1`), waits for `connected`, sends a `ping` and `hazard` projected ahead of the first detected live vehicle (or the Yamuna Expressway corridor default if none is online), and closes cleanly with code `1000`.

### Tab 1: Full-Screen Live Map (`LiveMapView.tsx` — `role=control`)
- **Edge-to-Edge Map Canvas**: Full-viewport MapLibre GL JS map connected to **Amazon Location Service** when `NEXT_PUBLIC_AMAZON_LOCATION_API_KEY` is configured (otherwise renders the Light/Dark vector corridor map synced with `dk_web_theme`), with `ResizeObserver`, native **Fullscreen** toggle, **Fog Overlay**, **Reset View**, and smart camera auto-focus on live deployed phones when `Include Sim` is off. Sends viewport `subscribe` frames clamped to `<= 0.95° × 0.95°` on pan/zoom and `hb` heartbeats every `240 s`.
- **Floating Left Drawer (Corridor Feed)**: Collapsible glassmorphic panel with **`Include Sim`** toggle (defaults to `false`), Active Alerts & Hazards list, and anonymous vehicle rows (`#1`, `#2`, speed in km/h — never any `sid`).
- **Floating Right Drawer (Activity Log)**: Collapsible human-readable `Activity Log` (`connected`, `subscribe`, `pong`, `error`, and `demo_alert` dispatches).
- **Floating HUD Chips**: Top-left live counters (`Vehicles`, `Hazards`, `Alerts/60s`) + mode pill (`Live Only` / `Live + Sim`), bottom-center click-to-inspect popovers, bottom-left tile source chip, and bottom-right **Telemetry Freshness & 4-Bar Signal Pill** (`Telemetry Live` / `Stale Feed` / `Fallback · Reconnecting` / `Telemetry Offline`).

### Tab 2: Highway Simulator (`HighwaySimulator.tsx` — `role=sim`)
- Camera-centered 5-car convoy (`c02` ahead, `c01` centered at `54%` with scrolling dashed road stripes, `c03`–`c05` behind) streaming 5 Hz `simTick` frames (`run_convoy_01`).
- **Directional V2V & Zero-Overlap Physics**: Leading vehicles ahead of `c01` (`c02`) never receive alerts and keep cruising (enforced in both `mock-ws-server.js` and the simulator physics), while trailing cars (`c03`–`c05`) decelerate cleanly with enforced minimum same-lane gap (`48m`) and cross-lane stagger (`36m`).
- **Interactive Edge Cases**: **Sudden Brake** (2-stage `gpsConfirmed: false` → 1.4 s `gpsConfirmed: true`), **Test Crash** (`42 m/s²`), **Stopped Vehicle**, **Manual Hazard**, **Pothole Reject** (`180ms < 400ms` duration guard — zero false alarm), **Thick Fog (25m)** toggle, and **Reset**.
- **Displays**: Inline `15m–150m` fog visibility slider, Car-1-relative distance axis (`-140m` to `+120m`), `Backend decision time` (`serverLatencyMs`), calm Hindi/English caption banner, `/voice/{clipKey}.mp3` playback, and a 5-item `Recent Events` feed.

---

## Running Locally

```bash
npm install
npm run mock-ws     # Terminal 1: local Protocol v1.1 mock server on ws://localhost:8080
npm run dev:web     # Terminal 2: Next.js dashboard (http://localhost:3000)
npm run dev:mobile  # Terminal 3: Expo SDK 58 dev server
```

Checks:

```bash
npm run typecheck   # Type-checks shared, mobile-app, and web-dashboard
npm run build:web   # Production Next.js build
node shared/test-two-phone-sim.js   # Two-phone + control room Protocol v1.1 E2E test
```

> **Local physical phone note**: Phones on Wi-Fi cannot reach `localhost` — set `EXPO_PUBLIC_WSS_URL=ws://<your-laptop-LAN-IP>:8080` in `mobile-app/.env` during local testing. For locked-screen background GPS + persistent notification controls on Android, build a dev build/APK (`npx expo run:android` or EAS Build) instead of Expo Go.

---

## AWS Backend Configuration

Copy [.env.example](.env.example) and configure these gitignored environment files using the **base WebSocket URL only** (do not append query params — `buildWsUrl()` appends `sid`, `role`, `lang`, and `pv=1`):

**`web-dashboard/.env.local`**:
```env
NEXT_PUBLIC_WSS_URL=wss://{apiId}.execute-api.ap-south-1.amazonaws.com/v1
NEXT_PUBLIC_AMAZON_LOCATION_MAP_NAME=<map-name>
NEXT_PUBLIC_AMAZON_LOCATION_API_KEY=<api-key>
NEXT_PUBLIC_AMAZON_LOCATION_REGION=ap-south-1
```

**`mobile-app/.env`**:
```env
EXPO_PUBLIC_WSS_URL=wss://{apiId}.execute-api.ap-south-1.amazonaws.com/v1
```

### Voice Clips (`shared/assets/audio/` → `/voice/{clipKey}.mp3`)
- `shared/assets/audio/` currently holds 3 silent placeholder MP3 fallback tracks (`HARD_BRAKE_AHEAD.mp3`, `FOG_PILEUP_RISK.mp3`, `GENERIC_HAZARD.mp3`).
- Place the 40 pre-generated Amazon Polly MP3 clips (`hz_{brake|crash|stopped|manual}_{1000|700|500|300|150}.mp3`) in `shared/assets/audio/` — the Next.js route `/voice/[...path]` serves them automatically. On mobile, register their static `require(...)` entries in `mobile-app/src/services/audioAlertService.ts`.
