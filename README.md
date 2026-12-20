# Dhundh Kavach

A fog pile-up early warning system for Indian expressways. A phone detects a
hard brake or a crash, the backend works out who is close enough behind to be
in danger, and those drivers hear a spoken warning before they can see what
they are about to hit.

One repository: the AWS backend, the driver app, and the control room.

---


<!-- To make this play inline instead of downloading: drag docs/media/demo.mp4
     into any GitHub issue comment box, copy the github.com/user-attachments
     URL it returns, and put that URL on a line of its own here. Only GitHub's
     own upload service gets a player; a repo file renders as a link and a
     <video> tag is stripped by the sanitiser. -->

<p align="center">
  <a href="docs/media/demo.mp4"><img src="docs/media/simulator.jpg" width="820" alt="Dhundh Kavach — 60-second demo"></a>
</p>
<p align="center"><strong><a href="docs/media/demo.mp4">▶ Watch the 60-second demo</a></strong> &nbsp;·&nbsp; <a href="https://dhundh-kavach.vercel.app">Live control room</a></p>

## Repository layout

```text
dhundh-kavach/
├── backend/                    # WebSocket + REST handlers, deployed to Lambda
│   ├── src/                    # handler, hazard logic, stopping physics, i18n
│   └── scripts/                # voice clip generation, caption table emitter
├── infra/                      # CloudFormation: API Gateway, Lambda, Redis, DynamoDB
├── tools/                      # live test suites and scenario runners
├── voice/                      # pre-generated Amazon Polly clips (committed)
├── web/                        # standalone backend demo page
├── shared/                     # @dhundh-kavach/shared — protocol types and guards
├── mobile-app/                 # @dhundh-kavach/mobile-app — Expo SDK 58, role=driver
└── web-dashboard/              # @dhundh-kavach/web-dashboard — Next.js control room
```

---

## Architecture

![AWS architecture](docs/media/architecture.png)

```
phone  --wss-->  API Gateway (WebSocket)  -->  Lambda  -->  Redis   (positions, geo search)
                                                        \-> DynamoDB (hazards, connections)
       <--wss--  push to vehicles behind  <--------------/
```

Two stores, each doing what it is good at:

- **Redis** holds vehicle positions. They are ephemeral, high-write and need radius
  queries. `GEOSEARCH BYRADIUS` answers "who is within 1 km" directly, with no cell
  partitioning and therefore no cell-boundary bugs.
- **DynamoDB** holds hazards and connections, which must survive and expire by TTL.

Cells of about 1.1 km are still used, but only for hazard storage, per-cell speed
baselines and the cascade cap.

### Critical path

Alert first, persist after. The recipient list does not depend on the database
write, so the warning goes out while the write is still in flight.

A cold Lambda costs 300-800 ms, far more than any network tuning wins back, so a
scheduled ping keeps the container warm.

### Seen end to end

Five cars on the Yamuna Expressway. `c01` crashes; `c03`, `c04` and `c05` are
warned and `c02`, ahead of it, is deliberately left alone. Backend decision
time is on screen — single-digit milliseconds — and the spoken line is the one
the clip was synthesised from.

## Safety rules in the code

These are the ones that stop the system causing the harm it exists to prevent.

| Rule | Why |
| --- | --- |
| Reaction suppression | A car braking *because* it was warned must not be reported as a new hazard, or the system manufactures a cascade |
| Cascade cap | At most 3 new hazards per cell per 30 s |
| Directional speed baseline | A hazard is an anomaly against that cell's own median speed, per heading quadrant. Toll plazas and congestion stay silent |
| 25 m same-vehicle rule | Covers self-alerting, the passenger's second phone, and the two-phones-in-one-car confirmation hole |
| Stable heading | Median over recent fixes, so one bad GPS sample cannot flip which carriageway we think a vehicle is on |
| Already-passed suppression | Once a hazard is behind you, you stop being warned about it |
| Calm wording | Every clip asks for gradual slowing and never says "brake". A panic stop in fog is itself a pile-up risk |

---

## Deploying

```sh
aws login --profile dhundh

cd backend && npm install
rm -rf build && mkdir build && cp src/*.mjs build/ && cp package.json build/
cd build && npm install --omit=dev

cd ../../infra
aws cloudformation package --template-file template.yaml \
  --s3-bucket <deploy-bucket> --output-template-file packaged.yaml
aws cloudformation deploy --template-file packaged.yaml \
  --stack-name dhundh-kavach --capabilities CAPABILITY_IAM CAPABILITY_AUTO_EXPAND
```

Removing everything afterwards:

```sh
aws cloudformation delete-stack --stack-name dhundh-kavach
```

## Voice clips

Generated once, committed, precached by the service worker. Polly is never called
on the warning path.

```sh
node backend/scripts/generate-voice.mjs --out voice
```

40 clips: 4 hazard families x 5 distance buckets x 2 languages, 748 KB total.

## Region

Deployed to `ap-southeast-2`. The account is restricted to that region by an
organisation policy, so Mumbai is not available. This adds roughly 160 ms to the
round trip from India. In production this runs in `ap-south-1`.

## Honest limits

- Helps only vehicles running the app. It adds to careful driving; it does not
  replace it.
- A web app needs the screen on. Background operation needs a native wrapper.
- Detection thresholds are tuned on a handful of phones and need real road testing.
- Session ids persist per device, so traffic is pseudonymous rather than anonymous.

---

# Frontend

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

<p align="center">
  <img src="docs/media/app-onboarding.jpeg" width="240" alt="Onboarding">
  <img src="docs/media/app-languages.jpeg" width="240" alt="Language selection">
  <img src="docs/media/app-ready.jpeg" width="240" alt="Fog Shield ready">
</p>
<p align="center"><em>Anonymous by design — no account. App text and spoken alerts are chosen separately, because the driver reading the screen and the driver hearing the warning are not always the same person.</em></p>

### Onboarding & Settings
- **2-step zero-scroll `OnboardingScreen`**: Step 1 (logo, headline, 3 feature highlights, `Next`) → Step 2 (independent **App Text** & **Voice Alerts** language pickers persisted in `AsyncStorage`, `Back`, `Get Started`).
- **Icon-only top bar** (`DriverHUD.tsx`): logo + connection dot on the left; Mute, Light/Dark theme toggle (Light default), and Settings gear icons on the right.
- **Slide-up `SettingsModal.tsx`**: Appearance, App Text Language, Voice Alert Language, **Vehicle Class** (`Car` / `Truck` / `Bus` / `Moto`), Alert Sound switch, Replay Welcome Guide, Background Service status, 4-bar GPS signal readout, and active WebSocket endpoint readout.

### Single-Screen Cockpit & Hybrid Road-Ahead Map

<p align="center">
  <img src="docs/media/app-driving.jpeg" width="240" alt="Driver HUD">
  <img src="docs/media/app-road-ahead-corridor.jpeg" width="240" alt="Road Ahead on the corridor">
  <img src="docs/media/app-road-ahead-rings.jpeg" width="240" alt="Road Ahead range rings">
</p>
<p align="center"><em>Live speed, heading and GPS accuracy while driving. Road Ahead draws Amazon Location tiles with hazards and range bands — positions are rounded and carry no identity, and another vehicle's coordinates never reach a phone.</em></p>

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

![Live control room](docs/media/control-room.jpg)

*The corridor on Amazon Location vector tiles, served through our own proxy so
no map API key ships in the client. Vehicles are anonymous; fog shading comes
from observed visibility, not a static table.*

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
