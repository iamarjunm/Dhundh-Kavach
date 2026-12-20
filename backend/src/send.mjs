import { ApiGatewayManagementApiClient, PostToConnectionCommand }
  from '@aws-sdk/client-apigatewaymanagementapi';
import * as store from './store.mjs';
import * as ddb from './ddb.mjs';
import { CONFIG } from './config.mjs';

let api = null;
function client(event) {
  if (api) return api;
  const ep = process.env.WS_ENDPOINT ||
    (event?.requestContext?.domainName
      ? `https://${event.requestContext.domainName}/${event.requestContext.stage}`
      : null);
  if (!ep) throw new Error('no websocket endpoint configured');
  api = new ApiGatewayManagementApiClient({ endpoint: ep });
  return api;
}

export async function send(event, connId, payload) {
  try {
    await client(event).send(new PostToConnectionCommand({
      ConnectionId: connId,
      Data: Buffer.from(JSON.stringify(payload))
    }));
    return true;
  } catch (e) {
    if (e.name === 'GoneException' || e.$metadata?.httpStatusCode === 410) {
      // Connection is dead. Reap it so we stop paying to talk to nobody.
      await Promise.allSettled([store.removePosition(connId), ddb.deleteConnection(connId)]);
      return false;
    }
    if (e.$metadata?.httpStatusCode === 429) {
      await new Promise(r => setTimeout(r, CONFIG.retryAfterThrottleMs));
      try {
        await client(event).send(new PostToConnectionCommand({
          ConnectionId: connId, Data: Buffer.from(JSON.stringify(payload))
        }));
        return true;
      } catch { return false; }
    }
    console.error('send failed', connId, e.name);
    return false;
  }
}

// Fan out in parallel. One slow connection must never delay the rest:
// the 200th car cannot wait for the first 199.
export async function sendMany(event, items) {
  const CHUNK = CONFIG.fanoutChunk;
  let delivered = 0;
  for (let i = 0; i < items.length; i += CHUNK) {
    const batch = items.slice(i, i + CHUNK);
    const res = await Promise.allSettled(
      batch.map(({ connId, payload }) => send(event, connId, payload))
    );
    delivered += res.filter(r => r.status === 'fulfilled' && r.value).length;
  }
  return delivered;
}

export function err(code, message, retryable = false) {
  return { type: 'error', code, message, retryable };
}
