// Vehicle characteristics and the physics of stopping on a curve.
//
// Two things matter that a flat deceleration table misses:
//
//  1. Grip is a budget. A tyre has one friction circle: grip spent holding the
//     vehicle through a bend is not available for braking. A car cornering at
//     0.3 g has roughly 5% less braking than one going straight, and at 0.5 g
//     it has lost a third of it.
//
//  2. Vehicles differ by far more than mass. A loaded truck brakes at little
//     over half a car's rate, is three times longer, and on a bend reaches its
//     grip limit much sooner because its centre of gravity is high.

import * as road from './road.mjs';

export const G = 9.81;

// Peak friction coefficient by surface. Fog is damp, so it sits between dry
// and properly wet.
export const SURFACE_MU = { dry: 0.80, fog: 0.55, wet: 0.45, ice: 0.15 };

export const VEHICLES = {
  car:        { lengthM: 4.5,  gripFactor: 1.00, maxLatG: 0.55, label: 'Car' },
  motorcycle: { lengthM: 2.2,  gripFactor: 0.85, maxLatG: 0.50, label: 'Motorcycle' },
  bus:        { lengthM: 11.0, gripFactor: 0.68, maxLatG: 0.32, label: 'Bus' },
  truck:      { lengthM: 12.0, gripFactor: 0.62, maxLatG: 0.30, label: 'Truck' }
};

export const classOf = c => VEHICLES[c] ? c : 'car';

/** Straight-line braking deceleration available, m/s^2. */
export function maxDecel(vehicleClass = 'car', surface = 'fog') {
  const v = VEHICLES[classOf(vehicleClass)];
  const mu = SURFACE_MU[surface] ?? SURFACE_MU.fog;
  return mu * G * v.gripFactor;
}

/**
 * Turn radius in metres from how fast the heading is changing.
 * Returns Infinity on a straight road.
 */
export function radiusFromYaw(yawRateDegPerS, speedMs) {
  const w = Math.abs(yawRateDegPerS) * Math.PI / 180;
  if (w < 1e-4 || speedMs < 1) return Infinity;
  return speedMs / w;
}

/** Yaw rate, deg/s, from heading samples ordered newest first. */
export function yawRate(samples) {
  const usable = samples.filter(s => Number.isFinite(s.heading) && Number.isFinite(s.t));
  if (usable.length < 2) return 0;
  const newest = usable.at(0), oldest = usable.at(-1);
  const dt = (newest.t - oldest.t) / 1000;
  if (dt <= 0.2) return 0;
  // Shortest signed turn, so 350 -> 10 reads as +20 and not -340.
  let d = ((newest.heading - oldest.heading + 540) % 360) - 180;
  return d / dt;
}

/** Lateral acceleration while cornering, m/s^2. */
export function lateralAccel(speedMs, radiusM) {
  if (!Number.isFinite(radiusM) || radiusM <= 0) return 0;
  return (speedMs * speedMs) / radiusM;
}

/**
 * Grip the bend actually demands from the tyres, m/s^2.
 * Indian highway curves are banked, and the banking carries part of the
 * cornering load. Ignoring it makes every curve look far more dangerous than
 * it is: at 80 km/h on a 400 m curve, 7% superelevation covers most of it.
 */
export function lateralDemand(speedMs, radiusM, designSpeedKmh = null, urban = false) {
  const raw = lateralAccel(speedMs, radiusM);
  if (raw === 0) return 0;
  const v = designSpeedKmh ?? speedMs * 3.6;
  const e = road.superelevation(radiusM, v, urban);
  return Math.max(0, raw - e * G);
}

/**
 * Braking left over after cornering takes its share of the grip.
 * The friction circle: sqrt(total^2 - lateral^2), with the lateral part net of
 * whatever the banking carries.
 */
export function brakingOnCurve(speedMs, radiusM, vehicleClass = 'car', surface = 'fog', designSpeedKmh = null, urban = false) {
  const total = maxDecel(vehicleClass, surface);
  const lat = lateralDemand(speedMs, radiusM, designSpeedKmh, urban);
  const remaining = total * total - lat * lat;
  if (remaining <= 0) return 0.15 * total;
  return Math.sqrt(remaining);
}

/** True when the bend alone is at or beyond what this vehicle can hold. */
export function cornerLimited(speedMs, radiusM, vehicleClass = 'car', designSpeedKmh = null, urban = false) {
  const v = VEHICLES[classOf(vehicleClass)];
  return lateralDemand(speedMs, radiusM, designSpeedKmh, urban) >= v.maxLatG * G;
}

/**
 * How far off the current heading a hazard can be and still be ahead.
 * On a bend of radius R, a point d metres along the road sits about d/(2R)
 * radians off the current heading, so a fixed tolerance loses hazards round
 * bends exactly where sight distance is worst.
 */
export function aheadToleranceDeg(distanceM, radiusM, baseDeg = 50, maxDeg = 110) {
  if (!Number.isFinite(radiusM) || radiusM <= 0) return baseDeg;
  const extra = (distanceM / (2 * radiusM)) * 180 / Math.PI;
  return Math.min(maxDeg, baseDeg + extra);
}

/**
 * Distance along the road, rather than straight across the bend. A chord
 * understates how far a vehicle must travel, which flatters the time it has.
 */
export function arcDistanceM(chordM, radiusM) {
  if (!Number.isFinite(radiusM) || radiusM <= 0 || chordM >= 2 * radiusM) return chordM;
  const half = Math.asin(Math.min(1, chordM / (2 * radiusM)));
  return 2 * radiusM * half;
}
