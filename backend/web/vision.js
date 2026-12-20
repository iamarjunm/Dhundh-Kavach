// Synthetic vision: the road ahead drawn from data, not from light.
//
// In dense fog a driver sees 40 metres. The road's shape is known from
// OpenStreetMap and the traffic is known from the backend, so both can be
// drawn whatever the weather. This is what an aircraft's synthetic vision
// display does with terrain, applied to a foggy expressway.

const rad = d => d * Math.PI / 180;
const R = 6371000;

/** Metres east and north from an origin, which is all the projection we need. */
export function toLocal(originLat, originLon, lat, lon) {
  const east  = rad(lon - originLon) * R * Math.cos(rad(originLat));
  const north = rad(lat - originLat) * R;
  return { east, north };
}

/** Rotate into the driver's frame: +y is straight ahead, +x is to the right. */
export function toDriver(east, north, headingDeg) {
  const h = rad(headingDeg);
  return { x: east * Math.cos(h) - north * Math.sin(h),
           y: east * Math.sin(h) + north * Math.cos(h) };
}

/**
 * Resample a polyline at a fixed spacing.
 * OSM gives a road as a handful of points - this stretch averages one every
 * 230 metres, and up to 568 - which is plenty to draw a line on a map and far
 * too coarse for a view from inside the car: within a 250 m sight line there
 * is often not a single point to draw.
 */
export function densify(points, stepM = 8) {
  if (points.length < 2) return points;
  const out = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const [la1, lo1] = points[i - 1], [la2, lo2] = points[i];
    const east = rad(lo2 - lo1) * R * Math.cos(rad(la1));
    const north = rad(la2 - la1) * R;
    const d = Math.hypot(east, north);
    const n = Math.max(1, Math.round(d / stepM));
    for (let k = 1; k <= n; k++) {
      out.push([la1 + (la2 - la1) * (k / n), lo1 + (lo2 - lo1) * (k / n)]);
    }
  }
  return out;
}

