/**
 * Shared by the comparison-sheet screens. The arithmetic mirrors the server's
 * (services/comparisons/parseSheet.js computeTotals, comparisons.js awardProblems) so the figures
 * move while the buyer types; the server recomputes them on every save and decides the award.
 */

export const STATUS_TONE = { DRAFT: "neutral", SUBMITTED: "signal", AWARDED: "ok", CANCELLED: "neutral" };
export const STATUS_WORD = { DRAFT: "Draft", SUBMITTED: "Award awaiting approval", AWARDED: "Awarded", CANCELLED: "Cancelled" };

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const hasRate = (q) => q && q.rate !== "" && q.rate != null && Number(q.rate) > 0;

const included = q => q?.included === true && Number(q.rate) === 0 && q.rate !== "" && q.rate != null && !!q.offer;
export const isZeroRate = q => Boolean(q && q.rate !== "" && q.rate != null && Number(q.rate) === 0 && q.included !== true && q.included !== false);
const covers = q => hasRate(q) || included(q) || isZeroRate(q);

/** Each supplier's basic, GST and total; L1 among those who quoted every line; L1 per line (by index). */
export function computeTotals({ vendors = [], lines = [], gstPct = null }) {
  const out = {};
  for (const v of vendors) {
    let basic = 0; let quotedLines = 0; let zeroRateLines = 0;
    for (const l of lines) {
      const q = (l.quotes || []).find((x) => x.vendor === v.key);
      if (hasRate(q) || included(q)) { basic += Number(q.rate) * Number(l.quantity || 0); quotedLines += 1; }
      else if (isZeroRate(q)) { zeroRateLines += 1; }
    }
    const pct = v.gstPct !== "" && v.gstPct != null ? Number(v.gstPct) : gstPct !== "" && gstPct != null ? Number(gstPct) : 0;
    const gst = r2((basic * pct) / 100);
    out[v.key] = { basic: r2(basic), gst, total: r2(basic + gst), gstPct: pct, quotedLines, zeroRateLines, complete: (quotedLines + zeroRateLines) === lines.length && basic > 0 };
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
  const noRate = (c.lines || []).filter((l) => !covers((l.quotes || []).find((q) => q.vendor === key)));
  if (noRate.length) out.push(`No rate on ${noRate.length} line(s).`);
  if (noItem.length || noRate.length) return out;
  if (!c.lines.some(l => hasRate(quoteOf(l,key)))) out.push("At least one priced line is required.");
  return out.concat(comparisonUnitProblems(c.lines));
}

function comparisonUnitProblems(lines = []) {
  const first = new Map();
  const errors = [];
  lines.forEach((line, index) => {
    const item = String(line.item?._id ?? line.item ?? '');
    if (!item) return;
    const unit = lotLabel(line.uom).toUpperCase();
    const prior = first.get(item);
    if (!prior) first.set(item, { unit, row: index + 1 });
    else if (prior.unit !== unit)
      errors.push(`Rows ${prior.row} and ${index + 1} use different units for the same item. Check the unit and Item Master link.`);
  });
  return errors;
}

export const quoteOf = (line, key) => (line.quotes || []).find((q) => q.vendor === key) || null;

/** Sets one figure of one supplier's quote on a line (a new quote when there was none). */
export function withQuote(line, key, field, value) {
  const quotes = [...(line.quotes || [])];
  const i = quotes.findIndex((q) => q.vendor === key);
  const next = { ...(i >= 0 ? quotes[i] : { vendor: key }), [field]: value };
  if (field === "rate" && next.included === true && (value === "" || Number(value) !== 0)) delete next.included;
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
