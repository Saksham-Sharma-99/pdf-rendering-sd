/**
 * config.js — Centralized environment loader.
 * Reads .env, validates required vars, exports a frozen config object.
 * Missing optional infra (Redis/PG/SQS/S3) → service boots in degraded mode;
 * the relevant subsystem becomes a no-op (see README "What's mocked").
 */
'use strict';

require('dotenv').config();

const required = ['HMAC_SECRET'];
const missing = required.filter((k) => !process.env[k]);
if (missing.length) {
  console.warn(`[config] Missing required env: ${missing.join(', ')}. Set in .env.`);
}

const config = {
  port: parseInt(process.env.PORT || '3000', 10),
  region: process.env.AWS_REGION || 'ap-south-1',

  redis: {
    url: process.env.REDIS_URL || null, // null = disabled
    cacheTtlSeconds: 24 * 60 * 60,
  },
  postgres: {
    connectionString: process.env.DATABASE_URL || null,
  },
  sqs: {
    queueUrl: process.env.SQS_QUEUE_URL || null,
  },
  s3: {
    bucket: process.env.S3_BUCKET || null,
    templatesPrefix: process.env.S3_TEMPLATES_PREFIX || 'templates/',
  },

  // Shared with Django signer. Falls back to insecure dev secret if unset.
  hmacSecret: process.env.HMAC_SECRET || 'dev-insecure-secret',

  render: {
    recycleAfter: 50,        // recycle Chromium after N renders (fd/handle leak guard)
    rowsPerBatch: 50,        // OOM-safe DOM injection batch size (KEY)
    heapGuardFraction: 0.8,  // restart browser if heapUsed > 0.8 * js-flags limit
    heapLimitMb: 1536,       // matches --js-flags=--max-old-space-size=1536
  },
};

module.exports = Object.freeze(config);
