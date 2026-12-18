# Dhundh Kavach — Protocol v1.1 Frontend Monorepo

**Dhundh Kavach** is a real-time fog highway collision-avoidance system. This frontend-only npm workspaces monorepo implements the **Protocol v1.1** WebSocket contract across both the **100% production-only driver mobile app** (Expo SDK 58 / React Native) and the **web control room + simulator** (Next.js App Router + Tailwind CSS v4 + `lucide-react` + MapLibre GL JS).

---

## Monorepo Layout

```text
dhundh-kavach/
├── docs/
│   └── AAYUSHI_HANDOFF.md      # Backend handoff guide & rehearsal checklist for Aayushi
├── shared/                     # @dhundh-kavach/shared
│   ├── schemas.ts              # Locked Protocol v1.1 TypeScript types, helpers & guards
│   ├── schemas.json            # Draft 2020-12 JSON Schema for all v1.1 frames
│   ├── mock-ws-server.js       # Local Protocol v1.1 WebSocket server (ws://localhost:8080)
│   └── assets/audio/           # Placeholder MP3s (replace with Aayushi's Polly clips)
├── mobile-app/                 # @dhundh-kavach/mobile-app (Expo SDK 58, production role=driver)
│   └── src/
│       ├── config/env.ts       # WSS_URL base URL, DEFAULT_LANG, fallback GPS position
│       ├── context/PreferencesContext.tsx  # AsyncStorage prefs (UI lang, voice lang, theme, onboarding)
│       ├── i18n/translations.ts            # Independent English & Hindi UI copy
│       ├── theme/theme.ts                  # Light (default) & Dark automotive palettes
│       ├── services/           # wsClient, audioAlertService (expo-audio), backgroundLocationService
│       └── screens/DriverHUD.tsx           # Standby & cockpit (+ OnboardingScreen & SettingsModal)
└── web-dashboard/              # @dhundh-kavach/web-dashboard (Next.js, role=control + role=sim)
    └── src/
        ├── app/                # page.tsx, layout.tsx, globals.css, /voice/[...path]/route.ts
        ├── context/            # ThemeContext.tsx (dk_web_theme) & WebSocketContext.tsx
        └── components/
            ├── DashboardShell.tsx
            ├── DemoPhoneAlertModal.tsx     # "Alert Phone" ephemeral role=driver hazard dispatcher
            ├── map/            # <LiveMapView /> (MapLibre GL + Light/Dark cartography + Amazon Location)
            └── simulator/      # <ComparisonView /> & <HighwaySimulator />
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

> **Isolation guarantee**: `control` is strictly read-only and never sees `sid` values (positions are rounded & anonymous). `sim` virtual vehicles are invisible to real `driver` phones unless the backend is explicitly started with `SIM_VISIBLE=true`.

---

## How Protocol v1.1 Works End-to-End

1. **Handshake first**: Clients never send `ping` or `hazard` until the server returns `{ type: "connected", sid, serverTime, config }`. Detection thresholds (`brakeThresholdMs2`, `brakeMinDurationMs`, `crashThresholdMs2`, `stoppedSeconds`), ping cadence (`pingIntervalMs`, `pingDistanceM`), `maxAccuracyM`, `alertRadiusM`, `fogMode`, and `visibilityM` all come authoritatively from `connected.config` and partial `config` updates.
2. **Wire units**: Coordinates use `lat` and `lon` (WGS84). `speed` is always **metres per second (`m/s`)** on the wire and multiplied by `3.6` only for UI display. `heading` is `0–359.9°` clockwise or `null` (honestly sent as `null` when unknown; frozen below `2.8 m/s`).
3. **Two-stage hazard reporting**:
   - Stage 1 fires immediately on accelerometer threshold (`gpsConfirmed: false`, fresh `clientEventId` UUID v4).
   - Stage 2 checks GPS speed drop ~1.4 s later; if confirmed, it resends the **same `clientEventId`** with `gpsConfirmed: true` so the backend deduplicates and escalates confidence (`0.50 → 0.75`).
4. **Voice alerts & `ack`**: Alerts carry `clipKey`, `distanceM`, `distanceBucket` (`1000 | 700 | 500 | 300 | 150`), and `urgency` (`advisory` amber once without interrupting, `warning` red once interrupting, `critical` flashing red repeating every 4 s until `clear`). After playback begins (or fails/mutes), the phone sends `ack` with `played: true | false` and `playedAt`.
5. **Reconnect & offline queue**:
   - Close `1000`: normal close, no retry.
   - Close `4400`: bad query param / wrong `pv`, hard error, no retry.
   - Close `4429`: rate-limited, retry after 30 s minimum.
   - Close `1001` / `1006`: exponential backoff (`1s → 2s → 4s → 8s`, capped at `15s`) with up to 30% random jitter, reusing the persisted `sid` (`dk_driver_sid_v1` on mobile) and resetting `seq = 0`.
   - While offline, **only `hazard` frames** are queued (cap 10, keeping most recent); stale `ping` frames are dropped. Queued hazards flush in order after the reconnect handshake + initial `ping`.
   - Duplicate `alertId` deliveries are ignored via `seenAlertIds`.

---

## Mobile App — Screens & Controls (`/mobile-app`, Expo SDK 58, `role=driver`)

The mobile app is **100% production-only** — it contains **zero simulation buttons, virtual speed controls, or demo triggers**. Demo alert injection lives exclusively on the web dashboard (`Alert Phone`).

### First-Launch Onboarding (`OnboardingScreen`)
- Shown on initial launch (and replayable anytime from Settings).
- Includes live, **independent** language pickers persisted in `AsyncStorage`:
  - **App Text Language** (`English` | `हिन्दी`, default `en` — stored under `dk_ui_lang_v1`) controls every screen label and button.
  - **Voice Alert Language** (`हिन्दी` | `English`, default `hi` — stored under `dk_voice_lang_v1`) controls the `lang` query parameter and spoken voice alert clips.
- Onboarding completion (`dk_onboarding_done_v1`) and theme preference (`dk_theme_mode_v1`, default `light`) are persisted alongside the anonymous UUID v4 driver `sid` (`dk_driver_sid_v1`).

### Header & Settings (`SettingsModal`)
- **Clean, automotive icon-only header**:
  - **Audio Mute / Unmute** icon toggle.
  - **Light / Dark Theme** icon toggle (defaults to **Light Mode**).
  - **Settings** gear icon opening the slide-up **`SettingsModal`**.
- **Slide-up `SettingsModal`**:
  - **Appearance** (`Light` / `Dark`)
  - **App Text Language** (`English` | `हिन्दी`)
  - **Voice Alert Language** (`हिन्दी` | `English`)
  - **Alert Sound** on/off switch
  - **Replay Welcome Guide** (re-opens `OnboardingScreen`)
  - **Background Service** status (`Active` / `Standby`)

### Full Background Execution & Sensors
- **`expo-location` + `expo-task-manager`**: continuous foreground and background GPS streaming (`ping` throttled by `config.pingIntervalMs` and `config.pingDistanceM`).
- **`expo-notifications`**: sticky Android foreground notification reading **`"Dhundh Kavach Active — Monitoring Road Ahead"`** with a **`"Disconnect / Stop Driving"`** action button.
- **`expo-sensors` Accelerometer**: two-stage brake and crash detection (`gpsConfirmed: false` immediately, followed ~1.4 s later by GPS speed-drop confirmation with the same `clientEventId` and `gpsConfirmed: true`).
- **Persisted anonymous identity**: UUID v4 `sid` persisted in `AsyncStorage` (`dk_driver_sid_v1`) and reused across app restarts and reconnects.

### Standby & Active Driving Cockpit (`DriverHUD.tsx`)
- **Start Driving**: unlocks `expo-audio` inside the tap handler, opens the `role=driver` WebSocket, waits for `connected`, sends an initial `ping`, starts GPS + accelerometer monitoring, and posts the sticky Android notification.
- **Active Status Pills**: pulsing **Background Protection Active** indicator (+ **Fog Mode** amber pill when `config.fogMode === true`).
- **Hero Speedometer**: `msToKmh(speed)` (`km/h`) + heading.
- **2-Column Telemetry Cards**:
  - **Vehicles Ahead**: live count only (`hazards.vehiclesAhead` — never other drivers' coordinates).
  - **Visibility / GPS**: shows `config.visibilityM` when non-null, otherwise GPS accuracy (`±Xm`).
- **2×2 Report Hazard Cards**: sends standard `kind: "manual"` frames with `manualKind`:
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

## Web Dashboard — Pages & Controls (`/web-dashboard`)

Built with **Next.js App Router**, **Tailwind CSS v4**, **`lucide-react`**, and **MapLibre GL JS**. Defaults to **Light Mode** with a **Dark Mode** toggle persisted in `localStorage` (`dk_web_theme`) that switches both **Tailwind `dark:*` styling** and **MapLibre GL Light/Dark cartography**.

### Top Navigation Bar (`DashboardShell.tsx`)
- **Comparison / Live Map / Simulator** segmented tabs.
- **`Alert Phone`** button — opens `DemoPhoneAlertModal` (shows a live pulse dot when a real phone is detected on the corridor).
- **Sound On / Muted** icon toggle — unlocks browser audio and controls playback.
- **Light / Dark Theme** icon toggle (`dk_web_theme`).
- **Connection Pill** (`Live · control` / `Live · sim` / `Reconnecting` / `Error` / `Offline`) with a **Retry** button when offline or errored.

### `Alert Phone` Modal (`DemoPhoneAlertModal.tsx` — Zero Backend Changes)
- Lets operators trigger a realistic ahead-hazard on connected driver phones **directly against Aayushi's real production backend with zero backend changes**:
  - **Hazard selector**: `Hard Brake` (`kind: "brake"`), `Accident` (`manualKind: "accident"`), `Stopped Vehicle` (`manualKind: "stopped"`), `Object on Road` (`manualKind: "object"`).
  - **Distance ahead**: `150m` (`Critical`), `300m` / `500m` / `700m` (`Warning`), `1000m` (`Advisory`).
  - **Live Voice Preview**: shows the exact Hindi & English calm caption from `getClipCaption()`, clip key (`hz_*_{distance}`), and a **`Test Audio`** button.
  - **How it dispatches**: opens an ephemeral Protocol v1.1 `role=driver` WebSocket (fresh UUID v4 `sid`, `lang=hi`, `pv=1`), waits for `connected`, sends a `ping` and `hazard` projected ahead of the first detected live phone (or the Yamuna Expressway corridor default if no phone is online), and closes cleanly with code `1000`.

### Tab 1: Comparison (`ComparisonView.tsx` — `role=sim`)
- Runs two synchronized 5-car scenarios at 90 km/h in 20 m dense fog, streaming 5 Hz `simTick` frames in `m/s` for **both** runs:
  - **Without Dhundh Kavach (`run_no_app_01`)**: ignores `simAlerts`; drivers react only to visual sight distance → chain-reaction pile-up.
  - **With Dhundh Kavach (`run_with_app_01`)**: feeds received `simAlerts` directly into the braking model → smooth deceleration, zero collisions (with offline fallback if WS is disconnected).
- **Controls & Readouts**: `Run Synchronized Demo`, `Reset`, `Collisions Prevented`, `Stopping Distance Saved`, `Backend decision time` (`serverLatencyMs`), per-lane summary bars, and calm Hindi/English voice cue captions.

### Tab 2: Live Map (`LiveMapView.tsx` — `role=control`)
- **Left Sidebar**: Anonymous live counters (`Vehicles`, `Hazards`, `Alerts/60s`), **Include Sim** toggle (defaults to `false`), Active Hazards list, and anonymous vehicle rows (`#1`, `#2`, speed in km/h — never any `sid`).
- **Center Stage**: MapLibre GL JS map connected to **Amazon Location Service** when `NEXT_PUBLIC_AMAZON_LOCATION_API_KEY` is configured (otherwise renders the Light/Dark vector corridor map synced with `dk_web_theme`). Sends viewport `subscribe` frames clamped to `<= 0.95° × 0.95°` on pan/zoom and `hb` heartbeats every `240 s`. Includes `Fog Overlay` toggle, `Reset View`, and click-to-inspect popovers.
- **Right Sidebar**: Concise human-readable `Activity Log` (`connected`, `subscribe`, `pong`, `error`, and `demo_alert` dispatches).

