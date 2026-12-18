// Tunable runtime config. Pushed to clients in `connected` and `config` frames so
// thresholds can be changed without a frontend deploy.
export const CONFIG = {
  // Ping cadence
  pingIntervalMs: 3000,
  pingDistanceM: 50,
  maxAccuracyM: 50,

  // On-phone detection
  brakeThresholdMs2: 5.5,
  brakeMinDurationMs: 400,
  crashThresholdMs2: 39.0,
  stoppedSeconds: 20,

  // Alerting
  alertRadiusM: 1000,
  headingToleranceDeg: 35,
  distanceBuckets: [1000, 700, 500, 300, 150],

  // Fog
  fogMode: false,
  visibilityM: null,
  voiceSet: 'hi-v1',

  // Cascade suppression (edge case register, section 1)
  reactionWindowMs: 8000,

  // Server-side guards
  sameVehicleRadiusM: 25,     // self-alert + two-phones-in-one-car + prank confirmation
  hazardMergeRadiusM: 200,    // anchors a hazard to its original location
  maxNewHazardsPerCell: 3,    // per cascadeWindowMs
  cascadeWindowMs: 30000,
  maxJumpMs: 60,              // m/s; faster than this between fixes = implausible
  reportMaxDistanceM: 100,    // reporter must be near the hazard it reports
  positionTtlSec: 60,
  hazardTtlSec: 600,
  connectionTtlSec: 7800,

  // Baseline suppression (edge case register, section 2)
  baselineWindowSec: 900,
  baselineSlowKmh: 25,        // cell baseline below this = plaza/congestion, suppress
  baselineDifferentialKmh: 25 // reporter must be this far below the cell median
};

export const FOG_OVERRIDES = {
  brakeThresholdMs2: 4.2,
  alertRadiusM: 1500,
  pingIntervalMs: 2000
};

export function clientConfig(fog) {
  const c = { ...CONFIG };
  if (fog) Object.assign(c, FOG_OVERRIDES, { fogMode: true });
  // Internal-only keys are not sent to clients.
  const { sameVehicleRadiusM, hazardMergeRadiusM, maxNewHazardsPerCell, cascadeWindowMs,
          maxJumpMs, reportMaxDistanceM, positionTtlSec, hazardTtlSec, connectionTtlSec,
          baselineWindowSec, baselineSlowKmh, baselineDifferentialKmh, distanceBuckets, ...pub } = c;
  return pub;
}
