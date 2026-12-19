# Amazon Polly Voice Alert Audio Assets

Place pre-generated Amazon Polly MP3 voice clips in this directory matching the Protocol v1.1 `clipKey` naming convention:

- `hz_{brake|crash|stopped|manual}_{1000|700|500|300|150}.mp3` (40 calm Hindi/English clips, served by the web dashboard at `/voice/{clipKey}.mp3`)

Placeholder fallback tracks currently included for local development:

- `HARD_BRAKE_AHEAD.mp3`
- `FOG_PILEUP_RISK.mp3`
- `GENERIC_HAZARD.mp3`