### Tab 3: Simulator (`HighwaySimulator.tsx` — `role=sim`)
- 5-car convoy (`c01`–`c05`) on the Yamuna Expressway corridor streaming 5 Hz `simTick` frames (`run_convoy_01`).
- **Buttons**:
  - `Trigger Sudden Speed Drop (Car 1)`: drops `c01` from 85 → 10 km/h and injects `{ vid: "c01", kind: "brake", peak: 7.9, durationMs: 640, gpsConfirmed: true }`.
  - `Trigger Test Crash (c01)`: injects `{ vid: "c01", kind: "crash", peak: 42.0, gpsConfirmed: true }` (sim-isolated unless backend sets `SIM_VISIBLE=true`).
  - `Reset`: restores convoy speeds and clears active banners.
- **Controls & Displays**: Inline `15m–150m` fog visibility slider, backward alert propagation highlights across `c02`–`c05`, `Backend decision time` (`serverLatencyMs`), calm Hindi/English caption banner, `/voice/{clipKey}.mp3` playback, and a 5-item `Recent Events` feed.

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
```

> **Local physical phone note**: Phones on Wi-Fi cannot reach `localhost` — set `EXPO_PUBLIC_WSS_URL=ws://<your-laptop-LAN-IP>:8080` in `mobile-app/.env` during local testing. For true locked-screen background GPS + notification tray controls on Android, build a dev build/APK (`npx expo run:android` or EAS Build) instead of Expo Go.

