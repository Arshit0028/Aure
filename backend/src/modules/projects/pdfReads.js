import { cacheHit, sharedRead, measureRead } from '../../services/pdfActivity.js';
// Cache only extracted text and cells. The caller still validates the upload,
// constructs a fresh draft and signs a new inspection for the current plant.
export function pdfReader(extract, ttl = 180000) {
  const pending = new Map();
  let last, timer;
  return async (buffer, plant, hash) => {
    if (!plant || !hash) return measureRead(extract, buffer);
    const key = JSON.stringify([String(plant), hash, process.env.PROJECT_PDF_ENGINE]);
    if (last?.key === key && last.expires > Date.now()) { cacheHit(); return JSON.parse(last.json); }
    if (!pending.has(key)) {
      const read = measureRead(extract, buffer).then(result => {
        if (result.sheets?.length) {
          const json = JSON.stringify(result);
          if (Buffer.byteLength(json) <= 4 * 1024 * 1024) {
            clearTimeout(timer);
            last = { key, json, expires: Date.now() + ttl };
            timer = setTimeout(() => { last = undefined; }, ttl);
            timer.unref();
          }
        }
        return result;
      }).finally(() => pending.delete(key));
      pending.set(key, read);
    } else sharedRead();
    return structuredClone(await pending.get(key));
  };
}
