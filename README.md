# Dhundh Kavach — Frontend Monorepo

Frontend-only npm workspaces monorepo for **Dhundh Kavach**, consisting of:

- `shared/` (`@dhundh-kavach/shared`): Strict TypeScript WebSocket contracts (`schemas.ts`), JSON Schema (`schemas.json`), local mock WebSocket server (`mock-ws-server.js`), and `assets/audio/` placeholder directory for Amazon Polly MP3 alerts.
- `mobile-app/` (`@dhundh-kavach/mobile-app`): Expo / React Native Driver HUD app.
- `web-dashboard/` (`@dhundh-kavach/web-dashboard`): Next.js App Router Fog Control Room dashboard.

## Setup

```bash
npm install
```

Copy `.env.example` to `.env` (or `.env.local` in `web-dashboard/`) and update `WSS_URL`, `AMAZON_LOCATION_MAP_NAME`, and `AMAZON_LOCATION_API_KEY` when plugging in live AWS endpoints.

## Running Locally

1. Start the local mock WebSocket server (default port `8080`, override with `MOCK_WS_PORT`):

   ```bash
   npm run mock-ws
   ```

2. Start the Next.js web dashboard:

   ```bash
   npm run dev:web
   ```

3. Start the React Native / Expo mobile app:

   ```bash
   npm run dev:mobile
   ```

4. Run TypeScript checks across all workspaces:

   ```bash
   npm run typecheck
   ```

## Audio Assets

Place Aayushi's Amazon Polly MP3 files inside `shared/assets/audio/`:

- `HARD_BRAKE_AHEAD.mp3`
- `FOG_PILEUP_RISK.mp3`
- `GENERIC_HAZARD.mp3`
# Dhundh-Kavach