---

## Connecting to Aayushi's Live AWS Backend

Copy [.env.example](.env.example) and create these two gitignored files using the **base URL only** (do not append query params — `buildWsUrl()` adds `sid`, `role`, `lang`, and `pv=1`):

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
- Currently `shared/assets/audio/` contains 3 silent placeholder MP3s (`HARD_BRAKE_AHEAD.mp3`, `FOG_PILEUP_RISK.mp3`, `GENERIC_HAZARD.mp3`).
- Drop Aayushi's 40 Amazon Polly MP3 clips (`hz_{brake|crash|stopped|manual}_{1000|700|500|300|150}.mp3`) into `shared/assets/audio/` — the Next.js route `/voice/[...path]` serves them automatically. On mobile, add their static `require(...)` entries in `mobile-app/src/services/audioAlertService.ts`.

---

## Backend Handoff Checklist (Aayushi)

See the full guide in **[docs/AAYUSHI_HANDOFF.md](docs/AAYUSHI_HANDOFF.md)** — confirming **zero backend changes** are needed for either the production mobile app or the web `"Alert Phone"` demo modal, plus the exact env vars and how to check `ack.played === false` in CloudWatch during rehearsal.

- [ ] Deploy API Gateway WebSocket `/v1` enforcing `sid`, `role`, `lang`, `pv=1` (close `4400` on invalid).
- [ ] Send `connected` + authoritative `config` (including weather-sourced `fogMode` and `visibilityM`, or `null` when unavailable) and broadcast partial `config` updates when fog flips.
- [ ] Deliver the 40 calm Hindi/English Polly MP3 clips (never using "brake" / "stop").
- [ ] Keep `SIM_VISIBLE=false` during real phone stage demos so browser simulator runs cannot interfere with real phones (`Alert Phone` uses a standard `role=driver` socket and works with `SIM_VISIBLE=false`).
- [ ] Optionally expose `GET /health` to warm Lambda before demos.
