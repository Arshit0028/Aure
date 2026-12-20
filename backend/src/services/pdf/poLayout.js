import { createHash } from 'node:crypto';
import { renderCommercialDocument } from './commercialDocument.js';

// Inputs come from a freshly authorized PO and its freshly resolved profile.
// Include every printable value, including populated master data and artwork.
// A change to the counter, audit trail or last download time is not a revision.
function layoutKey(lh, spec, orderId) {
  const { logo, signature, stamp, ...profile } = lh;
  const hash = createHash('sha256');
  hash.update(JSON.stringify([String(orderId), profile, spec, process.env.PDF_BRAND, process.env.PDF_WATERMARK]));
  for (const image of [logo, signature, stamp]) {
    hash.update(':' + (image?.length ?? -1) + ':');
    if (image) hash.update(image);
  }
  return hash.digest('hex');
}

function copyLayout(buffer) {
  const copy = Buffer.from(buffer);
  Object.defineProperty(copy, 'pageCount', { value: buffer.pageCount });
  return copy;
}

// Process-local, bounded and short-lived. Only the unissued page layout is
// reusable. Each request still goes through protection, registration and audit.
export function createPoRenderer({
  render = renderCommercialDocument, ttlMs = 180_000, maxBytes = 8 * 1024 * 1024, maxEntries = 32,
} = {}) {
  const layouts = new Map();
  const pending = new Map();
  let bytes = 0;
  function evict(key) {
    const entry = layouts.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    bytes -= entry.buffer.length;
    layouts.delete(key);
  }

  return async function renderPoLayout(lh, spec, orderId) {
    if (!orderId || !lh.plant?._id || process.env.PO_LAYOUT_CACHE === 'off') return render(lh, spec);
    const key = layoutKey(lh, spec, orderId);
    const hit = layouts.get(key);
    if (hit) {
      layouts.delete(key);
      layouts.set(key, hit);
      return copyLayout(hit.buffer);
    }
    if (pending.has(key)) return copyLayout(await pending.get(key));
    // PDFKit adjusts the accent and logo on its own working letterhead.
    const task = render({ ...lh, settings: { ...lh.settings } }, spec);
    pending.set(key, task);
    try {
      const buffer = await task;
      if (buffer.length > maxBytes || !buffer.length || maxEntries < 1) return buffer;
      while (bytes + buffer.length > maxBytes || layouts.size >= maxEntries) evict(layouts.keys().next().value);
      const timer = setTimeout(() => evict(key), ttlMs);
      timer.unref();
      layouts.set(key, { buffer, timer });
      bytes += buffer.length;
      return copyLayout(buffer);
    } finally {
      pending.delete(key);
    }
  };
}

export const renderPoLayout = createPoRenderer();
