// Pile-up simulation. Deterministic: same seed, same run, every time.
// The only difference between the two runs is whether alerts are acted upon.

// Emergency braking: a driver who has just seen a hazard through the fog.
export const DECEL = { car: 7.0, truck: 4.5, bus: 4.8 };   // m/s^2
// Gradual slowing: a driver warned with seconds to spare. This is the whole
// point of the calm wording in the voice clips - a warned driver eases off,
// they do not stamp on the pedal. Modelling both the same way makes partial
// adoption look harmful, because an early hard stop in front of an unwarned
// car is genuinely dangerous.
export const GENTLE = { car: 2.5, truck: 1.8, bus: 1.9 };  // m/s^2
// How much of their normal reaction time a pre-warned driver needs.
export const PRIMED_REACTION_FACTOR = 0.4;
// A warned driver eases down to a safe speed and holds it; they do not coast to
// a stop a kilometre short of the hazard. Only seeing it makes them stop.
export const GENTLE_TARGET_FRACTION = 0.5;
export const LENGTH = { car: 4.5, truck: 12.0, bus: 11.0 }; // m

// Mulberry32: small, fast, reproducible.
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

// Reaction times are not a constant. A log-normal spread is closer to reality
// and stops the result being flattered by a tidy number.
export function reactionSamples(n, median, rand) {
  const sigma = 0.35, mu = Math.log(median);
  return Array.from({ length: n }, () => {
    const u = Math.max(1e-9, rand()), v = Math.max(1e-9, rand());
    const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    return Math.min(4.5, Math.max(0.6, Math.exp(mu + sigma * z)));
  });
}

export function buildFleet(opts) {
  const { count, speedKmh, gapM, adoption, seed } = opts;
  // Separate streams per attribute. If one stream fed everything, changing the
  // adoption rate would shift which vehicles are trucks, and the two runs would
  // no longer be comparable - the comparison would be worthless.
  const rClass = rng(seed);
  const rApp = rng(seed ^ 0x9e3779b9);
  const rReact = rng(seed ^ 0x85ebca6b);
  const react = reactionSamples(count, opts.reactionS, rReact);
  const v0 = speedKmh / 3.6;
  const cars = [];
  for (let i = 0; i < count; i++) {
    const cls = i > 0 && rClass() < 0.2 ? 'truck' : 'car';
    cars.push({
      id: i,
      vid: `c${String(i).padStart(2, '0')}`,
      // Car 0 is at the front; higher index is further back.
      x: -i * gapM,
      v: v0, v0,
      cls,
      len: LENGTH[cls],
      decel: DECEL[cls],
      gentle: GENTLE[cls],
      // Lead car always has the app: it is the sensor that reports.
      hasApp: i === 0 || rApp() < adoption,
      reaction: react[i],
      braking: false,
      brakeMode: null,          // 'gentle' once warned, 'hard' once seen
      gentleAt: null,
      hardAt: null,
      reactUntil: Infinity,
      alertedAt: null,
      sawAhead: null,
      crashed: false,
      warningTime: null
    });
  }
  return cars;
}

/**
 * One run. `useAlerts` is the ONLY thing that differs between run A and B.
 * `alertAt` maps car id -> simulation time when its alert arrived.
 */
