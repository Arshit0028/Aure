import { cacheHit, sharedRead, measureRead } from '../../services/pdfActivity.js';

// A package can contain eight documents. Keep a small, process-local LRU of
// complete extractions so rereading A + B does not evict B as soon as A loads.
// Only extracted text and cells are reusable. Every draft and inspection
// receipt is built again after permission, plant and source validation.
// A multi-file inspection can itself take more than three minutes. Give a reviewer
// time to check the original and retry without paying for OCR on the first file again.
// Keep the existing hard memory limit and fixed expiry, even on repeated hits.
export function pdfReader(extract, ttl = 15 * 60_000, { maxEntries = 8, maxBytes = 4 * 1024 * 1024 } = {}) {
  const pending = new Map();
  const cache = new Map();
  let bytes = 0;
  function evict(key) {
    const entry = cache.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    bytes -= entry.size;
    cache.delete(key);
  }

  function retain(key, result) {
    if (ttl <= 0 || maxEntries < 1 || !result.sheets?.length || result.busy) return;
    const json = JSON.stringify(result);
    const size = Buffer.byteLength(json);
    if (size > maxBytes) return;
    while (cache.size >= maxEntries || bytes + size > maxBytes) evict(cache.keys().next().value);
    const timer = setTimeout(() => evict(key), ttl);
    timer.unref();
    cache.set(key, { json, size, expires: Date.now() + ttl, timer });
    bytes += size;
  }

  return async (buffer, plant, hash) => {
    if (!plant || !hash) return measureRead(extract, buffer);
    const key = JSON.stringify([String(plant), hash, process.env.PROJECT_PDF_ENGINE]);
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) {
      cache.delete(key);
      cache.set(key, hit);
      cacheHit();
      return JSON.parse(hit.json);
    }
    if (hit) evict(key);
    if (!pending.has(key)) {
      const read = measureRead(extract, buffer).then(result => {
        retain(key, result);
        return result;
      }).finally(() => pending.delete(key));
      pending.set(key, read);
    } else sharedRead();
    return structuredClone(await pending.get(key));
  };
}