export function createVision(canvas) {
  const ctx = canvas.getContext('2d');
  const dpr = Math.min(2, window.devicePixelRatio || 1);

  function size() {
    const r = canvas.getBoundingClientRect();
    canvas.width = r.width * dpr; canvas.height = r.height * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { w: r.width, h: r.height };
  }

  /**
   * Perspective: a point y metres ahead and x metres to the side.
   * Returns null behind the driver.
   */
  function project(x, y, w, h, horizon) {
    if (y < 4) return null;
    const f = h * 0.95;                 // focal length in pixels
    const sc = f / y;
    return { sx: w / 2 + x * sc, sy: horizon + (f * 1.35) / y, scale: sc };
  }

  return {
    /**
     * @param road     [[lat,lon],...] the real road centreline
     * @param me       {lat, lon, heading}
     * @param traffic  [{lat, lon, distanceM, ahead, cls}]
     * @param hazard   {lat, lon} or null
     * @param visibleM how far the driver can actually see
     */
    draw(road, me, traffic, hazard, visibleM) {
      const { w, h } = size();
      const horizon = h * 0.34;

      // Sky and ground, both heavy with fog.
      const sky = ctx.createLinearGradient(0, 0, 0, horizon);
      sky.addColorStop(0, '#6d7d8c'); sky.addColorStop(1, '#aab8c4');
      ctx.fillStyle = sky; ctx.fillRect(0, 0, w, horizon);
      const gnd = ctx.createLinearGradient(0, horizon, 0, h);
      gnd.addColorStop(0, '#9aa7b3'); gnd.addColorStop(1, '#2a3038');
      ctx.fillStyle = gnd; ctx.fillRect(0, horizon, w, h - horizon);

      // The road, from OSM geometry, in the driver's frame.
      const pts = [];
      for (const [la, lo] of road) {
        // Cheap reject before the trigonometry: a dense road is thousands of
        // points and only the few hundred metres ahead matter.
        if (Math.abs(la - me.lat) > 0.02 || Math.abs(lo - me.lon) > 0.02) continue;
        const l = toLocal(me.lat, me.lon, la, lo);
        const d = toDriver(l.east, l.north, me.heading);
        if (d.y > 2 && d.y < 1200 && Math.abs(d.x) < 120) pts.push(d);
      }
      pts.sort((a, b) => a.y - b.y);

      const LANE = 7.5;                  // half-width of the carriageway
      const edge = (side) => {
        ctx.beginPath(); let first = true;
        for (const p of pts) {
          const q = project(p.x + side * LANE, p.y, w, h, horizon);
          if (!q) continue;
          first ? (ctx.moveTo(q.sx, q.sy), first = false) : ctx.lineTo(q.sx, q.sy);
        }
        ctx.stroke();
      };

      // Fill the carriageway.
      ctx.beginPath(); let started = false;
      for (const p of pts) {
        const q = project(p.x - LANE, p.y, w, h, horizon);
        if (!q) continue;
        started ? ctx.lineTo(q.sx, q.sy) : (ctx.moveTo(q.sx, q.sy), started = true);
      }
      for (let i = pts.length - 1; i >= 0; i--) {
        const q = project(pts[i].x + LANE, pts[i].y, w, h, horizon);
        if (q) ctx.lineTo(q.sx, q.sy);
      }
      ctx.closePath();
      ctx.fillStyle = 'rgba(18,24,32,.88)'; ctx.fill();

      ctx.strokeStyle = '#5fe08a'; ctx.lineWidth = 2.2; edge(-1); edge(1);

      // Centre line, dashed, every 25 m.
      ctx.strokeStyle = 'rgba(255,255,255,.4)'; ctx.lineWidth = 1.6;
      ctx.setLineDash([5, 7]);
      ctx.beginPath(); let f2 = true;
      for (const p of pts) {
        const q = project(p.x, p.y, w, h, horizon);
        if (!q) continue;
        f2 ? (ctx.moveTo(q.sx, q.sy), f2 = false) : ctx.lineTo(q.sx, q.sy);
      }
      ctx.stroke(); ctx.setLineDash([]);

      // Distance ticks, so the driver can judge range.
      ctx.font = '10px ui-monospace, Menlo, monospace';
      for (const m of [100, 200, 300, 500, 800]) {
        const near = pts.reduce((b, p) => Math.abs(p.y - m) < Math.abs(b.y - m) ? p : b, pts[0] || { x:0, y:1e9 });
        const q = project(near.x, m, w, h, horizon);
        if (!q || q.sy > h - 6) continue;
        ctx.strokeStyle = 'rgba(95,224,138,.3)'; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(q.sx - 26, q.sy); ctx.lineTo(q.sx + 26, q.sy); ctx.stroke();
        ctx.fillStyle = 'rgba(190,230,205,.75)';
        ctx.fillText(m + ' m', q.sx + 31, q.sy + 3);
      }

      // The fog itself: everything past the sight line washes out. The road and
      // the traffic are drawn UNDER this, then redrawn over it, which is the
      // whole point of the display.
      const fogStart = project(0, Math.max(10, visibleM), w, h, horizon);
      if (fogStart) {
        const g = ctx.createLinearGradient(0, h, 0, Math.max(horizon, fogStart.sy - 30));
        g.addColorStop(0, 'rgba(206,216,226,0)');
        g.addColorStop(0.55, 'rgba(206,216,226,.55)');
        g.addColorStop(1, 'rgba(214,223,232,.93)');
        ctx.fillStyle = g; ctx.fillRect(0, horizon, w, h - horizon);
      }

      const drawVeh = (dx, dy, colour, label, big) => {
        const q = project(dx, dy, w, h, horizon);
        if (!q || q.sy > h + 40) return;
        const bw = Math.max(5, (big ? 2.6 : 1.9) * q.scale);
        const bh = Math.max(4, (big ? 3.1 : 1.6) * q.scale);
        ctx.fillStyle = colour;
        ctx.fillRect(q.sx - bw / 2, q.sy - bh, bw, bh);
        ctx.strokeStyle = 'rgba(0,0,0,.55)'; ctx.lineWidth = 1;
        ctx.strokeRect(q.sx - bw / 2, q.sy - bh, bw, bh);
        if (label) {
          ctx.fillStyle = '#0c1118';
          ctx.fillRect(q.sx - 20, q.sy - bh - 16, 40, 13);
          ctx.fillStyle = colour; ctx.textAlign = 'center';
          ctx.fillText(label, q.sx, q.sy - bh - 6);
          ctx.textAlign = 'left';
        }
      };

      // Traffic, drawn through the fog.
      for (const v of traffic || []) {
        const l = toLocal(me.lat, me.lon, v.lat, v.lon);
        const d = toDriver(l.east, l.north, me.heading);
        if (d.y < 4) continue;
        drawVeh(d.x, d.y, '#4da3ff', d.y > visibleM ? Math.round(d.y) + 'm' : null, v.cls === 'truck');
      }

      if (hazard) {
        const l = toLocal(me.lat, me.lon, hazard.lat, hazard.lon);
        const d = toDriver(l.east, l.north, me.heading);
        if (d.y > 4) {
          const q = project(d.x, d.y, w, h, horizon);
          if (q) {
            ctx.strokeStyle = '#ff4d42'; ctx.lineWidth = 2.5;
            ctx.beginPath(); ctx.arc(q.sx, q.sy - 8, Math.max(14, 3.2 * q.scale), 0, 7); ctx.stroke();
          }
          drawVeh(d.x, d.y, '#ff4d42', Math.round(d.y) + 'm', true);
        }
      }

      // What the eye can actually reach.
      if (fogStart && fogStart.sy < h) {
        ctx.strokeStyle = 'rgba(255,255,255,.5)'; ctx.lineWidth = 1;
        ctx.setLineDash([3, 4]);
        ctx.beginPath(); ctx.moveTo(0, fogStart.sy); ctx.lineTo(w, fogStart.sy); ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = 'rgba(255,255,255,.8)';
        ctx.fillText(`eye can see ${Math.round(visibleM)} m`, 8, fogStart.sy - 5);
      }
      ctx.fillStyle = 'rgba(95,224,138,.9)';
      ctx.font = '600 11px Inter, system-ui, sans-serif';
      ctx.fillText('SYNTHETIC VISION · drawn from map and network, not from light', 8, h - 8);
    }
  };
}
