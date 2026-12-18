# Dhundh Kavach — Backend Handoff Guide (for Aayushi)

This is the exact handoff for connecting **Aayushi's AWS WebSocket backend** to **Arjun's finished Protocol v1.1 frontend monorepo**.

- **Protocol contract:** v1.1 ([shared/schemas.ts](../shared/schemas.ts), [shared/schemas.json](../shared/schemas.json))
- **Endpoint shape:** `wss://{apiId}.execute-api.ap-south-1.amazonaws.com/v1?sid={uuid}&role={role}&lang={hi|en}&pv=1` (`lang` is included for `role=driver`)

---

## 1. Already Complete on Arjun's Frontend

All three Protocol v1.1 roles are implemented, typed against `@dhundh-kavach/shared`, and verified against `shared/mock-ws-server.js`:

| Surface | Role | Status |
| :--- | :--- | :--- |
| **Mobile App** (`mobile-app/`, Expo SDK 58 — **100% production-only**) | `role=driver` | Complete — zero simulation buttons. First-launch `OnboardingScreen` with live independent App Text (`English` \| `हिन्दी`, `dk_ui_lang_v1`) and Voice Alert (`हिन्दी` \| `English`, `dk_voice_lang_v1`) pickers, persisted Light-default theme (`dk_theme_mode_v1`), automotive icon-only header + slide-up `SettingsModal`, persisted anonymous UUID v4 `sid` (`dk_driver_sid_v1`), background GPS + `expo-task-manager` + sticky Android notification (`"Dhundh Kavach Active — Monitoring Road Ahead"` with `"Disconnect / Stop Driving"` action), two-stage `expo-sensors` accelerometer brake/crash detection, offline hazard queue (cap 10, flushed after reconnect + initial `ping`), 2×2 manual hazard cards (`Accident`, `Stopped Vehicle`, `Road Object`, `Thick Fog`), `seenAlertIds` dedup, urgency-styled Alert Banner & `expo-audio` playback (`advisory` / `warning` / repeating 4 s `critical`), and `clear` handling. |
| **Web Live Map + `Alert Phone`** (`web-dashboard/`) | `role=control` (+ ephemeral `role=driver`) | Complete — Next.js + Tailwind CSS v4 + `lucide-react` + MapLibre GL JS (Light default with Dark Mode toggle `dk_web_theme` switching both Tailwind `dark:*` and MapLibre GL Light/Dark cartography), Amazon Location Service support, clamped `subscribe` bbox (`<= 0.95° × 0.95°`), `hb` every `240 s`, anonymous counters & markers (never displays `sid`), `Include Sim` toggle (defaults `false`), and **`Alert Phone` (`DemoPhoneAlertModal`)** for live stage demos. |
| **Web Comparison & Simulator** (`web-dashboard/`) | `role=sim` | Complete — synchronized 5-car Comparison demo (`run_no_app_01` vs. `run_with_app_01`) and 5-car Yamuna Expressway Convoy Simulator (`run_convoy_01`), 5 Hz `simTick` in `m/s`, `serverLatencyMs` readout, `/voice/{clipKey}.mp3` playback. |

**Units & reconnect handling already enforced client-side:**
- `speed` is always `m/s` on the wire (`× 3.6` only for display); `heading` is `0–359.9°` or `null`.
- Close `1000` (no retry), `4400` (hard error, no retry), `4429` (wait ≥ 30 s), `1001`/`1006` (exponential backoff `1s → 2s → 4s → 8s → 15s` cap + up to 30% jitter, reusing persisted `sid`, resetting `seq = 0`).

---

## 2. Zero Backend Changes Needed (Production Mobile App & Web `"Alert Phone"`)

> **Zero new endpoints, zero new frame types, zero extra payload fields, and zero protocol changes are required** for either the shipped production mobile app **or** the web dashboard's **`Alert Phone`** demo modal.

