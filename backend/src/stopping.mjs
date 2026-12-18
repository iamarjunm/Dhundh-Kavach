// Whether a vehicle can actually stop in the distance it has left.
//
// Raw distance is a poor measure of danger: a loaded truck at 90 km/h needs
// three times the room of a car at 50 km/h. Urgency should follow the margin
// between the room needed and the room available, not the metres on their own.

import { CONFIG } from './config.mjs';
import * as veh from './vehicle.mjs';
import * as road from './road.mjs';

/**
 * Metres needed to stop, including the driver's reaction. On a bend the grip
 * spent cornering is unavailable for braking, so the same speed needs more
 * room - which is exactly where sight distance is worst.
 */
export function stoppingDistanceM(speedMs, vehicleClass = 'car', reactionS = null, radiusM = Infinity, surface = 'fog') {
  const a = veh.brakingOnCurve(speedMs, radiusM, vehicleClass, surface);
  const t = reactionS ?? CONFIG.assumedReactionS;
  if (a <= 0.01) return Infinity;
  return speedMs * t + (speedMs * speedMs) / (2 * a);
}

/**
 * How much room the vehicle has, relative to what it needs.
 *   < 1   cannot stop in the distance available
 *   1-1.5 can stop, but with little to spare
 *   > 2.5 comfortable
 */
export function stoppingMargin(distanceM, speedMs, vehicleClass = 'car', radiusM = Infinity) {
  const need = stoppingDistanceM(speedMs, vehicleClass, null, radiusM);
  if (need <= 0) return Infinity;
  return distanceM / need;
}

/** Seconds until impact at the current closing speed. */
export function timeToHazardS(distanceM, speedMs) {
  return speedMs > 0.5 ? distanceM / speedMs : Infinity;
}

/**
 * Urgency from physics rather than from a fixed distance.
 * A crash is always critical: there is a stopped obstacle, not a slowing one.
 */
export function urgencyFor(distanceM, speedMs, vehicleClass, kind, confidence, radiusM = Infinity) {
  if (kind === 'crash') return 'critical';

  // Already at the limit just holding the bend: there is no braking in reserve,
  // so this is critical whatever the distance says.
  if (veh.cornerLimited(speedMs, radiusM, vehicleClass)) return 'critical';

  const margin = stoppingMargin(distanceM, speedMs, vehicleClass, radiusM);
  const tth = timeToHazardS(distanceM, speedMs);

  // Not enough room, or almost no time: nothing else matters.
  if (margin < CONFIG.marginCritical || tth < CONFIG.timeToHazardCriticalS) return 'critical';

  // Low confidence never escalates beyond advisory, so an unconfirmed report
  // cannot trigger a hard stop.
  if (confidence < CONFIG.confidenceAlertFloor) return 'advisory';

  if (margin < CONFIG.marginWarning || tth < CONFIG.timeToHazardWarningS) return 'warning';
  return 'advisory';
}

/**
 * How much speed the driver actually needs to lose, as a fraction of current
 * speed. The frontend uses this to say "ease off" rather than "stop", and it is
 * what stops every warned vehicle slowing by the same amount and becoming an
 * obstacle for traffic that was never warned.
 */
export function advisedSpeedMs(distanceM, speedMs, vehicleClass = 'car', radiusM = Infinity) {
  const a = veh.brakingOnCurve(speedMs, radiusM, vehicleClass, 'fog');
  if (a <= 0.01) return 0;
  const t = CONFIG.assumedReactionS;
  // Target the speed from which this distance IS a comfortable stop.
  const usable = Math.max(0, distanceM / CONFIG.targetMargin);
  const v = -a * t + Math.sqrt(Math.max(0, (a * t) ** 2 + 2 * a * usable));
  return Math.max(0, Math.min(speedMs, v));
}

/**
 * The fastest a vehicle may travel and still stop inside what the driver can
 * see. This is the rule that actually governs fog: a single visibility
 * threshold treats 900 m of shallow fog like 40 m of very dense fog, and they
 * are not remotely the same drive.
 *
 * Solves  v*t + v^2/(2a) = usable  for v, where usable is the sight distance
 * less a safety margin.
 */
export function safeSpeedForVisibilityMs(visibilityM, vehicleClass = 'car', surface = 'fog', radiusM = Infinity, roadLimitKmh = null) {
  return safeSpeedDetail(visibilityM, vehicleClass, surface, radiusM, roadLimitKmh).speedMs;
}

/**
 * The safe speed AND which constraint actually produced it.
 * Three things cap a speed - how far you can see, how tight the bend is, and
 * what the road allows - and reporting the wrong one is misleading: telling a
 * driver their limit comes from visibility when they can see seven kilometres
 * is nonsense.
 */
export function safeSpeedDetail(visibilityM, vehicleClass = 'car', surface = 'fog', radiusM = Infinity, roadLimitKmh = null) {
  const t = CONFIG.assumedReactionS;
  const a = veh.maxDecel(vehicleClass, surface);

  let visibilityMs = Infinity;
  if (Number.isFinite(visibilityM) && visibilityM > 0) {
    const usable = visibilityM / CONFIG.visibilityMargin;
    visibilityMs = -a * t + Math.sqrt(Math.max(0, (a * t) ** 2 + 2 * a * usable));
  }

  const curveKmh = road.curveDesignSpeedKmh(radiusM);
  const curveMs = Number.isFinite(curveKmh) ? curveKmh / 3.6 : Infinity;

  const limitKmh = roadLimitKmh ?? CONFIG.defaultRoadLimitKmh;
  const roadMs = limitKmh / 3.6;

  const speedMs = Math.max(0, Math.min(visibilityMs, curveMs, roadMs));
  const basis = speedMs === visibilityMs ? 'visibility'
              : speedMs === curveMs ? 'curve'
              : 'road';
  return { speedMs, basis, visibilityMs, curveMs, roadMs };
}

/**
 * How far ahead to warn, given what the driver can see.
 * The warning has to arrive far enough out that the driver still has room once
 * the hazard appears, so the radius grows as visibility falls.
 */
export function alertRadiusForVisibility(visibilityM, baseRadiusM) {
  if (!Number.isFinite(visibilityM)) return baseRadiusM;
  if (visibilityM >= 2000) return baseRadiusM;
  // Below 2 km the deficit between what a driver can see and what they need to
  // stop is what the warning has to cover.
  const scale = Math.min(2.2, 1 + (2000 - visibilityM) / 1600);
  return Math.round(baseRadiusM * scale);
}
