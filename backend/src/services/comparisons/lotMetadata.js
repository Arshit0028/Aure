// These are headings and printed names only; never an approval or a priced row.
export const MAX_LOT_LENGTH = 160;
export const MAX_APPROVERS = 30;
export const MAX_APPROVER_LENGTH = 120;
export const cleanHeading = (value) => String(value ?? '').replace(/[\u0000-\u001f\u202a-\u202e]/g, ' ').replace(/\s+/g, ' ').trim();
export const lotHeadingOf = (value) => cleanHeading(value).slice(0, MAX_LOT_LENGTH);
export function approverNames(value) {
  const parts = Array.isArray(value) ? value : String(value ?? '').split(/[;\n,]+/);
  const seen = new Set();
  return parts.map(v => cleanHeading(v).replace(/^\(\s*|\s*\)$/g, '')).filter(v => {
    const key = v.toLowerCase();
    if (!v || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function lotGroups(lines = []) {
  const groups = new Map();
  lines.forEach((line, index) => {
    const heading = lotHeadingOf(line.lotHeading);
    const key = heading.toLowerCase();
    if (!groups.has(key)) groups.set(key, { heading, rows: [] });
    groups.get(key).rows.push({ line, index });
  });
  return [...groups.values()];
}

// Existing PO invariant: one stock/receipt line per item. Never merge across
// different lots (or units) and thereby lose their contractual headings.
export function duplicateLotProblems(lines = [], vendor) {
  const byItem = new Map();
  const errors = [];
  for (const l of lines) {
    const item = String(l.item?._id ?? l.item ?? '');
    if (!item) continue;
    const lot = lotHeadingOf(l.lotHeading).toLowerCase();
    const rate = (l.quotes || []).find(q => q.vendor === vendor)?.rate;
    const previous = byItem.get(item);
    if (previous) {
      const name = l.itemName || l.description || item;
      if (previous.lot !== lot) errors.push(`"${name}" belongs to multiple lots — consolidate it under one lot before ordering (one PO line per item).`);
      else if (Number(previous.rate) !== Number(rate)) errors.push(`"${name}" is on two lines at different rates — make it one line before ordering.`);
      else if (previous.uom !== cleanHeading(l.uom).toUpperCase()) errors.push(`"${name}" is on two lines with different units — reconcile the unit before ordering.`);
    } else byItem.set(item, { lot, rate, uom: cleanHeading(l.uom).toUpperCase() });
  }
  return [...new Set(errors)];
}
