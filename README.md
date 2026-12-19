# Dhundh Kavach — Protocol v1.2 Frontend Monorepo

**Dhundh Kavach** is a real-time fog highway collision-avoidance system. This frontend npm workspaces monorepo implements the **Protocol v1.2** WebSocket & REST contract (`pv=1`, region `ap-southeast-2`) across the **production driver mobile app** (Expo SDK 58 / React Native) and the **web control room & simulator** (Next.js App Router + Tailwind CSS v4 + `lucide-react` + MapLibre GL JS).

---

## Monorepo Layout

```text
dhundh-kavach/
├── shared/                     # @dhundh-kavach/shared
│   ├── schemas.ts              # Protocol v1.2 TypeScript types, helpers & runtime guards
│   ├── schemas.json            # Draft 2020-12 JSON Schema for all v1.2 frames
│   ├── mock-ws-server.js       # Local Protocol v1.2 WebSocket server (ws://localhost:8080)
│   ├── test-two-phone-sim.js   # Two-phone + control room Protocol v1.2 E2E test suite
│   └── assets/audio/           # Pre-generated Amazon Polly MP3 voice clips & fallback tracks
├── mobile-app/                 # @dhundh-kavach/mobile-app (Expo SDK 58, production role=driver)
│   ├── assets/logo.png         # App icon, splash & brand emblem
│   └── src/
│       ├── config/env.ts       # WSS_URL (+ LAN dev-host auto-discovery), REST_BASE_URL, MAP_STYLE_URL
│       ├── context/PreferencesContext.tsx  # AsyncStorage prefs (UI lang, voice lang, theme, vehicleClass)
│       ├── i18n/translations.ts            # Independent English & Hindi UI copy
│       ├── theme/theme.ts                  # Light (default) & Dark automotive palettes
│       ├── services/           # wsClient, audioAlertService (expo-audio), backgroundLocationService
│       ├── components/         # SettingsModal.tsx, SignalBars.tsx, RoadAheadModal.tsx (Hybrid Map + Heatmap)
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
            ├── map/            # <LiveMapView /> (full-screen MapLibre GL + proxied Amazon Location)
            └── simulator/      # <HighwaySimulator /> (centered Car 1, zero-overlap, edge cases)
```

---

## System Architecture (Protocol v1.2)

One WebSocket endpoint serves three isolated roles separated by the `role` query parameter:

```text
wss://{apiId}.execute-api.ap-southeast-2.amazonaws.com/v1?sid={uuid}&role={role}&lang={hi|en}&pv=1
```

> **Region note**: The AWS backend runs in **`ap-southeast-2`** (`ap-south-1` is blocked by an organization SCP).

```mermaid
flowchart LR
    Driver["Mobile App (role=driver)\nGPS + Accelerometer + expo-audio\nHybrid Map + Density Heatmap"]
    Control["Web Live Map (role=control)\nFull-Screen MapLibre GL"]
    AlertPhone["Web Alert Phone Modal\n(ephemeral role=driver)"]
    Sim["Web Simulator (role=sim)\nCentered 5-Car Convoy"]
    WS["WebSocket Backend\n(Local Mock or AWS API Gateway /v1)"]
    Proxy["Map Tile Proxy\nGET /map/style · /tiles · /fog"]

    Driver -->|"ping (vehicleClass), hazard, reaction, setLang, hello, ack"| WS
    WS -->|"connected, config, hazards, traffic, alert, hazardAck, langChanged, clear"| Driver
    AlertPhone -->|"ping, hazard (one-shot)"| WS
    Control -->|"subscribe, hb, hello"| WS
    WS -->|"connected, fleet, pong"| Control
    Sim -->|"simTick (5 Hz), hello"| WS
    WS -->|"connected, simAlerts"| Sim
    Proxy --> Control
    Proxy --> Driver
```

