/**
 * sse.js — Server-Sent Events registry for job progress.
 *
 * Two-tier delivery:
 *   - Primary: SSE stream at GET /jobs/:id/events. We keep a Map of
 *     jobId -> Set<Response>; broadcast() writes an `event: progress` frame
 *     to each attached client. Late joiners get history replayed.
 *   - Fallback: ?poll=1 hits snapshot(jobId) for clients that can't hold
 *     a stream (buffering proxies, aggressive LB timeouts).
 *
 * History is capped to HISTORY_CAP events per job to bound memory.
 */
'use strict';

const subscribers = new Map();
const history = new Map();
const HISTORY_CAP = 50;

/**
 * Attach a new SSE client to a job's stream.
 * @param {string} jobId
 * @param {import('express').Response} res
 */
async function register(jobId, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // disable nginx buffering when behind a proxy
  });
  res.write(': connected\n\n');

  const set = subscribers.get(jobId) || new Set();
  set.add(res);
  subscribers.set(jobId, set);

  // Replay history so a late joiner sees prior events.
  for (const evt of history.get(jobId) || []) {
    res.write(`event: progress\ndata: ${JSON.stringify(evt)}\n\n`);
  }

  // Clean up on client disconnect — never leak a Response.
  res.on('close', () => {
    set.delete(res);
    if (set.size === 0) subscribers.delete(jobId);
  });
}

/**
 * Push an event to all subscribers of a job and append to history.
 * @param {string} jobId
 * @param {object} evt
 */
function broadcast(jobId, evt) {
  const stamped = { ...evt, ts: Date.now() };
  const hist = history.get(jobId) || [];
  hist.push(stamped);
  if (hist.length > HISTORY_CAP) hist.shift();
  history.set(jobId, hist);

  const set = subscribers.get(jobId);
  if (!set) return;
  const frame = `event: progress\ndata: ${JSON.stringify(stamped)}\n\n`;
  for (const res of set) {
    try { res.write(frame); } catch { /* client gone — close handler will reap */ }
  }
}

function snapshot(jobId) {
  return history.get(jobId) || [];
}

module.exports = { register, broadcast, snapshot };
