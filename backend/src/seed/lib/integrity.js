/**
 * Pure rules behind src/seed/checkIntegrity.js — no database, so each is tested
 * on its own (test/integrity/integrity.test.js).
 */
const S = (v) => String(v?._id || v || '');

/* ------------------------------ 0. deployment ------------------------------ */
export function deploymentOf(hello = {}) {
  if (hello.msg === 'isdbgrid') return { kind: 'sharded cluster', transactions: true };
  if (hello.setName) return { kind: `replica set "${hello.setName}"`, transactions: true };
  return { kind: 'standalone', transactions: false };
}

/* ---------------------------- 1. plant access ---------------------------- */
/**
 * runtime: rows of the collection the runtime reads; stray: rows of any other
 * plant-access collection. Returns who differs and who has no runtime access.
 */
export function analyzePlantAccess({ runtime, stray, users, roleCodesOf, allRoles, strict }) {
  const rt = new Map(runtime.map((r) => [S(r.user), r]));
  const st = new Map(stray.map((r) => [S(r.user), r]));
  const plantsOf = (r) => (r?.allPlants ? 'ALL' : [...new Set((r?.plants || []).map(S))].sort().join(','));
  const active = users.filter((u) => u.isActive !== false);
  const onlyInStray = []; const differing = [];
  for (const [uid, s] of st) {
    const r = rt.get(uid);
    if (!r) onlyInStray.push(uid);
    else if (plantsOf(r) !== plantsOf(s)) differing.push({ user: uid, runtime: plantsOf(r), stray: plantsOf(s) });
  }
  const unrestricted = (u) => roleCodesOf(u).some((c) => allRoles.includes(c));
  const noRuntime = active.filter((u) => !unrestricted(u) && !(rt.get(S(u._id))?.allPlants || rt.get(S(u._id))?.plants?.length));
  return { runtime: runtime.length, stray: stray.length, onlyInStray, differing, noRuntime, lockedOut: strict ? noRuntime : [] };
}

/* ---------------------------------- 3. GST ---------------------------------- */
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
/** The 15th character of a GSTIN, from the first 14 (the published mod-36 rule). */
export function gstinCheckChar(first14) {
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    const v = CHARS.indexOf(first14[i]);
    if (v < 0) return null;
    const p = v * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return CHARS[(36 - (sum % 36)) % 36];
}
export function gstinProblem(g) {
  const v = String(g || '').trim().toUpperCase();
  if (!v) return 'missing';
  if (!GSTIN_RE.test(v)) return 'not a GSTIN (format)';
  if (gstinCheckChar(v.slice(0, 14)) !== v[14]) return 'check digit wrong';
  return null;
}

/** A state code from '02', '2', '02-Himachal Pradesh', 'Himachal Pradesh', a GSTIN … — or null (a district, a city). */
export function toStateCode(value, states) {
  const v = String(value || '').trim();
  if (!v) return null;
  const pad = (c) => String(c).padStart(2, '0');
  const lead = /^(\d{1,2})(?:\b|[^0-9])/.exec(v);
  if (lead && states[pad(lead[1])]) return pad(lead[1]);
  if (/^\d{2}[A-Z]{5}\d{4}/.test(v.toUpperCase()) && states[v.slice(0, 2)]) return v.slice(0, 2);
  const norm = (s) => s.toLowerCase().replace(/&/g, 'and').replace(/[^a-z]/g, '');
  const want = norm(v);
  const alias = { orissa: 'odisha', pondicherry: 'puducherry', uttaranchal: 'uttarakhand', nctofdelhi: 'delhi', newdelhi: 'delhi' };
  for (const [code, name] of Object.entries(states)) if (norm(name) === (alias[want] || want)) return code;
  return null;
}

