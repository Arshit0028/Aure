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

// Each comparison row retains its own price. Stock is still held in one unit per item.
export function comparisonUnitProblems(lines = []) {
  const first = new Map();
  const errors = [];
  lines.forEach((line, index) => {
    const item = String(line.item?._id ?? line.item ?? '');
    if (!item) return;
    const unit = cleanHeading(line.uom).toUpperCase();
    const prior = first.get(item);
    if (!prior) first.set(item, { unit, row: index + 1 });
    else if (prior.unit !== unit)
      errors.push(`Rows ${prior.row} and ${index + 1} use different units for the same item. Check the unit and Item Master link.`);
  });
  return errors;
}
