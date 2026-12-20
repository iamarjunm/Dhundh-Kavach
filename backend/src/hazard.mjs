// Hazard intake and alert fan-out. This is the critical path.
import { randomBytes } from 'node:crypto';
import { CONFIG } from './config.mjs';
import * as geo from './geo.mjs';
import * as store from './store.mjs';
import * as ddb from './ddb.mjs';
import { resolveLang, clipPath, textForKey, KEY_SET } from './i18n.mjs';
import * as stop from './stopping.mjs';
import * as veh from './vehicle.mjs';
import * as road from './road.mjs';

const id = p => p + randomBytes(8).toString('hex');

// A hazard can only get worse, never better. Ordered least to most severe.
const SEVERITY = { manual: 1, brake: 2, stopped: 3, crash: 4 };

/**
 * Decide whether a report should create or join a hazard, and who to warn.
 * Returns { suppressed, reason } or { hazard, recipients }.
 */
export async function intake(report, reporter) {
  const { kind, lat, lon } = report;
  // GPS confirmation means a measured speed drop backed up the accelerometer.
  // A manual report is a button press: there is nothing for GPS to confirm, so
  // the claim is ignored rather than earning a confidence bonus it has not
  // earned. Otherwise a single tap could clear the alert floor on its own.
  const gpsConfirmed = kind === 'manual' ? false : report.gpsConfirmed === true;
  const cell = geo.cellOf(lat, lon);

  // 1. The reporter must be near what it reports. A vehicle is a sensor, not a
  //    witness to things far away.
  if (reporter) {
    const d = geo.distanceM(reporter.lat, reporter.lon, lat, lon);
    if (d > CONFIG.reportMaxDistanceM) {
      return { suppressed: true, reason: 'reporter_too_far' };
    }
  }

  // 2. Baseline suppression: a hazard is an anomaly against local traffic, not
  //    an absolute threshold. Crashes bypass this - a crash in a jam is real.
  if (kind !== 'crash') {
    const baseline = await store.cellBaselineKmh(cell, report.heading);
    if (baseline != null) {
      if (baseline < CONFIG.baselineSlowKmh) {
        return { suppressed: true, reason: 'cell_baseline_slow' };
      }
      // The differential test applies to a vehicle that has STOPPED, where
      // standing still in moving traffic is the anomaly. It must not be applied
      // to a brake: a car reports at the START of braking, when its speed has
      // barely dropped, so testing the differential there would suppress
      // exactly the fast reporting this system depends on. For a brake, the
      // sustained deceleration IS the anomaly.
      const reporterKmh = (report.speed ?? 0) * 3.6;
      if (kind === 'stopped' && baseline - reporterKmh < CONFIG.baselineDifferentialKmh) {
        return { suppressed: true, reason: 'no_speed_differential' };
      }
    }
  }

  // 3. Merge into an existing hazard if one is close enough and pointing the
  //    same way. This anchors the hazard and stops it walking down the queue.
  const cells = geo.neighbourCells(lat, lon);
  // Read path is Redis. On a miss, fall back to DynamoDB: a cold container
  // must not silently create a duplicate hazard next to an existing one.
  const cached = await store.hazardsInCells(cells);
  const active = cached.hit ? cached.hazards : await ddb.activeHazardsInCells(cells);
  const heading = report.heading;
  const match = active.find(h =>
    geo.distanceM(h.lat, h.lon, lat, lon) <= CONFIG.hazardMergeRadiusM &&
    geo.sameDirection(h.heading, heading, CONFIG.headingToleranceDeg)
  );

  if (match) {
    // Two phones in one vehicle must not count as two reports.
    const sameVehicle = reporter && match.lastReporterSid &&
      geo.distanceM(match.lastReportLat ?? match.lat, match.lastReportLon ?? match.lon, lat, lon)
        <= CONFIG.sameVehicleRadiusM &&
      match.lastReporterSid !== reporter.sid &&
      (Date.now() - (match.lastReportAt ?? 0)) < CONFIG.duplicatePhoneWindowMs;

    const delta = sameVehicle ? 0
      : (gpsConfirmed ? CONFIG.confidenceOnMergeConfirmed : CONFIG.confidenceOnMergeUnconfirmed);
    const updated = await ddb.addReport(match.cell, match.hazardId, delta);
    let hazard = { ...match, ...(updated || {}), confidence: Math.min(1, (updated?.confidence ?? match.confidence) ) };

    // Severity only ever rises. A crash reported where someone had merely
    // braked is a crash: keeping the original kind would leave everyone behind
    // under-warned about a stopped obstacle.
    if (SEVERITY[kind] > SEVERITY[hazard.kind]) {
      hazard = {
        ...hazard,
        kind,
        manualKind: kind === 'manual' ? report.manualKind : undefined,
        confidence: Math.max(hazard.confidence, CONFIG.baseConfidence[kind] ?? hazard.confidence),
        escalatedFrom: match.kind
      };
      await ddb.putHazard(hazard);
    }

    // A second report from a DIFFERENT vehicle is the confirmation the design
    // asks for, so it clears the floor outright. Leaving it to accumulate meant
    // three separate drivers had to press the button before anyone was warned,
    // which is close to useless for a hazard only a human can see.
    // Two phones in one car cannot do this: sameVehicle covers that.
    if (!sameVehicle && (hazard.reports ?? 2) >= 2 && !hazard.confirmed) {
      hazard = {
        ...hazard,
        confirmed: true,
        confidence: Math.max(hazard.confidence, CONFIG.confidenceAlertFloor)
      };
      await ddb.putHazard(hazard);
    }

    // Anything that still has not been independently confirmed stays held.
    if (hazard.confidence < CONFIG.confidenceAlertFloor) {
      return { suppressed: true, reason: 'awaiting_confirmation', hazard, merged: true };
    }

    const recipients = await findRecipients(hazard, reporter);
    return { hazard, recipients, merged: true };
  }

  // 4. Cascade cap: do not let one event spawn a chain of new hazards.
  if (!(await store.newHazardAllowed(cell))) {
    return { suppressed: true, reason: 'cascade_cap' };
  }

  // 5. A lone manual report is recorded but warns nobody until confirmed.
  let confidence = CONFIG.baseConfidence[kind] ?? CONFIG.baseConfidence.manual;
  // A report from a position we have not refreshed recently is still worth
  // sending, but it is worth a little less.
  if (report.stale) confidence = Math.max(0.1, confidence - CONFIG.staleReportConfidencePenalty);
  const hazard = {
    hazardId: id('hz_'), cell, kind, lat, lon,
    heading: heading ?? null,
    manualKind: report.manualKind,
    confidence: gpsConfirmed ? Math.min(1, confidence + CONFIG.confidenceGpsBonus) : confidence,
    reports: 1,
    createdAt: Date.now(),
    lastReporterSid: reporter?.sid,
    lastReportLat: lat, lastReportLon: lon, lastReportAt: Date.now(),
    sim: !!report.sim
  };

  if (kind === 'manual' && hazard.confidence < CONFIG.confidenceAlertFloor) {
    // Persist so a second report can confirm it, but send nothing.
    await ddb.putHazard(hazard);
    return { suppressed: true, reason: 'manual_awaiting_confirmation', hazard };
  }

  const recipients = await findRecipients(hazard, reporter);
  return { hazard, recipients, merged: false };
}

