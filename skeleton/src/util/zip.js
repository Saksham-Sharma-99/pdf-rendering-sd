/**
 * zip.js — Build a zip of successful PDFs for bulk downloads.
 *
 * Best-effort semantics: if some renders in a batch failed, we STILL zip
 * whatever succeeded and include a `_failures.tsv` manifest listing what
 * didn't make it and why. Caller decides whether partial is acceptable.
 *
 * Streams via archiver — never buffers the whole zip in memory.
 */
'use strict';

const archiver = require('archiver');

/**
 * @param {import('stream').Writable} output  Express res or any Writable
 * @param {Array<{key:string, bytes:Buffer}>} successes
 * @param {Array<{key:string, reason:string}>} [failures]
 * @returns {Promise<void>} resolves when archive is finalized
 */
function zipResults(output, successes, failures = []) {
  return new Promise((resolve, reject) => {
    const archive = archiver('zip', { zlib: { level: 6 } });
    output.on('close', resolve);
    archive.on('warning', (w) => console.warn('[zip]', w.message));
    archive.on('error', reject);
    archive.pipe(output);

    for (const { key, bytes } of successes) {
      const name = key.endsWith('.pdf') ? key : `${key}.pdf`;
      archive.append(bytes, { name });
    }

    if (failures.length) {
      const manifest = failures.map((f) => `${f.key}\t${f.reason}`).join('\n');
      archive.append(manifest, { name: '_failures.tsv' });
    }

    archive.finalize();
  });
}

module.exports = { zipResults };
