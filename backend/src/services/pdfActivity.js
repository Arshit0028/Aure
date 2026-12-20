// Per-process counters only. Never retain files, hashes, plant IDs or text.
let running = 0;
let samples;
export function resetPdfActivity() {
  samples = { reads: 0, cacheHits: 0, shared: 0, busy: 0, incomplete: 0, totalMs: 0 };
}
resetPdfActivity();
export function pdfActivity() { return { ...samples, running }; }
export function cacheHit() { samples.cacheHits++; }
export function sharedRead() { samples.shared++; }

export async function measureRead(extract, buffer) {
  const started = Date.now();
  const current = samples;
  running++;
  current.reads++;
  try {
    const result = await extract(buffer);
    if (result.busy) current.busy++;
    else if (!result.sheets?.length) current.incomplete++;
    return result;
  } catch (error) {
    current.incomplete++;
    throw error;
  } finally {
    current.totalMs += Math.max(0, Date.now() - started);
    running--;
  }
}
