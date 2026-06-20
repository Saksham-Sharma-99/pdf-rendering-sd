/**
 * health.js — Liveness & readiness probes for k8s/ELB.
 *   GET /health = process is alive (always 200 if route reachable)
 *   GET /ready  = dependencies reachable (best-effort; 503 if any down)
 */
'use strict';

const express = require('express');
const redis = require('../cache/redis');
const pg = require('../audit/postgres');

const router = express.Router();

router.get('/health', (_req, res) => {
  res.json({ status: 'ok', uptime: process.uptime() });
});

router.get('/ready', async (_req, res) => {
  const checks = {};
  try { checks.redis = await redis.ping(); } catch { checks.redis = 'down'; }
  try { checks.postgres = await pg.ping(); } catch { checks.postgres = 'down'; }
  const allOk = Object.values(checks).every((v) => v === 'ok' || v === 'disabled');
  res.status(allOk ? 200 : 503).json({ status: allOk ? 'ready' : 'degraded', checks });
});

module.exports = router;
