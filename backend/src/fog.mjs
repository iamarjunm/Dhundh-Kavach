// Real fog data, and fog that has not formed yet.
//
// Source: Open-Meteo (https://open-meteo.com), free, no API key, visibility in
// metres, and many coordinates in a single call. It also returns temperature,
// dew point, humidity and wind, which are the ingredients fog forms from - so
// the same call supports a forecast, not only a reading.
//
// Visibility categories follow the India Meteorological Department:
//   very dense fog  below 50 m
//   dense fog       50 to 200 m
//   moderate fog    200 to 500 m
//   shallow fog     500 to 1000 m
//   mist            1000 to 2000 m
//   clear           above 2000 m
// IMD treats visibility under 1000 m as fog, which is where fog mode turns on.

const ENDPOINT = 'https://api.open-meteo.com/v1/forecast';

export const CATEGORY = [
  { max: 50,    name: 'very_dense', fog: true },
  { max: 200,   name: 'dense',      fog: true },
  { max: 500,   name: 'moderate',   fog: true },
  { max: 1000,  name: 'shallow',    fog: true },
  { max: 2000,  name: 'mist',       fog: false },
  { max: Infinity, name: 'clear',   fog: false }
];

export function categorise(visibilityM) {
  if (!Number.isFinite(visibilityM)) return CATEGORY.at(-1);
  return CATEGORY.find(c => visibilityM < c.max) ?? CATEGORY.at(-1);
}

/**
 * Chance fog forms in the next few hours, 0 to 1.
 * Radiation fog needs three things together: air close to its dew point, light
 * wind, and high humidity. Wind above about 10 km/h mixes the layer and stops
 * it forming; still air on a clear winter night is when the Yamuna and
 * Agra-Lucknow expressways fog over.
 */
export function fogRisk({ temperature, dewPoint, windSpeed, humidity }) {
  if (![temperature, dewPoint, windSpeed, humidity].every(Number.isFinite)) return null;
  const depression = temperature - dewPoint;          // smaller means closer to saturation
  const dewScore = Math.max(0, Math.min(1, (3 - depression) / 3));
  const windScore = Math.max(0, Math.min(1, (12 - windSpeed) / 12));
  const humidityScore = Math.max(0, Math.min(1, (humidity - 75) / 25));
  // All three must hold, so the weakest dominates rather than averaging away.
  return Number((dewScore * 0.45 + windScore * 0.3 + humidityScore * 0.25).toFixed(3));
}

/**
 * Current conditions for a set of points, in one request.
 * Returns one entry per point, in the order given.
 */
export async function fetchConditions(points, { timeoutMs = 4000 } = {}) {
  if (!points.length) return [];
  const url = `${ENDPOINT}?latitude=${points.map(p => p.lat.toFixed(3)).join(',')}`
            + `&longitude=${points.map(p => p.lon.toFixed(3)).join(',')}`
            + `&current=visibility,temperature_2m,relative_humidity_2m,dew_point_2m,wind_speed_10m`
            + `&timezone=UTC`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`open-meteo ${res.status}`);
    const body = await res.json();
    // One point comes back as an object, several as an array.
    const rows = Array.isArray(body) ? body : [body];
    return rows.map((r, i) => {
      const c = r.current || {};
      const visibilityM = Number(c.visibility);
      const cat = categorise(visibilityM);
      return {
        ...points[i],
        visibilityM: Number.isFinite(visibilityM) ? Math.round(visibilityM) : null,
        category: cat.name,
        fog: cat.fog,
        temperature: c.temperature_2m ?? null,
        dewPoint: c.dew_point_2m ?? null,
        humidity: c.relative_humidity_2m ?? null,
        windSpeed: c.wind_speed_10m ?? null,
        risk: fogRisk({
          temperature: c.temperature_2m, dewPoint: c.dew_point_2m,
          windSpeed: c.wind_speed_10m, humidity: c.relative_humidity_2m
        }),
        observedAt: c.time ?? null
      };
    });
  } finally {
    clearTimeout(timer);
  }
}