/** What the stored tax amounts say: INTRA (CGST+SGST), INTER (IGST), or null (no tax). */
export function storedSplit(doc) {
  const g = doc.soBilling?.gst || doc.woBilling?.gst || {};
  const sum = (k) => (doc.lines || []).reduce((s, l) => s + Number(l?.[k] || 0), 0);
  const cgst = Number(doc.cgstTotal ?? g.cgst ?? sum('cgst')); const igst = Number(doc.igstTotal ?? g.igst ?? sum('igst'));
  if (igst > 0.004 && cgst <= 0.004) return 'INTER';
  if (cgst > 0.004 && igst <= 0.004) return 'INTRA';
  if (cgst > 0.004 && igst > 0.004) return 'MIXED';
  return null;
}
export const expectedSplit = (supplierState, posState) => (supplierState && posState ? (supplierState === posState ? 'INTRA' : 'INTER') : null);

/* ------------------------------- 4. numbering ------------------------------- */
/** Indian financial year start (April), in IST. */
export function fyStart(date) {
  const d = new Date(new Date(date).getTime() + 5.5 * 3600e3);
  return d.getUTCMonth() >= 3 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
}
/**
 * Series, sequence and the year a number claims: 2026 from INV/2026/…, 2026 from
 * …/2026-27/… and from …/2627/… (the plant series' financial-year token).
 */
export function parseNumber(number) {
  const m = /^(.*?)(\d+)$/.exec(String(number || ''));
  if (!m) return null;
  const next = (a, b) => Number(b) === (Number(a) + 1) % 100;
  const long = /(?:^|\D)20(\d{2})-(\d{2})(?:\D|$)/.exec(m[1]); // 2026-27
  const short = /(?:^|\D)(\d{2})(\d{2})(?:\D|$)/.exec(m[1]); // 2627 (never 20xx: that is a calendar year)
  const cal = /(?:^|\D)(20\d{2})(?:\D|$)/.exec(m[1]); // 2026
  let year = null; let fyToken = false;
  if (long && next(long[1], long[2])) { year = 2000 + Number(long[1]); fyToken = true; }
  else if (short && short[1] !== '20' && next(short[1], short[2])) { year = 2000 + Number(short[1]); fyToken = true; }
  else if (cal) year = Number(cal[1]);
  return { series: m[1], seq: Number(m[2]), year, fyToken };
}
/**
 * One collection's numbers: series shared by several plants, numbers whose year
 * token is not the document's financial year, and (for GST documents) numbers
 * longer than 16 characters.
 */
export function analyzeNumbering(docs, { gstDocument = false, plantCodeOf = (p) => S(p) || '—' } = {}) {
  const bySeries = new Map();
  let yearNotFy = 0; let tooLong = 0;
  for (const d of docs) {
    if (gstDocument && String(d.number || '').length > 16) tooLong += 1;
    const p = parseNumber(d.number);
    if (!p) continue;
    const e = bySeries.get(p.series) || { series: p.series, plants: new Map(), count: 0 };
    const pc = plantCodeOf(d.plant);
    e.plants.set(pc, (e.plants.get(pc) || 0) + 1); e.count += 1;
    bySeries.set(p.series, e);
    if (p.year && (d.date || d.createdAt) && p.year !== fyStart(d.date || d.createdAt)) yearNotFy += 1;
  }
  const series = [...bySeries.values()].map((e) => ({ series: e.series, count: e.count, plants: Object.fromEntries(e.plants), shared: e.plants.size > 1 }));
  return { series, sharedSeries: series.filter((s) => s.shared), yearNotFy, tooLong, documents: docs.length };
}

/* ------------------------------ 6. status drift ------------------------------ */
export const STAGE_ORDER = ['ORDER_RECEIVED', 'ENGINEERING', 'READY_FOR_PRODUCTION', 'MATERIAL_CHECK', 'MATERIAL_SHORTAGE', 'MATERIAL_READY', 'IN_PRODUCTION', 'COMPLETED', 'INSPECTION', 'QC_PASSED', 'INVOICING', 'CLOSED'];
const rank = (stage) => STAGE_ORDER.indexOf(stage);
/**
 * Contradictions between a work order's stored fields and its facts. Each finding is a short code + text.
 * SHORT_OUTPUT is information, not a contradiction: completing short is allowed and recorded
 * (workOrderHandoff.completeProduction) — it is listed so the number is visible.
 */
