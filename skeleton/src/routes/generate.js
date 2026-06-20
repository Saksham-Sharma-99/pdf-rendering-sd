/**
 * generate.js — Public API surface for PDF generation.
 *   POST /generate-sync   synchronous single-doc render (cache → render → S3 → audit)
 *   POST /generate-bulk   enqueue N jobs to SQS, return batch id + job ids
 *   GET  /jobs/:id        status of an async job (polling-friendly JSON)
 *   GET  /jobs/:id/events SSE stream of progress events (?poll=1 → latest snapshot)
 */
'use strict';

const express = require('express');
const crypto = require('crypto');
const cache = require('../cache/redis');
const audit = require('../audit/postgres');
const s3 = require('../storage/s3');
const templates = require('../render/templates');
const { renderPdf } = require('../render/puppeteer');
const { hashPayload, hashPdfBytes } = require('../util/hash');
const { broadcast, register, snapshot } = require('../progress/sse');
const { enqueue, getJob } = require('../queue/consumer');

const router = express.Router();

router.post('/generate-sync', async (req, res, next) => {
  try {
    const payload = req.body;
    const payloadHash = hashPayload(payload);

    // Cache hit → skip render entirely, mint a fresh presigned URL.
    const cachedKey = await cache.get(payloadHash);
    if (cachedKey) {
      return res.json({ source: 'cache', key: cachedKey, url: await s3.presignGet(cachedKey) });
    }

    await audit.ingest({ payloadHash, kind: 'sync' });
    broadcast(payloadHash, { stage: 'render_start' });

    const templateHtml = await templates.fetch('default.html');
    const pdfBuffer = await renderPdf(req.app.locals.browser, payload, templateHtml);
    const pdfHash = hashPdfBytes(pdfBuffer);
    const key = s3.makeKey(payloadHash);

    await s3.upload(key, pdfBuffer, pdfHash);
    await cache.set(payloadHash, key);
    await audit.result({ payloadHash, key, pdfHash, kind: 'sync', status: 'ok' });
    broadcast(payloadHash, { stage: 'done', key });

    res.json({ source: 'render', key, pdfHash, url: await s3.presignGet(key) });
  } catch (err) {
    console.error('[generate-sync]', err);
    next(err);
  }
});

router.post('/generate-bulk', async (req, res, next) => {
  try {
    const docs = Array.isArray(req.body?.docs) ? req.body.docs : [];
    if (!docs.length) return res.status(400).json({ error: 'no_docs' });

    const batchId = crypto.randomUUID();
    const enqueued = [];
    for (const doc of docs) {
      const jobId = crypto.randomUUID();
      const payloadHash = hashPayload(doc);
      await enqueue({ jobId, batchId, payloadHash, payload: doc });
      enqueued.push({ jobId, payloadHash });
    }
    res.status(202).json({ batchId, enqueued: enqueued.length, jobs: enqueued });
  } catch (err) {
    console.error('[generate-bulk]', err);
    next(err);
  }
});

router.get('/jobs/:id', async (req, res, next) => {
  try {
    const job = await getJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'not_found' });
    res.json(job);
  } catch (err) { next(err); }
});

router.get('/jobs/:id/events', async (req, res, next) => {
  try {
    // Polling fallback: clients that can't hold an SSE connection (e.g. behind
    // a buffering proxy without X-Accel-Buffering support) hit ?poll=1 instead.
    if (req.query.poll === '1') {
      return res.json({ snapshot: snapshot(req.params.id) });
    }
    await register(req.params.id, res);
  } catch (err) { next(err); }
});

module.exports = router;