| Role | Surface | Sends | Receives |
| :--- | :--- | :--- | :--- |
| `driver` | Mobile App (1 phone = 1 car) & Web `Alert Phone` ephemeral sender | `ping` (`vehicleClass`), `hazard`, `reaction`, `ack`, `setLang`, `getConfig`, `hello` | `connected`, `config`, `hazards`, `traffic`, `alert`, `hazardAck`, `langChanged`, `clear`, `error` |
| `control` | Web Live Map (read-only) | `subscribe`, `hb`, `hello` | `connected`, `fleet`, `pong`, `error` |
| `sim` | Web Highway Simulator | `simTick`, `hello` | `connected`, `simAlerts`, `error` |

---

## How Protocol v1.2 Works End-to-End

1. **Handshake first (with `hello` safety nudge)**: The server pushes `{ type: "connected", sid, serverTime, config }` unprompted. If it has not arrived within `1.5s`, clients send `{ type: "hello" }` to nudge delivery. No `ping` or `hazard` is sent until `connected` arrives.
2. **Wire units**: Coordinates use `lat` and `lon` (WGS84). `speed` is always **metres per second (`m/s`)** on the wire (`× 3.6` only for display). `heading` is `0–359.9°` clockwise or `null` (frozen below `2.8 m/s`). `ping` accepts optional `vehicleClass` (`car` / `truck` / `bus` / `motorcycle`).
3. **Two-stage hazard reporting + `reaction` cascade guard**:
   - Stage 1 fires immediately on accelerometer threshold (`gpsConfirmed: false`, fresh `clientEventId` UUID v4).
   - Stage 2 checks GPS speed drop ~1.4 s later; if confirmed, it resends the **same `clientEventId`** with `gpsConfirmed: true` to escalate confidence (`0.50 → 0.75`).
   - Reporters receive `hazardAck` (`alerted`, optional `reason`: `none_behind` / `already_warned` / `delivery_failed`).
   - After an alert plays, the driver suppresses new brake `hazard` reports for `config.reactionWindowMs` (`8s`) and sends `{ type: "reaction", hazardId, cell }` instead — preventing cascade false alarms (`crash` is never suppressed or rate-limited).
4. **13 distance buckets, `clipUrl`, & stopping physics**:
   - `distanceBucket` covers 13 fine steps: `50, 100, 150, 200, 250, 300, 400, 500, 600, 700, 800, 900, 1000`.
   - Alerts carry resolved `clipUrl` (played directly with bundled fallback), `lang`, `marginRatio`, `timeToHazardS`, `advisedSpeedKmh`, `safeSpeedKmh`, `safeSpeedBasis`, `roadClass`, `onCurve`, and `cornerLimited` (always critical).
   - Urgency follows stopping physics for the receiver's `vehicleClass`, not raw distance alone.
5. **Anonymous live `traffic` feed (driver Road-Ahead map)**:
   - On every 2nd `ping`, the server pushes `{ type: "traffic", ts, vehicles }` (nearest-first, max 40, within `trafficRadiusM` = `900m`, moving only `> 5.5 m/s`, same heading, rounded to 4 dp / ~11m, `heading` quantized to `5°`, `ahead`, `cls`, zero IDs).
   - Honest privacy guarantee: *positions are rounded and carry no identity; stopped vehicles are never shown*.
6. **Seamless language switching & offline resilience**:
   - `setLang` updates voice language mid-drive without disconnecting (server replies `langChanged`).
   - Close `1000`: normal close (no retry); `4400`: protocol error (no retry); `4429`: rate-limited (30 s backoff); `1001`/`1006`: exponential backoff `1s → 15s` with 30% jitter reusing `sid` and resetting `seq = 0`.
   - While offline, **only `hazard` frames** are queued (cap 10); stale `ping` frames are dropped.

---

## Mobile App (`/mobile-app`, Expo SDK 58, `role=driver`)

The mobile app is **production-only** — zero simulation buttons, virtual speed controls, or demo triggers.

