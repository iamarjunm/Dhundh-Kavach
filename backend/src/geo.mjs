// Geometry helpers. No dependencies: everything here is plain trigonometry.

const R = 6371000; // earth radius, metres
const rad = d => d * Math.PI / 180;
const deg = r => r * 180 / Math.PI;

export function distanceM(aLat, aLon, bLat, bLon) {
  const dLat = rad(bLat - aLat), dLon = rad(bLon - aLon);
  const s = Math.sin(dLat / 2) ** 2 +
            Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

// Compass bearing from A to B, degrees clockwise from true north.
export function bearingDeg(aLat, aLon, bLat, bLon) {
  const dLon = rad(bLon - aLon);
  const y = Math.sin(dLon) * Math.cos(rad(bLat));
  const x = Math.cos(rad(aLat)) * Math.sin(rad(bLat)) -
            Math.sin(rad(aLat)) * Math.cos(rad(bLat)) * Math.cos(dLon);
  return (deg(Math.atan2(y, x)) + 360) % 360;
}

// Smallest absolute difference between two headings, 0..180.
export function headingDeltaDeg(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

// Is the hazard ahead of the vehicle, given where the vehicle is pointing?
// Compares the bearing TO the hazard against the vehicle heading, which is the
// correct test on a curve (edge case register, Road geometry).
export function isAhead(vehLat, vehLon, vehHeading, hazLat, hazLon, toleranceDeg) {
  if (vehHeading == null) return false;
  const b = bearingDeg(vehLat, vehLon, hazLat, hazLon);
  return headingDeltaDeg(b, vehHeading) <= toleranceDeg;
}

// Same direction of travel? Used to drop the opposite carriageway.
export function sameDirection(headingA, headingB, toleranceDeg) {
  if (headingA == null || headingB == null) return true; // unknown: do not exclude
  return headingDeltaDeg(headingA, headingB) <= toleranceDeg;
}

// ~1.1 km grid cell. Simpler than geohash, same job, and neighbours are trivial.
export function cellOf(lat, lon) {
  return `${Math.floor(lat * 100)}:${Math.floor(lon * 100)}`;
}

export function neighbourCells(lat, lon) {
  const la = Math.floor(lat * 100), lo = Math.floor(lon * 100);
  const out = [];
  for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) out.push(`${la + i}:${lo + j}`);
  return out;
}

/**
 * The bucket whose spoken distance is closest to the real one.
 * Rounding up announced a hazard as further away than it is, which is the
 * dangerous direction; rounding always down understates it enough to sound
 * wrong. Nearest keeps the error symmetric and under half a step.
 */
export function bucketFor(distanceM, buckets) {
  const asc = [...buckets].sort((a, b) => a - b);
  let best = asc.at(0), bestErr = Math.abs(distanceM - best);
  for (const b of asc) {
    const err = Math.abs(distanceM - b);
    if (err < bestErr) { best = b; bestErr = err; }
  }
  return best;
}

export function urgencyFor(distanceM, kind, confidence) {
  if (kind === 'crash') return 'critical';
  if (distanceM < 300) return 'critical';
  if (confidence < 0.5 || distanceM > 700) return 'advisory';
  return 'warning';
}

// Redis GEO uses Web Mercator, which cannot represent latitudes beyond about
// 85 degrees. A coordinate outside that range makes GEOADD throw, which used to
// surface as an unhandled error and kill the request. A GPS glitch reporting
// latitude 90 should be rejected cleanly, not break the session.
export const MAX_LAT = 85.05112878;

export function validCoords(lat, lon) {
  return Number.isFinite(lat) && Number.isFinite(lon)
    && Math.abs(lat) <= MAX_LAT && Math.abs(lon) <= 180;
}
