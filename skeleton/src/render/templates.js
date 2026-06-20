/**
 * templates.js — Fetch HTML templates from S3, cache in-memory (simple Map).
 * Real impl would use an LRU lib; the access pattern here (handful of templates,
 * read-heavy) makes a plain Map with a size cap sufficient.
 */
'use strict';

const { GetObjectCommand } = require('@aws-sdk/client-s3');
const config = require('../config');
const { s3Client, bucket } = require('../storage/s3');

const cache = new Map();
const MAX_ENTRIES = 16;

async function streamToString(stream) {
  return await new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (c) => chunks.push(c));
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

/**
 * Fetch a named template, caching in memory.
 * Falls back to a minimal placeholder when no bucket is configured so the
 * render path stays exercisable in degraded mode.
 * @param {string} name e.g. 'default.html'
 * @returns {Promise<string>}
 */
async function fetch(name) {
  if (cache.has(name)) return cache.get(name);

  if (!bucket) {
    const placeholder = '<!doctype html><html><body>' +
      '<pre id="header"></pre>' +
      '<table><tbody id="line-items"></tbody></table>' +
      '</body></html>';
    cache.set(name, placeholder);
    return placeholder;
  }

  const key = `${config.s3.templatesPrefix}${name}`;
  const out = await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const html = await streamToString(out.Body);

  if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value);
  cache.set(name, html);
  return html;
}

function invalidate() { cache.clear(); }

module.exports = { fetch, invalidate };