### Onboarding & Settings
- **2-step zero-scroll `OnboardingScreen`**: Step 1 (logo, headline, 3 feature highlights, `Next`) → Step 2 (independent **App Text** & **Voice Alerts** language pickers persisted in `AsyncStorage`, `Back`, `Get Started`).
- **Icon-only top bar** (`DriverHUD.tsx`): logo + connection dot on the left; Mute, Light/Dark theme toggle (Light default), and Settings gear icons on the right.
- **Slide-up `SettingsModal.tsx`**: Appearance, App Text Language, Voice Alert Language, **Vehicle Class** (`Car` / `Truck` / `Bus` / `Moto`), Alert Sound switch, Replay Welcome Guide, Background Service status, 4-bar GPS signal readout, and active WebSocket endpoint readout.

### Single-Screen Cockpit & Hybrid Road-Ahead Map
- **Zero-scroll layout**: header, status/fallback banner, speedometer, 2-column telemetry cards, 2×2 manual hazard tiles (`Accident`, `Stopped Vehicle`, `Road Object`, `Thick Fog`), and `Stop Driving` all fit on one phone screen.
- **Alert Banner**: displays `distanceM`, calm Hindi/English caption (all 13 buckets), and stopping-physics chips (`Ease to X km/h`, `Xs`, `Curve ahead` / `Curve · No Braking Reserve`).
- **Vehicles Ahead Card → Hybrid Map (`RoadAheadModal.tsx`)**: shows `Nearest vehicle Xm` (or nearest hazard / road clear). Tapping opens a real **MapLibre GL** map inside `react-native-webview`:
  - Distinct markers for **close moving vehicles (`≤ 300m`)** with class code & distance
  - Smooth **traffic density heatmap** for surrounding traffic (`300–900m`)
  - Pulsing pins for **active hazards**
  - Mandatory **`© OpenStreetMap contributors · Amazon Location Service`** attribution & v1.2 privacy note
- **Background services & telemetry fallback**: `expo-location` + `expo-task-manager`, sticky Android notification (`"Dhundh Kavach Active — Monitoring Road Ahead"` + `"Disconnect / Stop Driving"` action), `expo-sensors` accelerometer two-stage detection + `reaction` suppression, `expo-audio` playback (`clipUrl` with offline bundled fallback), cached numeric thresholds (`dk_last_config_v1`), stale/inaccurate GPS ping dropping, and 4-bar `SignalBars.tsx`.

---

## Web Dashboard (`/web-dashboard`)

Built with **Next.js App Router**, **Tailwind CSS v4**, **`lucide-react`**, and **MapLibre GL JS** (Light default + Dark toggle in `dk_web_theme`).

### Top Navigation Bar (`DashboardShell.tsx`)
- **Live Map / Simulator** 2-tab segmented control (`Live Map` default; `HighwaySimulator` stays mounted in the background so `Include Sim` streams live vehicles to the map with audio muted off-tab).
- **`Alert Phone`** button (`DemoPhoneAlertModal.tsx`) — sends an ephemeral Protocol v1.2 `role=driver` ahead-hazard alert.
- **Sound On / Muted**, **Light / Dark Theme**, and **4-bar `<SignalStrengthBars />`** link pill (`Live · control` / `Stale · control` / `Live · sim` / `Reconnecting` / `Error` / `Offline` + `Retry`).

### Tab 1: Full-Screen Live Map (`LiveMapView.tsx` — `role=control`)
- **Edge-to-Edge Proxied Map**: MapLibre GL JS loads `NEXT_PUBLIC_MAP_STYLE_URL` (proxied `/map/style`, **no API key and no Cognito**; falls back to Light/Dark vector corridor map). Always displays **`© OpenStreetMap contributors · Amazon Location Service`** attribution. Supports `ResizeObserver`, native **Fullscreen**, **Fog Overlay**, **Reset View**, and smart camera auto-focus on live deployed phones when `Include Sim` is off.
- **Floating Left Drawer (Corridor Feed)**: collapsible panel with **`Include Sim`** toggle (default `false`), Active Alerts & Hazards, and anonymous vehicles (`#1`, `#2`, km/h — zero `sid`s).
- **Floating Right Drawer (Activity Log)**: collapsible human-readable log + bottom-center inspectors + bottom-right **Telemetry Freshness & 4-Bar Signal Pill**.