export const INFO_CODES = new Set(['SHORT_OUTPUT']);
export function workOrderDrift(wo, { good = 0, invoiced = false, shipped = false } = {}) {
  const out = [];
  const stage = wo.productionStage || 'ORDER_RECEIVED';
  const st = wo.status || 'DRAFT';
  if (stage === 'CANCELLED' || st === 'CANCELLED') {
    if ((stage === 'CANCELLED') !== (st === 'CANCELLED')) out.push(['CANCEL', `status ${st} but stage ${stage}`]);
    return out;
  }
  if (stage === 'CLOSED' && !['COMPLETED', 'CLOSED'].includes(st)) out.push(['CLOSED_OPEN', `stage CLOSED but status ${st}`]);
  if (['COMPLETED', 'CLOSED'].includes(st) && rank(stage) < rank('COMPLETED')) out.push(['DONE_EARLY', `status ${st} but stage ${stage}`]);
  const shortClosed = Boolean(wo.shortClosedAt || wo.shortCloseReason || wo.shortClosed);
  if (rank(stage) >= rank('COMPLETED') && !shortClosed && good + 1e-9 < Number(wo.quantity || 0)) out.push(['SHORT_OUTPUT', `completed short: ${good} of ${wo.quantity}`]);
  if (invoiced && rank(stage) < rank('INVOICING')) out.push(['INVOICED_EARLY', `invoiced but stage ${stage}`]);
  if (shipped && stage !== 'CLOSED') out.push(['SHIPPED_OPEN', `dispatched but stage ${stage}`]);
  return out;
}
/** NOT_BILLED / PARTIAL / BILLED from line quantities. */
export function derivedLineStatus(lines, doneOf, labels = ['NOT_BILLED', 'PARTIAL', 'BILLED']) {
  const qty = lines.map((l) => [Number(l.quantity || 0), Number(doneOf(l) || 0)]).filter(([q]) => q > 0);
  if (!qty.length || qty.every(([, d]) => d <= 1e-9)) return labels[0];
  if (qty.every(([q, d]) => d + 1e-9 >= q)) return labels[2];
  return labels[1];
}
const STAGE_BUCKET = { ORDER_RECEIVED: 'ENGINEERING', ENGINEERING: 'ENGINEERING', READY_FOR_PRODUCTION: 'ENGINEERING', MATERIAL_CHECK: 'MATERIAL', MATERIAL_SHORTAGE: 'MATERIAL', MATERIAL_READY: 'MATERIAL', IN_PRODUCTION: 'PRODUCTION', COMPLETED: 'PRODUCTION', INSPECTION: 'QUALITY', QC_PASSED: 'DISPATCH', INVOICING: 'DISPATCH', CLOSED: 'DONE' };
const JOB_BUCKET = { ENGINEERING_PENDING: 'ENGINEERING', ENGINEERING_IN_PROGRESS: 'ENGINEERING', READY_TO_ISSUE: 'ENGINEERING', MATERIAL_PLANNING: 'MATERIAL', MATERIAL_SHORTFALL: 'MATERIAL', MATERIAL_PARTIAL: 'MATERIAL', MATERIAL_AVAILABLE: 'MATERIAL', MATERIAL_READY: 'MATERIAL', PRODUCTION_READY: 'MATERIAL', IN_PRODUCTION: 'PRODUCTION', QC_PENDING: 'QUALITY', QC_FAILED: 'QUALITY', READY_FOR_DISPATCH: 'DISPATCH', DISPATCHED: 'DISPATCH', INVOICED: 'DISPATCH', COMPLETED: 'DONE' };
const BUCKETS = ['ENGINEERING', 'MATERIAL', 'PRODUCTION', 'QUALITY', 'DISPATCH', 'DONE'];
/** The sales job's stored status against its work orders (the least advanced open one decides). */
export function jobDrift(job, wos) {
  const open = wos.filter((w) => w.productionStage !== 'CANCELLED' && w.status !== 'CANCELLED');
  if (!open.length || job.status === 'CANCELLED') return null;
  const expected = BUCKETS[Math.min(...open.map((w) => BUCKETS.indexOf(STAGE_BUCKET[w.productionStage] || 'ENGINEERING')))];
  const stored = JOB_BUCKET[job.status];
  return stored && stored !== expected ? { stored: job.status, expected } : null;
}

