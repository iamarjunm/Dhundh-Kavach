// Small REST surface. Nothing here is on the warning path.
import { CONFIG, clientConfig } from './config.mjs';
import * as store from './store.mjs';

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

  if (path.endsWith('/config')) {
    return json(200, { config: clientConfig(CONFIG.fogMode) });
  }

  return json(404, { error: 'not found', path });
}
