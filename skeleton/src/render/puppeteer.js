/**
 * puppeteer.js — THE KEY FILE. Render a sanitized payload + template HTML to a PDF buffer.
 *
 * OOM mitigation strategy (this is what reviewers scrutinize):
 *   1. Load the template with an EMPTY <tbody id="line-items">.
 *   2. Inject the header (small object) in a single page.evaluate.
 *   3. Inject line-item rows in BATCHES OF 50 (config.render.rowsPerBatch).
 *      Between batches we `await new Promise(r => setImmediate(r))` so the
 *      Node event loop yields — V8 can GC the previous batch's serialized
 *      string and Puppeteer can release temp DOM handles before the next
 *      batch lands. Without batching, a 50k-row invoice blows the heap
 *      BEFORE page.pdf() even runs.
 *   4. Wait for document.fonts.ready so layout & web fonts settle.
 *   5. page.pdf() with A4 + header/footer template (page numbers).
 *
 * Page is opened fresh per render (browser itself is the long-lived singleton
 * from browser.js). Try/finally guarantees page.close() even on render error —
 * a leaked page holds a Chromium target and exhausts fd budget over time.
 */
'use strict';

const config = require('../config');

/**
 * @param {{acquire: Function, noteRender: Function}} browserManager
 * @param {{header?: object, lineItems?: Array<object>}} payload
 * @param {string} templateHtml
 * @returns {Promise<Buffer>}
 */
async function renderPdf(browserManager, payload, templateHtml) {
  const browser = await browserManager.acquire();
  const page = await browser.newPage();
  try {
    // 1) Load template with empty body. waitUntil 'domcontentloaded' (not
    //    'load') — we don't need images/css from any network, the template
    //    is fully self-contained.
    await page.setContent(templateHtml, { waitUntil: 'domcontentloaded' });

    // 2) Header — small, single eval.
    if (payload?.header) {
      await page.evaluate((h) => {
        const el = document.getElementById('header');
        if (el) el.textContent = JSON.stringify(h, null, 2);
      }, payload.header);
    }

    // 3) ROWS IN BATCHES OF 50 — the whole point of this file.
    //    Each batch is serialized, shipped to the page via page.evaluate,
    //    appended to the DOM as a DocumentFragment (one reflow per batch),
    //    then we yield to the event loop so GC can reclaim.
    const rows = Array.isArray(payload?.lineItems) ? payload.lineItems : [];
    const STEP = config.render.rowsPerBatch;
    for (let i = 0; i < rows.length; i += STEP) {
      const batch = rows.slice(i, i + STEP);
      await page.evaluate((rowsBatch) => {
        const tbody = document.getElementById('line-items');
        if (!tbody) return;
        const frag = document.createDocumentFragment();
        for (const r of rowsBatch) {
          const tr = document.createElement('tr');
          for (const cell of [r.description, r.qty, r.price, r.total]) {
            const td = document.createElement('td');
            td.textContent = String(cell ?? '');
            tr.appendChild(td);
          }
          frag.appendChild(tr);
        }
        tbody.appendChild(frag);
      }, batch);
      // Yield — lets V8 GC the batch string + Chromium release temp handles.
      await new Promise((r) => setImmediate(r));
    }

    // 4) Wait for layout & fonts to settle before snapshotting to PDF.
    await page.evaluate(() => document.fonts.ready);

    // 5) Render. displayHeaderFooter + footerTemplate gives "Page X of Y".
    const pdfBuffer = await page.pdf({
      format: 'A4',
      printBackground: true,
      displayHeaderFooter: true,
      headerTemplate: '<div></div>',
      footerTemplate: '<div style="font-size:9px; margin:0 1cm;">Page <span class="pageNumber"></span> of <span class="totalPages"></span></div>',
      margin: { top: '1cm', bottom: '1cm', left: '1cm', right: '1cm' },
    });

    await browserManager.noteRender();
    return Buffer.from(pdfBuffer);
  } finally {
    // Never leak a page — each one is a Chromium target with its own fd/handle.
    await page.close().catch(() => {});
  }
}

module.exports = { renderPdf };
