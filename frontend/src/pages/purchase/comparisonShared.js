/**
 * Shared by the comparison-sheet screens. The arithmetic mirrors the server's
 * (services/comparisons/parseSheet.js computeTotals, comparisons.js awardProblems) so the figures
 * move while the buyer types; the server recomputes them on every save and decides the award.
 */

export const STATUS_TONE = { DRAFT: "neutral", SUBMITTED: "signal", AWARDED: "ok", CANCELLED: "neutral" };
export const STATUS_WORD = { DRAFT: "Draft", SUBMITTED: "Award awaiting approval", AWARDED: "Awarded", CANCELLED: "Cancelled" };

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const hasRate = (q) => q && q.rate !== "" && q.rate != null && Number(q.rate) > 0;

/** Each supplier's basic, GST and total; L1 among those who quoted every line; L1 per line (by index). */
export function computeTotals({ vendors = [], lines = [], gstPct = null }) {
  const out = {};
  for (const v of vendors) {
    let basic = 0; let quotedLines = 0;
    for (const l of lines) {
      const q = (l.quotes || []).find((x) => x.vendor === v.key);
      if (hasRate(q)) { basic += Number(q.rate) * Number(l.quantity || 0); quotedLines += 1; }
    }
    const pct = v.gstPct !== "" && v.gstPct != null ? Number(v.gstPct) : gstPct !== "" && gstPct != null ? Number(gstPct) : 0;
    const gst = r2((basic * pct) / 100);
    out[v.key] = { basic: r2(basic), gst, total: r2(basic + gst), gstPct: pct, quotedLines, complete: quotedLines === lines.length && lines.length > 0 };
  }
  const complete = vendors.filter((v) => out[v.key].complete);
  const l1 = complete.length ? complete.reduce((a, b) => (out[b.key].basic < out[a.key].basic ? b : a)).key : null;
  const lineL1 = lines.map((l) => {
    const qs = (l.quotes || []).filter(hasRate);
    return qs.length ? qs.reduce((a, b) => (Number(b.rate) < Number(a.rate) ? b : a)).vendor : null;
  });
  return { vendors: out, l1, lineL1 };
}

/** Why this supplier cannot be awarded yet (the server checks the same). */
export function awardProblems(c, key) {
  const v = (c.vendors || []).find((x) => x.key === key);
  if (!v) return ["Choose the supplier to award."];
  const out = [];
  if (!v.supplier) out.push(`"${v.name}" is not on the Supplier master — create or choose it first.`);
  const noItem = (c.lines || []).filter((l) => !l.item);
  if (noItem.length) out.push(`${noItem.length} line(s) have no Item Master item.`);
  const noRate = (c.lines || []).filter((l) => !hasRate((l.quotes || []).find((q) => q.vendor === key)));
  if (noRate.length) out.push(`No rate on ${noRate.length} line(s).`);
  if (noItem.length || noRate.length) return out;
  const items = new Map();
  for (const l of c.lines || []) {
    if (!l.item) continue;
    const keyOfItem = String(l.item?._id ?? l.item);
    const current = { lot: lotLabel(l.lotHeading).toLowerCase(), rate: Number(quoteOf(l, key)?.rate), uom: lotLabel(l.uom).toUpperCase() };
    const prior = items.get(keyOfItem);
    if (prior) {
      const name = l.itemName || l.description || keyOfItem;
      if (prior.lot !== current.lot) out.push(`"${name}" belongs to multiple lots — consolidate it under one lot before ordering (one PO line per item).`);
      else if (prior.rate !== current.rate) out.push(`"${name}" is on two lines at different rates — make it one line before ordering.`);
      else if (prior.uom !== current.uom) out.push(`"${name}" is on two lines with different units — reconcile the unit before ordering.`);
    } else items.set(keyOfItem, current);
  }
  return [...new Set(out)];
}

export const quoteOf = (line, key) => (line.quotes || []).find((q) => q.vendor === key) || null;

/** Sets one figure of one supplier's quote on a line (a new quote when there was none). */
export function withQuote(line, key, field, value) {
  const quotes = [...(line.quotes || [])];
  const i = quotes.findIndex((q) => q.vendor === key);
  const next = { ...(i >= 0 ? quotes[i] : { vendor: key }), [field]: value };
  if (field === "rate") next.total = value === "" ? undefined : r2(Number(value) * Number(line.quantity || 0));
  if (i >= 0) quotes[i] = next; else quotes.push(next);
  return { ...line, quotes };
}

export const inr = (n) => (n == null || n === "" ? "—" : `₹${Number(n).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`);


export function lotLabel(value) {
  return String(value ?? "").replace(/[\u0000-\u001f\u202a-\u202e]/g, " ").replace(/\s+/g, " ").trim();
}

export function groupComparisonLines(lines = []) {
  const groups = new Map();
  lines.forEach((line, index) => {
    const heading = lotLabel(line.lotHeading);
    const key = heading.toLowerCase();
    if (!groups.has(key)) groups.set(key, { heading, rows: [] });
    groups.get(key).rows.push({ line, index });
  });
  return [...groups.values()];
}

export const sheetApproverNames = c => c.approvedByNames ?? (c.approvedByName || c.approvedBy ? [c.approvedByName || c.approvedBy] : []);
