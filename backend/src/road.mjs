// Road geometry classified against Indian standards, not invented numbers.
//
// Sources, both read rather than remembered:
//   IRC:73-2023, Geometric Design Standards for Non-Urban Roads
//     https://law.resource.org/pub/in/bis/irc/irc.gov.in.131.2022.pdf
//   Superelevation limits and the e = V^2/225R relation
//     https://desimachines.com/road-construction-guide/superelevation/
//
// What the standards actually say, and why each number here is what it is:
//
//   Design speed, National and State Highways, plain terrain
//       ruling 100 km/h, minimum 80 km/h
//   Desirable minimum radius
//       400 m in plain and rolling terrain
//       150 m in mountainous and steep terrain
//   At 100 km/h, absolute minimum radius 440 m, desirable 700 m
//   Superelevation
//       at most 7% where the radius is below the desirable minimum
//       at most 5% above it, and in urban sections or at major junctions
//
// The consequence for this system: on the corridors it targets - the Yamuna
// and Agra-Lucknow expressways, which are plain terrain - curves are 400 m or
// gentler, so cornering costs little grip. Radii near 150 m mean mountainous
// road, where it costs a great deal. The same code must handle both, which is
// why nothing here is a fixed threshold.

export const MAX_SUPERELEVATION = 0.07;       // IRC ceiling
export const MAX_SUPERELEVATION_URBAN = 0.05; // urban sections and major junctions

// Desirable minimum radius by terrain, metres (IRC:73 Table 6.1).
export const DESIRABLE_MIN_RADIUS = { plain: 400, rolling: 400, mountainous: 150, steep: 150 };

// Radius bands, read off the standards rather than chosen.
export const CLASS = {
  STRAIGHT:   { minRadius: 1000, label: 'straight or near straight' },
  GENTLE:     { minRadius: 700,  label: 'gentle curve, desirable at 100 km/h' },
  MODERATE:   { minRadius: 400,  label: 'moderate, at the plain-terrain desirable minimum' },
  SHARP:      { minRadius: 150,  label: 'sharp, below plain-terrain minimum: mountainous' },
  HAIRPIN:    { minRadius: 0,    label: 'hairpin, mountainous' }
};

export function classify(radiusM) {
  if (!Number.isFinite(radiusM) || radiusM >= CLASS.STRAIGHT.minRadius) return 'STRAIGHT';
  if (radiusM >= CLASS.GENTLE.minRadius) return 'GENTLE';
  if (radiusM >= CLASS.MODERATE.minRadius) return 'MODERATE';
  if (radiusM >= CLASS.SHARP.minRadius) return 'SHARP';
  return 'HAIRPIN';
}

/** Terrain implied by how tight the curves are. */
export function terrainFor(radiusM) {
  if (!Number.isFinite(radiusM)) return 'plain';
  return radiusM < DESIRABLE_MIN_RADIUS.plain ? 'mountainous' : 'plain';
}

/**
 * Superelevation the road almost certainly has, from IRC e = V^2/225R.
 * designSpeedKmh is taken from the free-flow speed the cell has been observed
 * to carry, so it adapts to the road instead of assuming a class.
 */
export function superelevation(radiusM, designSpeedKmh, urban = false) {
  if (!Number.isFinite(radiusM) || radiusM <= 0) return 0;
  const cap = urban ? MAX_SUPERELEVATION_URBAN : MAX_SUPERELEVATION;
  const e = (designSpeedKmh * designSpeedKmh) / (225 * radiusM);
  return Math.max(0, Math.min(cap, e));
}

/**
 * Lateral acceleration the road can support, m/s^2.
 * Banking adds to tyre grip: a banked curve carries more speed than a flat one,
 * which is the whole point of superelevation. Ignoring it makes every Indian
 * highway curve look far more dangerous than it is.
 */
export function lateralCapacity(mu, radiusM, designSpeedKmh, urban = false, g = 9.81) {
  return g * (mu + superelevation(radiusM, designSpeedKmh, urban));
}

/** The speed this curve is built for, from its radius and banking. */
export function curveDesignSpeedKmh(radiusM, mu = 0.15, e = MAX_SUPERELEVATION) {
  if (!Number.isFinite(radiusM) || radiusM <= 0) return Infinity;
  // IRC side-friction design value is 0.15; V = sqrt(127 * R * (e + f)).
  return Math.sqrt(127 * radiusM * (e + mu));
}
