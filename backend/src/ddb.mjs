// Durable state: hazards only.
//
// Everything else the system holds is ephemeral - positions, connections,
// counters, idempotency keys - and lives in Redis. A hazard is the one thing
// that must survive a restart and be queryable by the control room, so it is
// the one thing here.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import { PutItemCommand, QueryCommand, UpdateItemCommand }
  from '@aws-sdk/client-dynamodb';
import { CONFIG } from './config.mjs';
import * as store from './store.mjs';

const TABLE = process.env.TABLE_NAME;
const ddb = new DynamoDBClient({});
const nowSec = () => Math.floor(Date.now() / 1000);





// --- hazards ---------------------------------------------------------------

export async function putHazard(h) {
  // Write through to the read cache, stamped with the same expiry DynamoDB
  // gets. Caching the unstamped object left cached hazards reporting
  // expiresAt 0, so a client could not tell when they lapse.
  const stamped = { ...h, ttl: nowSec() + CONFIG.hazardTtlSec };
  await store.cacheHazard(stamped).catch(e => console.error('cacheHazard', e.message));
  await ddb.send(new PutItemCommand({
    TableName: TABLE,
    Item: marshall({
      pk: `CELL#${h.cell}`, sk: `HAZ#${h.hazardId}`,
      // Sparse GSI keys: lets the control room list hazards without a scan.
      gsi1pk: h.sim ? 'HAZARD#SIM' : 'HAZARD#LIVE',
      gsi1sk: String(h.createdAt ?? Date.now()),
      ...stamped
    }, { removeUndefinedValues: true })
  }));
}

export async function activeHazardsInCells(cells) {
  const cutoff = nowSec();
  const results = await Promise.all(cells.map(cell =>
    ddb.send(new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
      ExpressionAttributeValues: marshall({ ':p': `CELL#${cell}`, ':s': 'HAZ#' })
    })).then(r => (r.Items || []).map(unmarshall)).catch(e => {
      console.error('hazard query failed', cell, e.message);
      return [];
    })
  ));
  // TTL deletes lazily, so never trust it for correctness.
  return results.flat().filter(h => !h.ttl || h.ttl > cutoff).filter(h => !h.cleared);
}

export async function addReport(cell, hazardId, confidenceDelta) {
  try {
    const r = await ddb.send(new UpdateItemCommand({
      TableName: TABLE,
      Key: marshall({ pk: `CELL#${cell}`, sk: `HAZ#${hazardId}` }),
      // 'ttl' is a DynamoDB reserved keyword, so it must be aliased.
      UpdateExpression: 'SET reports = if_not_exists(reports, :z) + :one, '
                      + 'confidence = if_not_exists(confidence, :z) + :d, #ttl = :t',
      ExpressionAttributeNames: { '#ttl': 'ttl' },
      ExpressionAttributeValues: marshall({
        ':one': 1, ':z': 0, ':d': confidenceDelta, ':t': nowSec() + CONFIG.hazardTtlSec
      }),
      ReturnValues: 'ALL_NEW'
    }));
    const updated = r.Attributes ? unmarshall(r.Attributes) : null;
    if (updated) await store.cacheHazard(updated).catch(() => {});
    return updated;
  } catch (e) {
    console.error('addReport failed', e.message);
    return null;
  }
}

export async function markCleared(cell, hazardId, reason) {
  try {
    await ddb.send(new UpdateItemCommand({
      TableName: TABLE,
      Key: marshall({ pk: `CELL#${cell}`, sk: `HAZ#${hazardId}` }),
      UpdateExpression: 'SET cleared = :c, clearReason = :r',
      ExpressionAttributeValues: marshall({ ':c': true, ':r': reason })
    }));
    await store.uncacheHazard(cell, hazardId);
  } catch (e) { console.error('markCleared failed', e.message); }
}


// Control-room feed: every active hazard, by index rather than by scan.
export async function allActiveHazards(includeSim = false) {
  const keys = includeSim ? ['HAZARD#LIVE', 'HAZARD#SIM'] : ['HAZARD#LIVE'];
  const cutoff = nowSec();
  const res = await Promise.all(keys.map(k =>
    ddb.send(new QueryCommand({
      TableName: TABLE, IndexName: 'gsi1',
      KeyConditionExpression: 'gsi1pk = :p',
      ExpressionAttributeValues: marshall({ ':p': k }),
      ScanIndexForward: false
    })).then(r => (r.Items || []).map(unmarshall)).catch(e => {
      console.error('allActiveHazards failed', e.message); return [];
    })
  ));
  return res.flat().filter(h => (!h.ttl || h.ttl > cutoff) && !h.cleared);
}

