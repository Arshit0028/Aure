export function fileProblem(file) {
  if (!/\.(pdf|xlsx|xls|csv)$/i.test(file.name)) return 'Choose a PDF, Excel (.xlsx or .xls) or CSV annexure.';
  if (!file.size) return 'This file is empty. Save a complete copy and retry.';
  if (file.size > 5 * 1024 * 1024) return 'The annexure exceeds 5 MB. Compress it or export the complete schedule as Excel or CSV.';
  return '';
}

// Replace only fields that were filled from the previous source and left untouched.
export function mergeHeader(header, previous, incoming) {
  const next = { ...header };
  for (const key of Object.keys(header)) {
    if (!header[key] || header[key] === previous[key]) next[key] = incoming[key] || '';
  }
  return next;
}

// Match the server's decimal multiplication before comparing printed paise.
export function linePaise(quantity, rate) {
  const q = Number(quantity), r = Number(rate);
  if (![q,r].every(x => Number.isFinite(x) && x >= 0 && x <= 1e9)) return NaN;
  const scaled = (x, digits) => globalThis.BigInt(x.toFixed(digits).replace('.', ''));
  return Number((scaled(q,6)*scaled(r,12)+5000000000000000n)/10000000000000000n);
}
