/**
 * postgres.js — Append-only audit log via `pg`.
 *
 * Schema (illustrative — NOT auto-migrated; reviewer should run this once):
 *
 *   CREATE TABLE pdf_audit (
 *     id            BIGSERIAL PRIMARY KEY,
 *     payload_hash  CHAR(64)   NOT NULL,
 *     kind          TEXT       NOT NULL,          -- 'sync' | 'async'
 *     stage         TEXT       NOT NULL,          -- 'ingest' | 'result'
 *     s3_key        TEXT,
 *     pdf_hash      CHAR(64),                     -- tamper-evidence anchor
 *     status        TEXT,                          -- 'ok' | 'dead' | 'error'
 *     error         TEXT,
 *     created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
 *   );
 *   CREATE INDEX ON pdf_audit (payload_hash);
 *
 * Writes are append-only — no UPDATE, no DELETE. Tamper-evidence relies on this.
 */
'use strict';

const { Pool } = require('pg');
const config = require('../config');

let pool = null;

function getPool() {
  if (!pool && config.postgres.connectionString) {
    pool = new Pool({ connectionString: config.postgres.connectionString });
    pool.on('error', (e) => console.error('[pg] idle client error', e.message));
  }
  return pool;
}

/**
 * Log the moment a payload enters the system (pre-render).
 * @param {{payloadHash:string, kind?:string}} args
 */
async function ingest({ payloadHash, kind = 'sync' }) {
  const p = getPool();
  if (!p) { console.warn('[pg] no DATABASE_URL — skipping ingest'); return; }
  await p.query(
    'INSERT INTO pdf_audit (payload_hash, kind, stage) VALUES ($1, $2, $3)',
    [payloadHash, kind, 'ingest'],
  );
}

/**
 * Log the final result (success or terminal failure).
 * @param {{payloadHash:string, kind:string, key:string|null, pdfHash:string|null, status:string, error?:string}} args
 */
async function result({ payloadHash, kind, key, pdfHash, status, error }) {
  const p = getPool();
  if (!p) { console.warn('[pg] no DATABASE_URL — skipping result'); return; }
  await p.query(
    `INSERT INTO pdf_audit (payload_hash, kind, stage, s3_key, pdf_hash, status, error)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [payloadHash, kind, 'result', key, pdfHash, status, error || null],
  );
}

async function ping() {
  const p = getPool();
  if (!p) return 'disabled';
  await p.query('SELECT 1');
  return 'ok';
}

module.exports = { ingest, result, ping };