### Tab 2: Highway Simulator (`HighwaySimulator.tsx` — `role=sim`)
- Camera-centered 5-car convoy (`c02` ahead, `c01` centered at `54%` with scrolling dashed road stripes, `c03`–`c05` behind) streaming 5 Hz `simTick` frames (`run_convoy_01`).
- **Directional V2V & Zero-Overlap Physics**: Leading vehicles ahead of `c01` (`c02`) never receive alerts and keep cruising (enforced in both `mock-ws-server.js` and simulator physics); trailing cars decelerate cleanly with `48m` same-lane gap and `36m` cross-lane stagger.
- **Interactive Edge Cases**: **Sudden Brake** (2-stage `gpsConfirmed: false` → 1.4 s `gpsConfirmed: true`), **Test Crash** (`42 m/s²`), **Stopped Vehicle**, **Manual Hazard**, **Pothole Reject** (`180ms < 400ms` duration guard), **Thick Fog (`25m`)**, and **Reset**. Plays `clipUrl` / `/voice/{clipKey}.mp3` and shows `advisedSpeedKmh`, `timeToHazardS`, and `Backend decision time` (`serverLatencyMs`).

---

## Running Locally

```bash
npm install
npm run mock-ws     # Terminal 1: local Protocol v1.2 mock server on ws://localhost:8080
npm run dev:web     # Terminal 2: Next.js dashboard (http://localhost:3000)
npm run dev:mobile  # Terminal 3: Expo SDK 58 dev server
```

Checks:

```bash
npm run typecheck                   # Type-checks shared, mobile-app, and web-dashboard
npm run build:web                   # Production Next.js build
node shared/test-two-phone-sim.js   # Two-phone + control room Protocol v1.2 E2E test (21 assertions)
```

> **Local physical phone note**: Phones on Wi-Fi cannot reach `localhost` — set `EXPO_PUBLIC_WSS_URL=ws://<your-laptop-LAN-IP>:8080` in `mobile-app/.env` (or rely on automatic LAN dev-host discovery in Expo dev builds). For locked-screen background GPS + persistent notification controls on Android, build a dev build/APK (`npx expo run:android` or EAS Build) instead of Expo Go.

---

## AWS Backend Configuration (`ap-southeast-2`)

Copy [.env.example](.env.example) and configure these gitignored environment files using the **base WebSocket URL only** (do not append query params — `buildWsUrl()` appends `sid`, `role`, `lang`, and `pv=1`):

**`web-dashboard/.env.local`**:
```env
NEXT_PUBLIC_WSS_URL=wss://{apiId}.execute-api.ap-southeast-2.amazonaws.com/v1
NEXT_PUBLIC_REST_BASE_URL=https://{apiId}.execute-api.ap-southeast-2.amazonaws.com/v1
NEXT_PUBLIC_MAP_STYLE_URL=https://{apiId}.execute-api.ap-southeast-2.amazonaws.com/v1/map/style
```

**`mobile-app/.env`**:
```env
EXPO_PUBLIC_WSS_URL=wss://{apiId}.execute-api.ap-southeast-2.amazonaws.com/v1
EXPO_PUBLIC_REST_BASE_URL=https://{apiId}.execute-api.ap-southeast-2.amazonaws.com/v1
EXPO_PUBLIC_MAP_STYLE_URL=https://{apiId}.execute-api.ap-southeast-2.amazonaws.com/v1/map/style
```

### Proxied Map & REST Endpoints (No API Key / No Cognito)
- `GET /map/style`, `GET /map/tiles/{z}/{x}/{y}`, `GET /map/sprites/{file}`, `GET /map/glyphs/{fontstack}/{range}.pbf` — Amazon Location Service (`dhundh-kavach-map`, Open Data / OSM vector style in `ap-southeast-2`).
- `GET /health`, `GET /config`, `GET /fog`, `GET /voice/manifest.json`.
