/**
 * consumer.js — sqs-consumer wiring for async bulk jobs.
 *
 * Message shape (JSON): { jobId, batchId, payloadHash, payload, attempts }
 *
 * Retry / DLQ semantics:
 *   SQS drives redelivery via VisibilityTimeout. We track `attempts` in the
 *   message body and short-circuit at MAX_ATTEMPTS=3. Past that, we re-throw
 *   so sqs-consumer does NOT delete the message; SQS then ages it out into
 *   the configured dead-letter queue (DLQ — set via the source queue's
 *   redrive policy: maxReceiveCount = MAX_ATTEMPTS). Operators drain the DLQ
 *   manually, fix the underlying cause, and re-drive.
 *
 * Job state here is an in-memory Map — illustrative only. Production moves
 * this to Postgres (another append-only table) or Redis HGETALL.
 */
'use strict';

const { Consumer } = require('sqs-consumer');
const { SQSClient } = require('@aws-sdk/client-sqs');
const config = require('../config');
const cache = require('../cache/redis');
const audit = require('../audit/postgres');
const s3 = require('../storage/s3');
const templates = require('../render/templates');
const { renderPdf } = require('../render/puppeteer');
const { hashPdfBytes } = require('../util/hash');
const { broadcast } = require('../progress/sse');

const MAX_ATTEMPTS = 3;

const jobs = new Map();
function setJob(id, patch) { jobs.set(id, { ...jobs.get(id), ...patch }); }
function getJob(id) { return jobs.get(id) || null; }

function createHandler(browser) {
  return async ({ Body }) => {
    const msg = JSON.parse(Body);
    const { jobId, batchId, payloadHash, payload, attempts = 0 } = msg;
    setJob(jobId, { batchId, payloadHash, status: 'processing', attempts });

    try {
      const cachedKey = await cache.get(payloadHash);
      if (cachedKey) {
        setJob(jobId, { status: 'done', key: cachedKey, source: 'cache' });
        broadcast(jobId, { stage: 'done', key: cachedKey });
        return;
      }

      broadcast(jobId, { stage: 'render_start' });
      const templateHtml = await templates.fetch('default.html');
      const pdfBuffer = await renderPdf(browser, payload, templateHtml);
      const pdfHash = hashPdfBytes(pdfBuffer);
      const key = s3.makeKey(payloadHash);

      await s3.upload(key, pdfBuffer, pdfHash);
      await cache.set(payloadHash, key);
      await audit.result({ payloadHash, key, pdfHash, kind: 'async', status: 'ok' });

      setJob(jobId, { status: 'done', key, pdfHash });
      broadcast(jobId, { stage: 'done', key });
    } catch (err) {
      const next = attempts + 1;
      console.error('[consumer] job %s failed (attempt %d/%d):',
        jobId, next, MAX_ATTEMPTS, err.message);

      setJob(jobId, {
        status: next >= MAX_ATTEMPTS ? 'dead' : 'retrying',
        attempts: next,
        error: err.message,
      });
      broadcast(jobId, { stage: 'error', attempt: next, error: err.message });

      if (next >= MAX_ATTEMPTS) {
        await audit.result({
          payloadHash, key: null, pdfHash: null, kind: 'async',
          status: 'dead', error: err.message,
        }).catch(() => {});
      }
      // Re-throw → sqs-consumer skips delete → message returns to queue and,
      // after maxReceiveCount, lands in the DLQ.
      throw err;
    }
  };
}

function startConsumer(browser) {
  if (!config.sqs.queueUrl) return;
  const consumer = Consumer.create({
    queueUrl: config.sqs.queueUrl,
    region: config.region,
    handleMessage: createHandler(browser),
    sqs: new SQSClient({ region: config.region }),
  });
  consumer.on('error', (err) => console.error('[consumer] error', err.message));
  consumer.on('processing_error', (err) => console.error('[consumer] processing_error', err.message));
  consumer.start();
  console.log('[consumer] SQS consumer started:', config.sqs.queueUrl);
}

/**
 * Enqueue a job. STUB for local dev — production wires this to SendMessageCommand.
 * Real impl:
 *   const sqs = new SQSClient({ region });
 *   await sqs.send(new SendMessageCommand({
 *     QueueUrl: config.sqs.queueUrl,
 *     MessageBody: JSON.stringify(job),
 *   }));
 */
async function enqueue(job) {
  setJob(job.jobId, { status: 'queued', batchId: job.batchId });
  console.log('[consumer] enqueue (stub)', job.jobId);
}

module.exports = { startConsumer, enqueue, getJob };
