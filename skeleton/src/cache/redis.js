/**
 * redis.js — Payload-hash cache.
 *   Key   = pdf:<sha256(payload)>
 *   Value = S3 key of the rendered PDF
 *   TTL   = 24h (config.redis.cacheTtlSeconds)
 * Identical payload → identical PDF → skip the render entirely.
 * Client is lazily created; null URL ⇒ all ops are no-ops (degraded mode).
 */
'use strict';

const Redis = require('ioredis');
const config = require('../config');

let client = null;

function getClient() {
  if (!client && config.redis.url) {
    client = new Redis(config.redis.url, { lazyConnect: true, maxRetriesPerRequest: 1 });
    client.on('error', (e) => console.error('[redis]', e.message));
    client.on('connect', () => console.log('[redis] connected'));
  }
  return client;
}

/**
 * Look up an S3 key by payload hash. Returns null on miss OR on error
 * (we never let a cache failure promote itself to a request failure).
 * @param {string} payloadHash
 * @returns {Promise<string|null>}
 */
async function get(payloadHash) {
  const c = getClient();
  if (!c) return null;
  try { return await c.get(`pdf:${payloadHash}`); }
  catch (e) { console.error('[redis] get failed', e.message); return null; }
}

/**
 * Cache payload-hash → S3-key. TTL 24h.
 * @param {string} payloadHash
 * @param {string} s3Key
 */
async function set(payloadHash, s3Key) {
  const c = getClient();
  if (!c) return;
  try { await c.set(`pdf:${payloadHash}`, s3Key, 'EX', config.redis.cacheTtlSeconds); }
  catch (e) { console.error('[redis] set failed', e.message); }
}

async function ping() {
  const c = getClient();
  if (!c) return 'disabled';
  await c.ping();
  return 'ok';
}

module.exports = { get, set, ping };