/* -------------------------------- 5. ledger -------------------------------- */
/**
 * Should this posted production entry have stock-ledger rows? The post route writes
 * PRODUCTION_OUTPUT only for good output on the FINAL operation (or a work order with
 * no routing), and SCRAP for any scrap. An intermediate operation writes nothing — correctly.
 */
export function entryNeedsLedger(pe, wo) {
  const seqs = (wo?.operations || []).map((o) => Number(o.seq)).filter((n) => Number.isFinite(n));
  const isFinal = Boolean(pe.isFinalOperation) || !seqs.length || Number(pe.operationSeq) === Math.max(...seqs);
  return (isFinal && Number(pe.okQty) > 0) || Number(pe.scrapQty) > 0;
}

/* ------------------------------ 2. duplicates ------------------------------ */
/** Groups of documents sharing the same values in `fields` (what a unique index on them would refuse). */
export function duplicateGroups(docs, fields, labelOf = (d) => d.number || d.code || S(d._id)) {
  const by = new Map();
  for (const d of docs) {
    const vals = fields.map((f) => f.split('.').reduce((o, k) => o?.[k], d));
    if (vals.some((v) => v === undefined || v === null)) continue;
    const key = JSON.stringify(vals.map(S));
    by.set(key, [...(by.get(key) || []), d]);
  }
  return [...by.values()].filter((g) => g.length > 1).map((g) => ({
    n: g.length, ids: g.map(labelOf), plants: [...new Set(g.map((d) => S(d.plant)).filter(Boolean))],
  }));
}

/** Stock balances whose quantity differs from the ledger's signed sum for the same item / store / batch. */
export function balanceDrift(balances, ledgerSums, tolerance = 0.001) {
  const k = (r) => `${S(r.item)}|${S(r.warehouse)}|${r.batchNo || ''}`;
  return balances.filter((b) => Math.abs(Number(b.quantity || 0) - (ledgerSums.get(k(b)) || 0)) > tolerance)
    .map((b) => ({ key: k(b), balance: Number(b.quantity || 0), ledger: ledgerSums.get(k(b)) || 0 }));
}
export const ledgerKey = (r) => `${S(r.item)}|${S(r.warehouse)}|${r.batchNo || ''}`;

/* ------------------------------ 8. atomicity ------------------------------ */
/** Two issue documents for one work order with the same items and quantities, minutes apart. */
export function duplicateIssues(issues, windowMs = 15 * 60e3) {
  const sig = (m) => `${m.direction || 'ISSUE'}#${(m.lines || []).map((l) => `${S(l.item)}:${Math.round(Number(l.quantity || 0) * 1e4)}`).sort().join('|')}`;
  const byWo = new Map();
  for (const m of issues.filter((x) => x.status !== 'CANCELLED')) byWo.set(S(m.workOrder), [...(byWo.get(S(m.workOrder)) || []), m]);
  const out = [];
  for (const list of byWo.values()) {
    const sorted = list.slice().sort((a, b) => new Date(a.createdAt || a.date) - new Date(b.createdAt || b.date));
    sorted.forEach((m, i) => {
      const twin = sorted.slice(0, i).find((p) => sig(p) === sig(m) && Math.abs(new Date(m.createdAt || m.date) - new Date(p.createdAt || p.date)) <= windowMs);
      if (twin) out.push({ issue: m.number, twin: twin.number });
    });
  }
  return out;
}

export default { deploymentOf, analyzePlantAccess, gstinCheckChar, gstinProblem, toStateCode, storedSplit, expectedSplit, fyStart, parseNumber, analyzeNumbering, workOrderDrift, INFO_CODES, derivedLineStatus, jobDrift, entryNeedsLedger, duplicateGroups, balanceDrift, ledgerKey, duplicateIssues, STAGE_ORDER };
