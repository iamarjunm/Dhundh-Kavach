// Small REST surface. Nothing here is on the warning path.
import { CONFIG, clientConfig } from './config.mjs';
import * as store from './store.mjs';
import * as fog from './fog.mjs';

const json = (statusCode, body) => ({
  statusCode,
  headers: {
    'content-type': 'application/json',
    'access-control-allow-origin': '*',
    'cache-control': statusCode === 200 ? 'public, max-age=30' : 'no-store'
  },
  body: JSON.stringify(body)
});

export async function httpHandler(event) {
  const path = event.rawPath || event.requestContext?.http?.path || '/';

  if (path.endsWith('/health')) {
    // Prove Redis is actually reachable; a health check that only says "the
    // Lambda ran" is worth nothing.
    let redis = 'down';
    const t0 = Date.now();
    try { await store.redis().ping(); redis = 'up'; } catch (e) { redis = `down: ${e.message}`; }
    const ok = redis === 'up';
    return json(ok ? 200 : 503, {
      ok, ts: Date.now(), version: process.env.VERSION || 'dev',
      region: process.env.AWS_REGION, redis, redisMs: Date.now() - t0
    });
  }

  if (path.includes('/map/')) {
    const { handleMap } = await import('./map.mjs');
    try { return await handleMap(path, event); }
    catch (e) {
      console.error('map proxy', path, e.message);
      return json(502, { error: 'map unavailable', detail: e.message });
    }
  }

  if (path.endsWith('/fog')) {
    // Current visibility per active cell, for the control room's fog layer.
    const cells = await store.activeCells(CONFIG.fogPollCells);
    const rows = [];
    for (const cell of cells) {
      const w = await store.getCellFog(cell);
      if (w) rows.push({ cell, ...store.cellCentre(cell), ...w });
    }
    return json(200, {
      ts: Date.now(),
      cells: rows.length,
      foggy: rows.filter(r => r.fog).length,
      source: 'open-meteo',
      items: rows
    });
  }

  if (path.endsWith('/config')) {
    return json(200, { config: clientConfig(CONFIG.fogMode) });
  }

  return json(404, { error: 'not found', path });
}
