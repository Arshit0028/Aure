// Explicit deployment setting; disabled by default and fail closed on malformed input.
// A timezone-bearing timestamp is required; expiry is exclusive and evaluated on every read.
export function parallelDesignWindow(value, now = Date.now()) {
  const input = String(value || '').trim();
  const valid = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?(?:Z|[+-]\d{2}:\d{2})$/.test(input);
  const [year, month, day] = input.slice(0,10).split('-').map(Number);
  const days = month >= 1 && month <= 12 ? new Date(Date.UTC(year, month, 0)).getUTCDate() : 0;
  const expiry = valid && day >= 1 && day <= days ? Date.parse(input) : NaN;
  return { parallelDesignActive: Number.isFinite(expiry) && now < expiry, parallelDesignUntil: Number.isFinite(expiry) ? new Date(expiry).toISOString() : null };
}
