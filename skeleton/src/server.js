/**
 * server.js — Express bootstrap + SQS consumer start.
 * Wires middleware (raw-body capture → HMAC → sanitize), mounts routes,
 * owns the warm-browser singleton, and handles graceful shutdown.
 */
'use strict';

const express = require('express');
const morgan = require('morgan');
const config = require('./config');
const { sanitizePayload } = require('./middleware/sanitize');
const { verifyHmac } = require('./middleware/hmac');
const healthRoutes = require('./routes/health');
const generateRoutes = require('./routes/generate');
const { startConsumer } = require('./queue/consumer');
const { createBrowserManager } = require('./render/browser');

async function main() {
  const app = express();

  // Capture raw body BEFORE parsing so HMAC can verify the exact bytes Django signed.
  app.use(express.json({
    limit: '5mb',
    verify: (req, buf) => { req.rawBody = buf.toString('utf8'); },
  }));
  app.use(morgan('tiny'));

  // Order matters: authenticate first, then sanitize (so an attacker can't
  // post-process the body to dodge signature checks).
  app.use(verifyHmac);
  app.use(sanitizePayload);

  app.use(healthRoutes);
  app.use(generateRoutes);

  // One warm Chromium per worker process — shared across requests & SQS handler.
  const browser = await createBrowserManager();
  app.locals.browser = browser;

  if (config.sqs.queueUrl) {
    startConsumer(browser);
  } else {
    console.warn('[server] SQS_QUEUE_URL not set — async consumer disabled.');
  }

  const server = app.listen(config.port, () => {
    console.log(`[server] PDF service listening on :${config.port}`);
  });

  const shutdown = async (sig) => {
    console.log(`[server] ${sig} received, shutting down...`);
    server.close();
    await browser.shutdown();
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('[server] Fatal boot error:', err);
  process.exit(1);
});
