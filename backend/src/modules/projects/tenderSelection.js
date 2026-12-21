// Filename hints let a user split an obvious mixed upload before slow OCR.
// Recheck the printed tender references before combining or sending any excerpts.
function tenderReference({ name, result }) {
  const printed = String(result?.metadata?.tenderNo || '').trim().toUpperCase();
  const match = name.match(/\bSSD[\s_-]+(\d{2,8})\b/i);
  return printed || (match ? 'SSD-' + match[1] : '');
}

export function splitTenders(parts) {
  const refs = parts.map(tenderReference);
  // Treat an abbreviated SSD filename as the full printed reference only
  // when the year is unambiguous. Never merge different tender years.
  const distinct = [...new Set(refs.filter(Boolean))];
  const groups = new Map();
  const unassigned = [];
  refs.forEach((ref, index) => {
    if (!ref) return unassigned.push(index);
    const years = /^SSD-\d+$/.test(ref) ? distinct.filter(v => v.startsWith(ref + '/')) : [];
    const key = years.length === 1 ? years[0] : ref;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(index);
  });
  if (groups.size < 2) return null;
  return {
    tenderChoices: [...groups].map(([reference, indices]) => ({ reference, indices })),
    unassigned
  };
}
