// Explicit deployment setting; disabled by default and fail closed on malformed input.
// A timezone-bearing timestamp is required; expiry is exclusive and evaluated on every read.
export function parallelDesignWindow(value, now = Date.now()) {
  const input = String(value || '').trim();
  const valid = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?(?:Z|[+-]\d{2}:\d{2})$/.test(input);
  const expiry = valid ? Date.parse(input) : NaN;
  return { parallelDesignActive: Number.isFinite(expiry) && now < expiry, parallelDesignUntil: Number.isFinite(expiry) ? new Date(expiry).toISOString() : null };
}