/**
 * Who is behind this hazard, travelling toward it, and should be told?
 * Pure: takes a vehicle list, so the live path and the simulator share it.
 */
/**
 * A number the wire can carry, or null.
 * Infinity and NaN both serialise to null in JSON without saying so, which
 * leaves the client holding a null where its type promised a number.
 */
function finite(n, dp) {
  return Number.isFinite(n) ? Number(n.toFixed(dp)) : null;
}

export function recipientsFrom(vehicles, hazard, reporter, visibilityM = null) {
  // In fog the warning has to reach further: the driver cannot see what they
  // are about to need to stop for.
  const radius = stop.alertRadiusForVisibility(visibilityM, CONFIG.alertRadiusM);
  const out = [];

  for (const v of vehicles) {
    if (v.hasApp === false) continue; // simulator: traffic, not a user
    // Never alert the reporting vehicle, or anything close enough to be the
    // same vehicle (passenger's phone).
    if (reporter && v.connId === reporter.connId) continue;
    if (reporter && geo.distanceM(v.lat, v.lon, reporter.lat, reporter.lon) <= CONFIG.sameVehicleRadiusM) continue;
    if (geo.distanceM(v.lat, v.lon, hazard.lat, hazard.lon) <= CONFIG.sameVehicleRadiusM) continue;

    const chordM = geo.distanceM(v.lat, v.lon, hazard.lat, hazard.lon);
    const R = v.radiusM ?? Infinity;

    // Must be travelling the same way as the hazard. On a bend the two
    // headings legitimately differ, so the tolerance follows the curve.
    const dirTol = veh.aheadToleranceDeg(chordM, R, CONFIG.headingToleranceDeg, 90);
    if (!geo.sameDirection(v.heading, hazard.heading, dirTol)) continue;

    // ...and the hazard must be in front of them. A fixed cone loses hazards
    // round a bend, which is exactly where sight distance is worst.
    const aheadTol = veh.aheadToleranceDeg(chordM, R, CONFIG.aheadToleranceDeg);
    if (!geo.isAhead(v.lat, v.lon, v.heading, hazard.lat, hazard.lon, aheadTol)) continue;

    // Distance along the road, not across the bend: a chord understates how
    // far the vehicle actually has to travel.
    const distanceM = Math.round(veh.arcDistanceM(chordM, R));
    if (distanceM > radius) continue;

    // Urgency comes from whether this vehicle can actually stop in the room it
    // has, not from raw metres: a loaded truck at 90 needs three times the
    // distance of a car at 50.
    const cls = veh.classOf(v.vehicleClass);
    const safe = stop.safeSpeedDetail(visibilityM ?? Infinity, cls, 'fog', R);
    out.push({
      connId: v.connId,
      vid: v.vid,
      sid: v.sid,
      lang: v.lang,
      distanceM,
      bearingDeg: Number(geo.bearingDeg(v.lat, v.lon, hazard.lat, hazard.lon).toFixed(1)),
      bucket: geo.bucketFor(distanceM, CONFIG.distanceBuckets),
      urgency: stop.urgencyFor(distanceM, v.speed, cls, hazard.kind, hazard.confidence ?? 0.5, R),
      marginRatio: finite(stop.stoppingMargin(distanceM, v.speed, cls, R), 2),
      // Infinity when the vehicle is stopped, and JSON turns that into null
      // silently. Sent as a deliberate null instead, so a client reading it
      // sees a value that is genuinely absent rather than a number it can do
      // arithmetic on.
      timeToHazardS: finite(stop.timeToHazardS(distanceM, v.speed), 1),
      advisedSpeedKmh: finite(stop.advisedSpeedMs(distanceM, v.speed, cls, R) * 3.6, 0),
      onCurve: Number.isFinite(R) && R < CONFIG.curveRadiusM,
      roadClass: road.classify(R),
      cornerLimited: veh.cornerLimited(v.speed, R, cls, null),
      // The speed at which this vehicle could stop inside what its driver can
      // actually see, on this bend. Null when visibility is unknown.
      // With no visibility reading, fall back to what the bend and the road
      // allow. A driver should never be shown "unknown", and should be told
      // which of the three limits is actually binding.
      safeSpeedKmh: Math.round(safe.speedMs * 3.6),
      safeSpeedBasis: safe.basis
    });
  }
  return out;
}

