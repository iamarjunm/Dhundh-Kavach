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
  // A vehicle that has not been moving cannot brake hard or crash, whatever
  // the accelerometer says. Gating on current speed would be wrong — a real
  // crash stops you, so speed reads zero at the moment it matters — so the
  // gate is the fastest the phone has gone recently. A handled phone on a
  // table never passes it; a car that was doing eighty two seconds ago does.
  hazardMinRecentSpeedMs: 5.5,      // 20 km/h
  hazardRecentSpeedWindowMs: 20000, // how far back "recently" reaches

  // Alerting
  alertRadiusM: 1000,
  headingToleranceDeg: 35,
  distanceBuckets: [50, 100, 150, 200, 250, 300, 400, 500, 600, 700, 800, 900, 1000],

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
  lastPositionTtlSec: 900,    // a vehicle may still report after a signal gap
  staleReportMaxAgeMs: 120000, // but not from a position this old
  staleReportConfidencePenalty: 0.2,
  hazardTtlSec: 600,
  connectionTtlSec: 7800,

  // Baseline suppression (edge case register, section 2)
  baselineWindowSec: 900,
  baselineSlowKmh: 25,        // cell baseline below this = plaza/congestion, suppress
  baselineDifferentialKmh: 25, // reporter must be this far below the cell median

  // Stopping physics. Urgency follows the margin between the room a vehicle
  // needs and the room it has, not raw metres.
  // This is a warning system, not an automatic brake. It should fire while the
  // driver still has tens of seconds, so time-to-hazard leads and the stopping
  // margin acts as the floor for heavy or fast vehicles.
  assumedReactionS: 1.5,
  marginCritical: 1.5,        // this little room is an emergency
  marginWarning: 3.0,
  targetMargin: 3.0,
  timeToHazardCriticalS: 10,
  timeToHazardWarningS: 20,
  visibilityMargin: 1.6,      // stop within sight distance, with room to spare
  defaultRoadLimitKmh: 100,   // IRC ruling design speed, plain-terrain NH/SH

  // Geometry
  curveRadiusM: 600,          // below this the road counts as curved
  aheadToleranceDeg: 50,      // wider than headingTolerance: allows for curves
  headingHistory: 5,          // fixes averaged for a stable heading
  headingHistoryTtlSec: 300,

  // Confidence
  baseConfidence: { brake: 0.50, crash: 0.90, stopped: 0.80, manual: 0.30 },
  confidenceGpsBonus: 0.25,
  confidenceOnMergeConfirmed: 0.25,
  confidenceOnMergeUnconfirmed: 0.15,
  confidenceOnReaction: 0.05,
  confidenceAlertFloor: 0.50, // below this a hazard is held, not broadcast
  duplicatePhoneWindowMs: 1500,

  // Hazard clearing
  passSamples: 5,             // vehicles through the point before we judge
  passResumedKmh: 55,         // median speed through it that means 'clear'

  // U-turn and roundabout suppression
  uTurnDeltaDeg: 120,         // heading swing that means the vehicle turned round
  turnVarianceDeg: 45,        // heading spread that means a curve or roundabout

  // Rate limits: [limit, windowMs]
  rateLimits: {
    ping:   [2,  1000],
    hazard: [6,  60000],
    // Crashes get their own, far looser budget: enough to stop a wedged
    // sensor flooding us, nowhere near tight enough to drop a real one.
    crash:  [20, 60000],
    manual: [1,  30000],
    ack:    [10, 60000],
    subscribe: [8, 1000],
    any:    [100, 10000]
  },

  // Weather
  activeCellTtlSec: 1800,     // a cell counts as live for this long after traffic
  fogTtlSec: 2700,            // a reading is usable for this long
  fogPollCells: 60,           // most cells polled per run; Open-Meteo batches them
  fogRiskWarnAt: 0.6,         // risk above this is worth telling drivers about

  // Synthetic vision: nearby traffic drawn for the driver when fog hides it.
  // Deliberately coarse. This is traffic information, not a people finder.
  trafficEnabled: true,
  trafficRadiusM: 900,
  trafficMinSpeedMs: 5.5,     // a stopped vehicle is someone's home or a halt
  trafficPrecision: 4,        // about 11 m
  trafficMaxVehicles: 40,
  trafficEveryPings: 2,
  simMirrorTtlSec: 20,        // simulated fleet is visible to the control room this long
  simFogCellsPerTick: 12,     // cells one sim tick may queue for a real weather lookup

  // Control room
  controlIntervalMsMin: 1000,
  controlIntervalMsMax: 10000,
  controlBboxMaxDeg: 1.0,
  fleetPositionPrecision: 4,  // ~11 m, so the control room cannot track a vehicle

  warmHoldMs: 250,            // long enough that sibling warm calls get their own container
  connCacheMs: 20000,         // container-local connection metadata

  // Delivery
  fanoutChunk: 100,
  retryAfterThrottleMs: 50,
  eventDedupTtlSec: 900,

  // Redis client
  redisConnectTimeoutMs: 1500,
  redisKeepAliveMs: 30000,
  redisMaxRetriesPerRequest: 2
};

