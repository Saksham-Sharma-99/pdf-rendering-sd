/**
 * s3.js — Upload rendered PDFs and mint pre-signed GET URLs.
 * Tamper-evidence: pdf_hash is stored both in object Metadata (x-pdf-sha256)
 * AND in the Postgres audit row, so the PDF self-proves its integrity.
 *
 * Tiered lifecycle (Standard → IA → Glacier) is configured on the BUCKET via
 * S3 lifecycle rules, not in code — see ../README.md.
 *
 * Range support: native to S3 GET; the presigner does not need to opt in.
 * Clients send `Range: bytes=...` headers freely against the signed URL.
 */
'use strict';

const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const config = require('../config');

const s3Client = new S3Client({ region: config.region });
const bucket = config.s3.bucket || null;

const PRESIGN_TTL_SECONDS = 60 * 60 * 24; // 24h

/**
 * Date-partitioned key. Partition prefix keeps S3 listing scalable across time.
 * @param {string} payloadHash
 */
function makeKey(payloadHash) {
  const d = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  return `renders/${d}/${payloadHash}.pdf`;
}

/**
 * Upload PDF bytes; pdf_hash goes into object metadata.
 * @param {string} key
 * @param {Buffer} pdfBytes
 * @param {string} pdfHash hex sha256
 */
async function upload(key, pdfBytes, pdfHash) {
  if (!bucket) {
    console.warn('[s3] no bucket configured — skipping upload for', key);
    return;
  }
  await s3Client.send(new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    Body: pdfBytes,
    ContentType: 'application/pdf',
    Metadata: { 'x-pdf-sha256': pdfHash },
  }));
}

/**
 * Mint a pre-signed GET URL valid for PRESIGN_TTL_SECONDS.
 * @param {string} key
 * @returns {Promise<string>}
 */
async function presignGet(key) {
  if (!bucket) return `mock://s3/${key}`;
  return getSignedUrl(
    s3Client,
    new GetObjectCommand({ Bucket: bucket, Key: key }),
    { expiresIn: PRESIGN_TTL_SECONDS },
  );
}

module.exports = { s3Client, bucket, makeKey, upload, presignGet };