export function simulate(opts, useAlerts, alertAt = new Map()) {
  const cars = buildFleet(opts);
  const dt = 0.02;
  const visibility = opts.visibilityM;
  const brakeStart = 1.0;      // lead brakes one second in
  const horizon = 25;
  let collisions = 0;
  const frames = [];

  for (let t = 0; t < horizon; t += dt) {
    for (const c of cars) {
      if (c.crashed) continue;

      if (c.id === 0) {
        // The lead car is the one with the actual emergency.
        if (t >= brakeStart) { c.braking = true; c.brakeMode = 'hard'; }
      } else {
        const ahead = cars[c.id - 1];
        const gap = ahead.x - c.x - ahead.len;

        // Trigger 1: the driver sees the car in front through the fog. This is
        // a surprise, so it is an emergency stop.
        if (c.sawAhead === null && gap <= visibility && ahead.v < ahead.v0 - 1) {
          c.sawAhead = t;
          // A driver who was warned is already attentive and covering the brake,
          // so their reaction to actually seeing the hazard is far shorter. This
          // is the main safety benefit of a warning - not only braking earlier,
          // but responding faster when it matters.
          const primed = c.alertedAt != null;
          const delay = c.reaction * (primed ? PRIMED_REACTION_FACTOR : 1);
          // Brake lights carry information. A driver responds in kind: an
          // easing car ahead means ease off, a hard stop means a hard stop.
          // Without this, every unwarned driver emergency-brakes behind a car
          // that is merely slowing, which invents a speed differential.
          if (ahead.brakeMode === 'hard') c.hardAt = t + delay;
          else c.gentleAt = Math.min(c.gentleAt ?? Infinity, t + delay);
          c.seenMode = ahead.brakeMode;
        }
        // If the car ahead escalates, so does this one.
        if (c.sawAhead !== null && ahead.brakeMode === 'hard' && c.hardAt == null) {
          const primed2 = c.alertedAt != null;
          c.hardAt = t + c.reaction * (primed2 ? PRIMED_REACTION_FACTOR : 1);
        }
        // Trigger 2: the app warns them, with seconds in hand, so they ease off.
        if (useAlerts && c.hasApp && c.alertedAt === null && alertAt.has(c.id)) {
          const at = alertAt.get(c.id);
          if (t >= at) {
            c.alertedAt = t;
            c.gentleAt = t + c.reaction;
          }
        }
        if (c.gentleAt != null && t >= c.gentleAt && !c.braking) {
          c.braking = true; c.brakeMode = 'gentle';
        }
        if (c.hardAt != null && t >= c.hardAt) {
          c.braking = true; c.brakeMode = 'hard';
        }
      }

      if (c.braking) {
        if (c.brakeMode === 'hard') {
          c.v = Math.max(0, c.v - c.decel * dt);
        } else {
          const floor = c.v0 * GENTLE_TARGET_FRACTION;
          c.v = Math.max(floor, c.v - c.gentle * dt);
        }
      }
      c.x += c.v * dt;
    }

    // Collisions: a car reaching the back of the one in front.
    for (let i = 1; i < cars.length; i++) {
      const c = cars[i], ahead = cars[i - 1];
      if (c.crashed) continue;
      if (ahead.x - c.x - ahead.len <= 0) {
        c.crashed = true; c.v = 0; c.x = ahead.x - ahead.len;
        if (!ahead.crashed) { ahead.crashed = true; ahead.v = 0; }
        collisions++;
      }
    }

    if (Math.abs(t * 100 % 10) < 1) {
      frames.push(cars.map(c => ({ x: c.x, crashed: c.crashed, v: c.v, hasApp: c.hasApp })));
    }
  }

  // How much warning each car got before it needed to brake.
  for (const c of cars) {
    if (c.id === 0) continue;
    const trigger = c.alertedAt ?? c.sawAhead;
    if (trigger != null) c.warningTime = Math.max(0, (c.sawAhead ?? trigger) - trigger);
  }

  const withApp = cars.filter(c => c.hasApp).length;
  const warned = cars.filter(c => c.alertedAt != null);
  return {
    cars, collisions, frames, withApp,
    crashedIds: cars.filter(c => c.crashed).map(c => c.id),
    avgWarningS: warned.length
      ? warned.reduce((s, c) => s + (c.sawAhead != null ? c.sawAhead - c.alertedAt : horizon - c.alertedAt), 0) / warned.length
      : 0,
    seeOnlyWarningS: (() => {
      // Without the app a driver's warning is the time between seeing the car
      // ahead and needing to stop: visibility divided by closing speed.
      const v = opts.speedKmh / 3.6;
      return v > 0 ? opts.visibilityM / v : 0;
    })()
  };
}

