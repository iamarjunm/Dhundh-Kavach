// Turn detection. A vehicle that has just turned round, or is going round a
// roundabout or cloverleaf, must not create hazards: "ahead" is meaningless
// while the heading is swinging, and a U-turning vehicle would otherwise alert
// the carriageway it has just left.
import { CONFIG } from './config.mjs';
import { headingDeltaDeg } from './geo.mjs';

/** Spread of recent headings, in degrees. */
export function headingVariance(headings) {
  if (headings.length < 2) return 0;
  let x = 0, y = 0;
  for (const h of headings) { const a = h * Math.PI / 180; x += Math.cos(a); y += Math.sin(a); }
  const mean = (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  let max = 0;
  for (const h of headings) max = Math.max(max, headingDeltaDeg(h, mean));
  return max;
}

/**
 * Should this vehicle be allowed to create a hazard right now?
 * headings: newest first.
 */
export function turnState(headings) {
  if (headings.length < 2) return { ok: true };
  const swing = headingDeltaDeg(headings.at(0), headings.at(-1));
  if (swing >= CONFIG.uTurnDeltaDeg) return { ok: false, reason: 'u_turn' };
  if (headingVariance(headings) >= CONFIG.turnVarianceDeg) return { ok: false, reason: 'turning' };
  return { ok: true };
}
