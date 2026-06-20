/**
 * hmac.js — HMAC SHA-256 signature verification.
 * Django signs the raw request body with the shared secret; we verify with
 * crypto.timingSafeEqual (constant-time) to prevent timing attacks.
 * Header expected: X-Signature = hex(hmac_sha256(secret, raw_body)).
 */
'use strict';

const crypto = require('crypto');
const config = require('../config');

const HEADER = 'x-signature';
const BYPASS_PATHS = new Set(['/health', '/ready']);

/**
 * Constant-time hex-digest comparison. Returns false on length mismatch
 * (never short-circuits on content).
 * @param {string} received
 * @param {string} expected
 * @returns {boolean}
 */
function safeEqual(received, expected) {
  const a = Buffer.from(received, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

function verifyHmac(req, res, next) {
  if (BYPASS_PATHS.has(req.path)) return next();

  const received = req.get(HEADER);
  if (!received) {
    return res.status(401).json({ error: 'missing_signature' });
  }

  // req.rawBody is captured upstream in server.js via express.json({ verify }).
  // Falling back to JSON.stringify is a degraded-mode safety net only.
  const raw = req.rawBody || JSON.stringify(req.body || {});
  const expected = crypto.createHmac('sha256', config.hmacSecret).update(raw).digest('hex');

  if (!safeEqual(received, expected)) {
    console.warn('[hmac] signature mismatch for %s', req.path);
    return res.status(401).json({ error: 'invalid_signature' });
  }
  next();
}

module.exports = { verifyHmac };
