/**
 * hash.js — Hashing utilities for caching and tamper-evidence.
 *
 *   payloadHash → sha256 of CANONICAL JSON (sorted keys). Cache key.
 *   pdfHash     → sha256 of rendered PDF bytes.
 *
 * Tamper-evidence chain:
 *   PDF bytes → sha256 → embedded in S3 object metadata (x-pdf-sha256)
 *                        AND stored in Postgres pdf_audit row.
 *   A reviewer can re-hash the bytes at any time and compare against either
 *   source to detect tampering. Two sources > one.
 */
'use strict';

const crypto = require('crypto');

/**
 * Deterministic JSON serializer — sort object keys at every depth so
 * {a:1,b:2} and {b:2,a:1} hash identically. Without this, cache hit rate
 * collapses to zero across clients with different serializers.
 * @param {unknown} v
 * @returns {string}
 */
function stableStringify(v) {
  if (typeof v !== 'object' || v === null) return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}

/**
 * Cache key for a payload.
 * @param {unknown} payload
 * @returns {string} hex sha256
 */
function hashPayload(payload) {
  return crypto.createHash('sha256').update(stableStringify(payload)).digest('hex');
}

/**
 * Tamper-evidence anchor — hash of rendered PDF bytes.
 * @param {Buffer} pdfBytes
 * @returns {string} hex sha256
 */
function hashPdfBytes(pdfBytes) {
  return crypto.createHash('sha256').update(pdfBytes).digest('hex');
}

/**
 * Verify a fetched PDF against a stored hash. Used on retrieval paths.
 * @param {Buffer} pdfBytes
 * @param {string} expectedHex
 * @returns {boolean}
 */
function verifyPdf(pdfBytes, expectedHex) {
  return hashPdfBytes(pdfBytes) === expectedHex;
}

module.exports = { hashPayload, hashPdfBytes, verifyPdf };
