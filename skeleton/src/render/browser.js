/**
 * browser.js — Singleton Puppeteer browser; one warm Chromium per worker process.
 * Lifecycle: lazily launch on first render, recycle after N renders
 *            (fd/handle leak guard), force-recycle on heap pressure,
 *            close cleanly on process exit. Pre-loaded template page omitted
 *            from this skeleton for clarity — real impl warms a blank page.
 */
'use strict';

const puppeteer = require('puppeteer');
const config = require('../config');

// Aggressive Chrome flags for containerized single-purpose rendering.
const CHROME_FLAGS = [
  '--no-sandbox',                     // required when running as non-root in containers
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',          // use /tmp not /dev/shm (avoid exhaustion)
  '--disable-gpu',
  '--single-process',                 // we manage lifecycle ourselves; save fds
  '--js-flags=--max-old-space-size=1536',  // cap V8 heap (must match config.render.heapLimitMb)
];

async function launch() {
  return puppeteer.launch({ headless: 'new', args: CHROME_FLAGS });
}

function createBrowserManager() {
  let browser = null;
  let renderCount = 0;

  async function ensure() {
    if (!browser || !browser.connected) {
      browser = await launch();
      renderCount = 0;
      console.log('[browser] launched new Chromium');
    }
    return browser;
  }

  async function acquire() {
    // Heap watchdog: if V8 heap crosses heapGuardFraction of the js-flags cap,
    // the next acquire recycles the browser. Prevents OOM-kills on runaway payloads.
    const used = process.memoryUsage().heapUsed;
    const limit = config.render.heapLimitMb * 1024 * 1024;
    if (used > config.render.heapGuardFraction * limit) {
      console.warn('[browser] heap pressure (%d MB) — recycling', Math.round(used / 1048576));
      await recycle();
    }
    return ensure();
  }

  async function noteRender() {
    renderCount += 1;
    if (renderCount >= config.render.recycleAfter) {
      console.log('[browser] recycle threshold reached (%d renders)', renderCount);
      await recycle();
    }
  }

  async function recycle() {
    if (!browser) return;
    try { await browser.close(); } catch { /* already gone */ }
    browser = null;
  }

  async function shutdown() {
    if (!browser) return;
    try { await browser.close(); } catch { /* ignore */ }
    browser = null;
    console.log('[browser] closed');
  }

  return { acquire, noteRender, recycle, shutdown };
}

module.exports = { createBrowserManager };