// Any numeric key can be overridden at deploy time with DK_<KEY>, so thresholds
// can be retuned without a code change.
for (const k of Object.keys(CONFIG)) {
  const v = process.env[`DK_${k.replace(/([A-Z])/g, '_$1').toUpperCase()}`];
  if (v === undefined) continue;
  if (typeof CONFIG[k] === 'number' && Number.isFinite(Number(v))) CONFIG[k] = Number(v);
  else if (typeof CONFIG[k] === 'boolean') CONFIG[k] = v === 'true';
}

// Graduated response. IMD categories, from its definition of fog as visibility
// under 1000 m. A binary switch would treat 900 m like 40 m, and they are
// completely different drives.
export const FOG_RESPONSE = [
  { max: 50,       category: 'very_dense', brakeThresholdMs2: 3.4, alertRadiusM: 2200, pingIntervalMs: 1000 },
  { max: 200,      category: 'dense',      brakeThresholdMs2: 3.8, alertRadiusM: 1900, pingIntervalMs: 1500 },
  { max: 500,      category: 'moderate',   brakeThresholdMs2: 4.2, alertRadiusM: 1600, pingIntervalMs: 2000 },
  { max: 1000,     category: 'shallow',    brakeThresholdMs2: 4.6, alertRadiusM: 1300, pingIntervalMs: 2500 },
  { max: 2000,     category: 'mist',       brakeThresholdMs2: 5.0, alertRadiusM: 1100, pingIntervalMs: 3000 },
  { max: Infinity, category: 'clear',      brakeThresholdMs2: 5.5, alertRadiusM: 1000, pingIntervalMs: 3000 }
];

export function fogResponseFor(visibilityM) {
  if (!Number.isFinite(visibilityM)) return FOG_RESPONSE.at(-1);
  return FOG_RESPONSE.find(r => visibilityM < r.max) ?? FOG_RESPONSE.at(-1);
}

// Kept for callers that only know fog on or off.
export const FOG_OVERRIDES = {
  brakeThresholdMs2: 4.2,
  alertRadiusM: 1500,
  pingIntervalMs: 2000
};

export function clientConfig(fog, visibilityM = null) {
  const c = { ...CONFIG };
  if (Number.isFinite(visibilityM)) {
    const r = fogResponseFor(visibilityM);
    const { max, category, ...vals } = r;
    Object.assign(c, vals, { fogMode: r.category !== 'clear' && r.category !== 'mist', visibilityM });
  } else if (fog) {
    Object.assign(c, FOG_OVERRIDES, { fogMode: true });
  }
  // Internal-only keys are not sent to clients.
  const { sameVehicleRadiusM, hazardMergeRadiusM, maxNewHazardsPerCell, cascadeWindowMs,
          maxJumpMs, reportMaxDistanceM, positionTtlSec, lastPositionTtlSec,
          staleReportMaxAgeMs, staleReportConfidencePenalty, hazardTtlSec, connectionTtlSec,
          baselineWindowSec, baselineSlowKmh, baselineDifferentialKmh, distanceBuckets,
          assumedReactionS, marginCritical, marginWarning, targetMargin,
          timeToHazardCriticalS, timeToHazardWarningS, visibilityMargin, defaultRoadLimitKmh,
          curveRadiusM, aheadToleranceDeg, headingHistory, headingHistoryTtlSec, baseConfidence,
          confidenceGpsBonus, confidenceOnMergeConfirmed, confidenceOnMergeUnconfirmed,
          confidenceOnReaction, confidenceAlertFloor, duplicatePhoneWindowMs,
          warmHoldMs, connCacheMs, fanoutChunk, retryAfterThrottleMs, eventDedupTtlSec,
          passSamples, passResumedKmh, uTurnDeltaDeg, turnVarianceDeg, rateLimits,
          trafficEnabled, trafficRadiusM, trafficMinSpeedMs, trafficPrecision,
          trafficMaxVehicles, trafficEveryPings, simMirrorTtlSec, simFogCellsPerTick,
          activeCellTtlSec, fogTtlSec, fogPollCells, fogRiskWarnAt,
          controlIntervalMsMin, controlIntervalMsMax, controlBboxMaxDeg,
          fleetPositionPrecision,
          redisConnectTimeoutMs, redisKeepAliveMs, redisMaxRetriesPerRequest, ...pub } = c;
  return pub;
}