// Live path: pull the nearby vehicles out of Redis, then apply the same rules.
export async function findRecipients(hazard, reporter) {
  const weather = await store.getCellFog(hazard.cell);
  const visibilityM = weather?.visibilityM ?? null;
  const radius = stop.alertRadiusForVisibility(visibilityM, CONFIG.alertRadiusM);
  const near = await store.vehiclesNear(hazard.lat, hazard.lon, radius);
  return recipientsFrom(near, hazard, reporter, visibilityM);
}

const FAMILY_OF = {
  crash: 'crash', stopped: 'stopped', brake: 'brake', manual: 'manual'
};
const MANUAL_FAMILY = {
  accident: 'crash', stopped: 'stopped', object: 'manual', fog: 'manual'
};

/**
 * Which clip to play. Every path ends at a key that exists, so the phone can
 * never be handed a filename with no file behind it. A hazard kind we have no
 * audio for falls back to the distance-free generic clip rather than silence.
 */
export function clipKeyFor(kind, manualKind, bucket) {
  const family = kind === 'manual'
    ? (MANUAL_FAMILY[manualKind] ?? 'manual')
    : FAMILY_OF[kind];

  if (!family) {
    // Unknown hazard kind: say something true and non-specific.
    return bucket != null && bucket <= 150 ? 'hz_generic_close' : 'hz_generic';
  }
  const key = `hz_${family}_${bucket}`;
  return KEY_SET.has(key) ? key : (bucket <= 150 ? 'hz_generic_close' : 'hz_generic');
}

export function alertFrame(hazard, r, lang) {
  const L = resolveLang(lang);
  // Resolved once: the clip, its url and the caption all key off this, so the
  // three cannot drift apart.
  const key = clipKeyFor(hazard.kind, hazard.manualKind, r.bucket);
  return {
    type: 'alert',
    alertId: id('al_'),
    hazardId: hazard.hazardId,
    kind: hazard.kind,
    manualKind: hazard.kind === 'manual' ? hazard.manualKind : undefined,
    urgency: r.urgency,
    distanceM: r.distanceM,
    distanceBucket: r.bucket,
    clipKey: key,
    // Resolved for this listener's language: the frontend plays clipUrl and
    // never has to work out which file to fetch.
    lang: L,
    clipUrl: clipPath(L, key),
    // The words the clip was built from. A client that renders its own caption
    // from a distance table drifts the moment the buckets change; this cannot.
    text: textForKey(L, key),
    bearingDeg: r.bearingDeg,
    // Per-vehicle physics, so the phone can say "ease to 60" rather than
    // telling every vehicle to slow by the same amount.
    marginRatio: r.marginRatio,
    timeToHazardS: r.timeToHazardS,
    advisedSpeedKmh: r.advisedSpeedKmh,
    // True when the bend alone is using all the grip this vehicle has: there
    // is no braking in reserve, whatever the distance says.
    onCurve: r.onCurve,
    roadClass: r.roadClass,
    cornerLimited: r.cornerLimited,
    safeSpeedKmh: r.safeSpeedKmh,
    safeSpeedBasis: r.safeSpeedBasis,
    confidence: Number((hazard.confidence ?? CONFIG.confidenceAlertFloor).toFixed(2)),
    reports: hazard.reports ?? 1,
    lat: hazard.lat, lon: hazard.lon,
    ts: Date.now()
  };
}