/**
 * Which cars the backend would actually alert, and when.
 * Mirrors the live rules: only vehicles behind the hazard and within the alert
 * radius, with the alert arriving one latency after the lead brakes.
 */
export function alertSchedule(cars, opts) {
  const { alertRadiusM = 1000, latencyS = 0.95, brakeStart = 1.0 } = opts;
  const leadX = cars[0].x;
  const m = new Map();
  for (const c of cars) {
    if (c.id === 0 || !c.hasApp) continue;
    const behindBy = leadX - c.x;
    if (behindBy > 0 && behindBy <= alertRadiusM) m.set(c.id, brakeStart + latencyS);
  }
  return m;
}

/**
 * A simulation you can step, rather than run to completion.
 * The live page needs this: it steps the road forward, sends the fleet to the
 * real backend, and applies whatever alerts come back - so the vehicles react
 * to AWS, not to a local guess.
 */
export function createSim(opts, useAlerts) {
  const cars = buildFleet(opts);
  const visibility = opts.visibilityM;
  const brakeStart = 1.0;
  let t = 0, collisions = 0;

  return {
    cars, get t() { return t; }, get collisions() { return collisions; },

    /** Mark a vehicle as warned. Called when the backend says so. */
    alert(id) {
      const c = cars[id];
      if (c && c.alertedAt == null && !c.crashed) {
        c.alertedAt = t;
        c.gentleAt = t + c.reaction;
      }
    },

    step(dt) {
      for (const c of cars) {
        if (c.crashed) continue;
        if (c.id === 0) {
          if (t >= brakeStart) { c.braking = true; c.brakeMode = 'hard'; }
        } else {
          const ahead = cars[c.id - 1];
          const gap = ahead.x - c.x - ahead.len;
          if (c.sawAhead === null && gap <= visibility && ahead.v < ahead.v0 - 1) {
            c.sawAhead = t;
            const primed = c.alertedAt != null;
            const delay = c.reaction * (primed ? PRIMED_REACTION_FACTOR : 1);
            if (ahead.brakeMode === 'hard') c.hardAt = t + delay;
            else c.gentleAt = Math.min(c.gentleAt ?? Infinity, t + delay);
          }
          if (c.sawAhead !== null && ahead.brakeMode === 'hard' && c.hardAt == null) {
            const primed = c.alertedAt != null;
            c.hardAt = t + c.reaction * (primed ? PRIMED_REACTION_FACTOR : 1);
          }
          if (c.gentleAt != null && t >= c.gentleAt && !c.braking) { c.braking = true; c.brakeMode = 'gentle'; }
          if (c.hardAt != null && t >= c.hardAt) { c.braking = true; c.brakeMode = 'hard'; }
        }
        if (c.braking) {
          if (c.brakeMode === 'hard') c.v = Math.max(0, c.v - c.decel * dt);
          else c.v = Math.max(c.v0 * GENTLE_TARGET_FRACTION, c.v - c.gentle * dt);
        }
        c.x += c.v * dt;
      }
      for (let i = 1; i < cars.length; i++) {
        const c = cars[i], ahead = cars[i - 1];
        if (c.crashed) continue;
        if (ahead.x - c.x - ahead.len <= 0) {
          c.crashed = true; c.v = 0; c.x = ahead.x - ahead.len;
          if (!ahead.crashed) { ahead.crashed = true; ahead.v = 0; }
          collisions++;
        }
      }
      t += dt;
      return t;
    },

    /** The fleet as the backend's simTick wants it. */
    fleetFor(lat, lon) {
      const M = 1 / 111320;
      return cars.filter(c => !c.crashed || true).map(c => ({
        vid: `c${String(c.id).padStart(2, '0')}`,
        lat: lat + c.x * M, lon,
        heading: 0, speed: c.v,
        hasApp: c.hasApp,
        vehicleClass: c.cls
      }));
    }
  };
}