### Production Mobile App (`role=driver`)
- The mobile app is **100% production-only** (all simulation UI was removed).
- UI preferences (`dk_onboarding_done_v1`, `dk_ui_lang_v1`, `dk_voice_lang_v1`, `dk_theme_mode_v1`) and the anonymous driver UUID v4 `sid` (`dk_driver_sid_v1`) live entirely on-device in `AsyncStorage`.
- Changing **App Text Language** affects local UI strings only; changing **Voice Alert Language** uses the existing `lang={hi|en}` query parameter on `role=driver`.
- Manual 2×2 hazard cards send standard `hazard` frames with `kind: "manual"` and `manualKind: "accident" | "stopped" | "object" | "fog"`.
- Automatic brake/crash detection uses the standard two-stage `hazard` flow (`gpsConfirmed: false`, then the same `clientEventId` with `gpsConfirmed: true` ~1.4 s later if GPS confirms the speed drop).

### Web Dashboard `"Alert Phone"` Modal (`DemoPhoneAlertModal.tsx`)
- Replaces in-app mobile simulation controls so operators can trigger a real voice alert on a connected phone from the browser — **working directly against your real production backend with `SIM_VISIBLE=false`**.
- When the operator clicks **`Send Voice Alert to Phone`**, the browser opens an **ephemeral standard `role=driver` WebSocket** (fresh UUID v4 `sid`, `role=driver`, `lang=hi`, `pv=1`):
  1. Waits for `{ type: "connected", ... }`.
  2. Sends one standard `ping` positioned `150m`–`1000m` ahead of the first detected live phone on the corridor (or the Yamuna Expressway default coordinate if no phone is online).
  3. Sends one standard `hazard` frame:
     - `Hard Brake` → `kind: "brake"`, `gpsConfirmed: true`, `peak: 7.4`, `durationMs: 650`
     - `Accident` → `kind: "manual"`, `manualKind: "accident"`, `gpsConfirmed: false`
     - `Stopped Vehicle` → `kind: "manual"`, `manualKind: "stopped"`, `gpsConfirmed: false`
     - `Object on Road` → `kind: "manual"`, `manualKind: "object"`, `gpsConfirmed: false`
  4. Closes the ephemeral socket cleanly with code `1000`.

From your backend's perspective, `"Alert Phone"` is indistinguishable from a normal anonymous `role=driver` car stopped/reporting ahead on the highway — no special flags, admin routes, or sim overrides are needed.

---

## 3. Remaining Backend Checklist

1. **Deploy API Gateway WebSocket `/v1` with query validation**
   - Enforce `sid` (UUID), `role` (`driver` | `control` | `sim`), `lang` (`hi` | `en` for `role=driver`), and `pv=1`.
   - Reject missing, malformed, or unsupported query params with close code **`4400`** (clients treat `4400` as a hard protocol error and stop retrying).
   - Keep `control` strictly read-only and anonymous (never leak `sid`).

2. **Send `connected` frame first with authoritative `config`**
   - Clients wait for `connected` before sending any `ping` or `hazard`.
   - Include all 12 required `ServerConfig` fields (example defaults shown from `DEFAULT_SERVER_CONFIG`):

   ```json
   {
     "type": "connected",
     "sid": "<uuid>",
     "serverTime": 1766087492000,
     "config": {
       "pingIntervalMs": 3000,
       "pingDistanceM": 50,
       "maxAccuracyM": 50,
       "brakeThresholdMs2": 5.5,
       "brakeMinDurationMs": 400,
       "crashThresholdMs2": 39.0,
       "stoppedSeconds": 20,
       "alertRadiusM": 1000,
       "headingToleranceDeg": 35,
       "fogMode": false,
       "visibilityM": null,
       "voiceSet": "hi-v1"
     }
   }
   ```

3. **Wire the weather API server-side to `fogMode` and `visibilityM`**
   - Update `fogMode` (`boolean`) and `visibilityM` (`number`, or **`null`** when weather visibility is unavailable — do not fabricate a placeholder number).
   - Broadcast a partial `{ "type": "config", "config": { "fogMode": true, "visibilityM": 40 } }` update to connected drivers whenever fog status flips (including when crowd `manualKind: "fog"` signals cross your threshold).

