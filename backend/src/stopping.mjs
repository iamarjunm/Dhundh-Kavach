// Whether a vehicle can actually stop in the distance it has left.
//
// Raw distance is a poor measure of danger: a loaded truck at 90 km/h needs
// three times the room of a car at 50 km/h. Urgency should follow the margin
// between the room needed and the room available, not the metres on their own.

import { CONFIG } from './config.mjs';

// Comfortable emergency deceleration on a wet or foggy road, m/s^2.
export const DECEL = { car: 6.5, truck: 4.2, bus: 4.5, motorcycle: 5.5 };

/** Metres needed to stop from `speedMs`, including the driver's reaction. */
export function stoppingDistanceM(speedMs, vehicleClass = 'car', reactionS = null) {
  const a = DECEL[vehicleClass] ?? DECEL.car;
  const t = reactionS ?? CONFIG.assumedReactionS;
  return speedMs * t + (speedMs * speedMs) / (2 * a);
}

/**
 * How much room the vehicle has, relative to what it needs.
 *   < 1   cannot stop in the distance available
 *   1-1.5 can stop, but with little to spare
 *   > 2.5 comfortable
 */
export function stoppingMargin(distanceM, speedMs, vehicleClass = 'car') {
  const need = stoppingDistanceM(speedMs, vehicleClass);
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
export function urgencyFor(distanceM, speedMs, vehicleClass, kind, confidence) {
  if (kind === 'crash') return 'critical';

  const margin = stoppingMargin(distanceM, speedMs, vehicleClass);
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
export function advisedSpeedMs(distanceM, speedMs, vehicleClass = 'car') {
  const a = DECEL[vehicleClass] ?? DECEL.car;
  const t = CONFIG.assumedReactionS;
  // Target the speed from which this distance IS a comfortable stop.
  const usable = Math.max(0, distanceM / CONFIG.targetMargin);
  const v = -a * t + Math.sqrt(Math.max(0, (a * t) ** 2 + 2 * a * usable));
  return Math.max(0, Math.min(speedMs, v));
}
