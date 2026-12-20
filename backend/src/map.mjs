// Amazon Location Service map tiles, proxied.
//
// Browser access to ALS normally needs an API key or a Cognito identity pool.
// This account cannot create either: geo:CreateKey is denied by policy. It CAN
// read map data with the function's own role, so the tiles are served through
// the API instead.
//
// That is also the better arrangement here: no credential ever reaches the
// browser, so there is nothing to leak from a public repository, and the
// restriction is on our side rather than on a key someone could lift.

import { LocationClient, GetMapStyleDescriptorCommand, GetMapTileCommand,
         GetMapSpritesCommand, GetMapGlyphsCommand } from '@aws-sdk/client-location';

const MAP = process.env.MAP_NAME || 'dhundh-kavach-map';
let client = null;
const loc = () => (client ??= new LocationClient({}));

const bytes = async (blob) => {
  if (!blob) return Buffer.alloc(0);
  if (typeof blob.transformToByteArray === 'function') {
    return Buffer.from(await blob.transformToByteArray());
  }
  return Buffer.from(blob);
};

const binary = (body, contentType, maxAge) => ({
  statusCode: 200,
  headers: {
    'content-type': contentType,
    'cache-control': `public, max-age=${maxAge}`,
    'access-control-allow-origin': '*'
  },
  body: body.toString('base64'),
  isBase64Encoded: true
});

/**
 * The style descriptor points at ALS endpoints the browser cannot reach
 * without credentials, so every such URL is rewritten to this proxy.
 */
function rewriteStyle(json, base) {
  const style = JSON.parse(json);
  // MapLibre appends "@2x.png" / ".json" straight onto this value, with no
  // separator. Pointing it at ".../map/sprites" therefore produced requests
  // for "/map/sprites@2x.png", which matches no route: API Gateway answered
  // with its own 404, carrying no CORS header, and the browser reported it as
  // a CORS failure rather than a missing route. The extra segment keeps the
  // suffix inside /map/sprites/{file+} and makes the filename the one Amazon
  // Location expects.
  if (style.sprite) style.sprite = `${base}/map/sprites/sprites`;
  if (style.glyphs) style.glyphs = `${base}/map/glyphs/{fontstack}/{range}.pbf`;
  for (const key of Object.keys(style.sources || {})) {
    const src = style.sources[key];
    if (src && src.tiles) src.tiles = [`${base}/map/tiles/{z}/{x}/{y}`];
    // An inline url would also need credentials, so drop it in favour of tiles.
    if (src && src.url) delete src.url;
  }
  return style;
}

export async function handleMap(path, event) {
  const proto = event.headers?.['x-forwarded-proto'] || 'https';
  const host = event.headers?.host || event.requestContext?.domainName;
  const base = `${proto}://${host}`;

  if (path.endsWith('/map/style')) {
    const r = await loc().send(new GetMapStyleDescriptorCommand({ MapName: MAP }));
    const raw = (await bytes(r.Blob)).toString('utf8');
    return {
      statusCode: 200,
      // Short, deliberately. The style names the sprite, glyph and tile URLs,
      // so a stale copy sends the client to addresses that may no longer
      // exist and the failure surfaces as an unreadable CORS error. Tiles and
      // sprites are still cached for a day; only this index turns over.
      headers: { 'content-type': 'application/json',
                 'cache-control': 'public, max-age=300',
                 'access-control-allow-origin': '*' },
      body: JSON.stringify(rewriteStyle(raw, base))
    };
  }

  let m = path.match(/\/map\/tiles\/(\d+)\/(\d+)\/(\d+)$/);
  if (m) {
    const [, z, x, y] = m;
    const r = await loc().send(new GetMapTileCommand({ MapName: MAP, Z: z, X: x, Y: y }));
    return binary(await bytes(r.Blob), r.ContentType || 'application/vnd.mapbox-vector-tile', 86400);
  }

  m = path.match(/\/map\/sprites\/(.+)$/);
  if (m) {
    const r = await loc().send(new GetMapSpritesCommand({ MapName: MAP, FileName: m[1] }));
    return binary(await bytes(r.Blob), r.ContentType || 'application/octet-stream', 86400);
  }

  m = path.match(/\/map\/glyphs\/(.+)\/([\d-]+)\.pbf$/);
  if (m) {
    const r = await loc().send(new GetMapGlyphsCommand({
      MapName: MAP, FontStack: decodeURIComponent(m[1]), FontUnicodeRange: `${m[2]}.pbf`
    }));
    return binary(await bytes(r.Blob), r.ContentType || 'application/octet-stream', 86400);
  }

  return { statusCode: 404,
           headers: { 'content-type': 'application/json',
                      'access-control-allow-origin': '*' },
           body: JSON.stringify({ error: 'not a map route', path }) };
}