4. **Generate and deliver the 40 calm Hindi & English Amazon Polly MP3 clips**
   - Matrix: **2 languages** (`hi`, `en`) × **4 kinds** (`brake`, `crash`, `stopped`, `manual`) × **5 distance buckets** (`1000`, `700`, `500`, `300`, `150`) = **40 MP3 files**.
   - Exact clip key pattern:
     ```text
     hz_{brake|crash|stopped|manual}_{1000|700|500|300|150}.mp3
     ```
   - **Calm tone rule:** never instruct drivers to **"brake"** or **"stop"** (use calm wording like *"slow down"*, *"reduce speed"*, *"stay alert"*, *"धीरे करें"*, *"गति धीमी करें"* — see `getClipCaption()` in [shared/schemas.ts](../shared/schemas.ts) for the exact wording table).
   - **Where Arjun drops them:**
     - Web dashboard serves `/voice/{clipKey}.mp3` directly from `shared/assets/audio/`.
     - Mobile bundles clips via static `require(...)` entries in [mobile-app/src/services/audioAlertService.ts](../mobile-app/src/services/audioAlertService.ts) (currently wired to 3 silent placeholder MP3s: `HARD_BRAKE_AHEAD.mp3`, `FOG_PILEUP_RISK.mp3`, `GENERIC_HAZARD.mp3`).
   - Deliver Hindi and English sets clearly separated (e.g., `hi/hz_*.mp3` and `en/hz_*.mp3`) so both languages can be swapped in cleanly.

5. **Keep `SIM_VISIBLE=false` for real-phone stage demos**
   - Default **`SIM_VISIBLE=false`**: browser `role=sim` traffic (Comparison & 5-Car Convoy) stays isolated from real `role=driver` phones so simulator runs never trigger false alerts on stage devices.
   - The web **`Alert Phone`** modal uses a standard `role=driver` socket, so it works out of the box even while `SIM_VISIBLE=false`.
   - Flip `SIM_VISIBLE=true` only during deliberate tests where you want web-simulator hazards (`role=sim`) to alert a real phone (`role=driver`) or appear on `control` with `includeSim: true`.

6. **Optional: expose REST `GET /health`**
   - Lightweight warm-up endpoint so Arjun can wake Lambda / verify reachability before going on stage (no auth required).

---

## 4. Env Vars to Share Once Deployed

Once API Gateway is live, send Arjun the base URL (no query params — `buildWsUrl()` appends `?sid=&role=&lang=&pv=1` automatically) plus the Amazon Location map values so he can paste them into the two gitignored env files:

**`web-dashboard/.env.local`**
```env
NEXT_PUBLIC_WSS_URL=wss://{apiId}.execute-api.ap-south-1.amazonaws.com/v1
NEXT_PUBLIC_AMAZON_LOCATION_MAP_NAME=<map-name>
NEXT_PUBLIC_AMAZON_LOCATION_API_KEY=<api-key>
NEXT_PUBLIC_AMAZON_LOCATION_REGION=ap-south-1
```

**`mobile-app/.env`**
```env
EXPO_PUBLIC_WSS_URL=wss://{apiId}.execute-api.ap-south-1.amazonaws.com/v1
```

---

## 5. Rehearsal Check: Catch Silent Audio via `ack.played === false`

Every time a driver phone handles an `alert` frame, it sends back an `ack` frame:

```json
{
  "type": "ack",
  "alertId": "<id>",
  "hazardId": "<id>",
  "playedAt": 1766087495123,
  "played": true
}
```

- `played: true` means audio playback actually started.
- **`played: false`** means the alert was received visually, but **no sound played** (app muted, audio focus/OS playback blocked, asset missing, or preload failed).

During stage rehearsal, log incoming `ack` frames and query CloudWatch Logs for `ack.played === false` (or `played = false`) right after triggering a test hazard via **`Alert Phone`** or a second phone. Any hit immediately flags a silent-audio phone before the demo starts.
