/**
 * sanitize.js — Data-only enforcement at ingress.
 * Recursively strips HTML tags (<[^>]*>) from every string field of req.body
 * BEFORE any downstream processing. Prevents template-injection via payload
 * strings (a malicious customer name like <script>...> can never reach Puppeteer).
 */
'use strict';

const HTML_TAG_RE = /<[^>]*>/g;

/**
 * Recursive HTML stripper. Walks arrays + plain objects; leaves non-strings alone.
 * @param {unknown} v
 * @returns {unknown}
 */
function stripHtml(v) {
  if (typeof v === 'string') return v.replace(HTML_TAG_RE, '');
  if (Array.isArray(v)) return v.map(stripHtml);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, val]) => [k, stripHtml(val)]));
  }
  return v;
}

/** Express middleware — runs on every request body after HMAC verification. */
function sanitizePayload(req, res, next) {
  try {
    if (req.body && typeof req.body === 'object') {
      req.body = stripHtml(req.body);
    }
    next();
  } catch (err) {
    console.error('[sanitize] failure', err);
    res.status(400).json({ error: 'invalid_payload' });
  }
}

module.exports = { sanitizePayload, stripHtml };
