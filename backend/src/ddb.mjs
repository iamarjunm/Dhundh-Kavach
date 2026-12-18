// Durable state: connections and hazards. DynamoDB with TTL.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import { PutItemCommand, DeleteItemCommand, GetItemCommand, QueryCommand, UpdateItemCommand }
  from '@aws-sdk/client-dynamodb';
import { CONFIG } from './config.mjs';

const TABLE = process.env.TABLE_NAME;
const ddb = new DynamoDBClient({});
const nowSec = () => Math.floor(Date.now() / 1000);

// --- connections -----------------------------------------------------------

export async function putConnection(connId, { sid, role, lang }) {
  await ddb.send(new PutItemCommand({
    TableName: TABLE,
    Item: marshall({
      pk: `CONN#${connId}`, sk: 'META',
      connId, sid, role, lang,
      ...(role === 'control' ? { gsi1pk: 'CONN#CONTROL', gsi1sk: String(Date.now()) } : {}),
      connectedAt: Date.now(),
      ttl: nowSec() + CONFIG.connectionTtlSec
    })
  }));
}

export async function getConnection(connId) {
  const r = await ddb.send(new GetItemCommand({
    TableName: TABLE, Key: marshall({ pk: `CONN#${connId}`, sk: 'META' })
  }));
  return r.Item ? unmarshall(r.Item) : null;
}

export async function deleteConnection(connId) {
  await ddb.send(new DeleteItemCommand({
    TableName: TABLE, Key: marshall({ pk: `CONN#${connId}`, sk: 'META' })
  }));
}

// Newest connection wins per sid, so two tabs cannot split a phone's alerts
// (edge case register, Network).
export async function claimSession(sid, connId) {
  const prev = await ddb.send(new GetItemCommand({
    TableName: TABLE, Key: marshall({ pk: `SID#${sid}`, sk: 'CURRENT' })
  }));
  const old = prev.Item ? unmarshall(prev.Item).connId : null;
  await ddb.send(new PutItemCommand({
    TableName: TABLE,
    Item: marshall({ pk: `SID#${sid}`, sk: 'CURRENT', connId, ttl: nowSec() + CONFIG.connectionTtlSec })
  }));
  return old && old !== connId ? old : null;
}

// --- hazards ---------------------------------------------------------------

export async function putHazard(h) {
  await ddb.send(new PutItemCommand({
    TableName: TABLE,
    Item: marshall({
      pk: `CELL#${h.cell}`, sk: `HAZ#${h.hazardId}`,
      // Sparse GSI keys: lets the control room list hazards without a scan.
      gsi1pk: h.sim ? 'HAZARD#SIM' : 'HAZARD#LIVE',
      gsi1sk: String(h.createdAt ?? Date.now()),
      ...h, ttl: nowSec() + CONFIG.hazardTtlSec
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
    return r.Attributes ? unmarshall(r.Attributes) : null;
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
  } catch (e) { console.error('markCleared failed', e.message); }
}

// Idempotency for hazard reports (clientEventId).
export async function seenEvent(clientEventId) {
  try {
    await ddb.send(new PutItemCommand({
      TableName: TABLE,
      Item: marshall({ pk: `EVT#${clientEventId}`, sk: 'SEEN', ttl: nowSec() + CONFIG.eventDedupTtlSec }),
      ConditionExpression: 'attribute_not_exists(pk)'
    }));
    return false;
  } catch (e) {
    if (e.name === 'ConditionalCheckFailedException') return true;
    throw e;
  }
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

export async function controlConnections() {
  try {
    const r = await ddb.send(new QueryCommand({
      TableName: TABLE, IndexName: 'gsi1',
      KeyConditionExpression: 'gsi1pk = :p',
      ExpressionAttributeValues: marshall({ ':p': 'CONN#CONTROL' })
    }));
    return (r.Items || []).map(unmarshall);
  } catch (e) { console.error('controlConnections failed', e.message); return []; }
}
