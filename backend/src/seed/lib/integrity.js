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

/* -------------------------------------------------------------------------- *
 * 9. Engineering links (round 99): BOMs, drawings, work orders, order packages
 * -------------------------------------------------------------------------- */

const LIVE_STAGES = new Set(['ORDER_RECEIVED', 'ENGINEERING', 'READY_FOR_PRODUCTION', 'MATERIAL_CHECK', 'MATERIAL_SHORTAGE', 'MATERIAL_READY', 'IN_PRODUCTION', 'COMPLETED', 'INSPECTION', 'QC_PASSED', 'INVOICING']);
const ON_FLOOR = new Set(['IN_PRODUCTION', 'COMPLETED', 'INSPECTION', 'QC_PASSED', 'INVOICING', 'CLOSED']);

/**
 * Pure: every disagreement between work orders, the BOMs and drawings they point at, the sales-order
 * lines they build and the order packages that group them. Each finding names the record(s).
 * `level`: 'error' — a reference that is wrong; 'warn' — allowed but worth a look; 'info' — to do.
 */
export function engineeringFindings({ wos = [], boms = [], designs = [], revisions = [], packages = [], orders = [] } = {}) {
  const out = [];
  const add = (level, code, text) => out.push({ level, code, text });
  const bomOf = new Map(boms.map((b) => [S(b._id), b]));
  const designOf = new Map(designs.map((d) => [S(d._id), d]));
  const revOf = new Map(revisions.map((r) => [S(r._id), r]));
  const pkgOf = new Map(packages.map((p) => [S(p._id), p]));
  const orderOf = new Map(orders.map((o) => [S(o._id), o]));
  const live = (w) => w.status !== 'CANCELLED' && w.productionStage !== 'CANCELLED';

  const planned = new Map();
  const designCustomers = new Map();
  for (const w of wos) {
    const n = w.number || S(w._id);
    if (w.bom) {
      const b = bomOf.get(S(w.bom));
      if (!b) add('error', 'WO_BOM_MISSING', `${n} points at a BOM that does not exist`);
      else {
        if (S(b.item) !== S(w.item)) add('error', 'WO_BOM_OTHER_PRODUCT', `${n} is on BOM ${b.number || b.code} v${b.version}, which is for another product`);
        if (w.bomVersion != null && Number(w.bomVersion) !== Number(b.version)) add('warn', 'WO_BOM_VERSION', `${n} records v${w.bomVersion} but its BOM ${b.number || b.code} is v${b.version}`);
      }
    }
    if (w.designPackage) {
      const d = designOf.get(S(w.designPackage));
      if (!d) add('error', 'WO_DESIGN_MISSING', `${n} points at a design that does not exist`);
      else {
        if (d.item && S(d.item) !== S(w.item)) add('error', 'WO_DESIGN_OTHER_PRODUCT', `${n} is on design ${d.number || d.code}, drawn for another product`);
        if (d.orderPackage && w.customer && d.customer && S(d.customer) !== S(w.customer) && S(d.orderPackage) !== S(w.orderPackage)) add('warn', 'WO_ON_OTHER_CUSTOMERS_DESIGN', `${n} is on ${d.number || d.code}, made for another customer's order`);
        if (live(w) && LIVE_STAGES.has(w.productionStage) && w.customer) {
          const set = designCustomers.get(S(d._id)) || new Set(); set.add(S(w.customer)); designCustomers.set(S(d._id), set);
        }
      }
    }
    if (w.designRevision) {
      const r = revOf.get(S(w.designRevision));
      if (!r) add('error', 'WO_REVISION_MISSING', `${n} points at a drawing revision that does not exist`);
      else {
        if (w.designPackage && S(r.package) !== S(w.designPackage)) add('error', 'WO_REVISION_NOT_IN_DESIGN', `${n} is on revision ${r.revisionNo}, which belongs to a different design than the one it records`);
        if (ON_FLOOR.has(w.productionStage) && !['APPROVED', 'SUPERSEDED'].includes(r.status)) add('error', 'WO_ON_UNAPPROVED_DRAWING', `${n} is on the floor with drawing ${r.revisionNo} ${String(r.status).toLowerCase()}`);
      }
    }
    if (w.salesOrder) {
      const o = orderOf.get(S(w.salesOrder));
      if (!o) add('error', 'WO_ORDER_MISSING', `${n} points at a sales order that does not exist`);
      else if (w.salesOrderLine) {
        const line = (o.lines || []).find((l) => S(l._id) === S(w.salesOrderLine));
        if (!line) add('error', 'WO_LINE_MISSING', `${n} builds a line that is not on ${o.number}`);
        else {
          if (S(line.item) !== S(w.item)) add('error', 'WO_LINE_OTHER_PRODUCT', `${n} builds a line of ${o.number} for another product`);
          if (live(w)) { const k = `${S(o._id)}|${S(line._id)}`; const e = planned.get(k) || { o, line, qty: 0, wos: [] }; e.qty += Number(w.quantity || 0); e.wos.push(n); planned.set(k, e); }
        }
      }
      if (!w.orderPackage) add('info', 'WO_NO_PACKAGE', `${n} has no order package yet (npm run backfill:order-packages)`);
    }
    if (w.orderPackage) {
      const p = pkgOf.get(S(w.orderPackage));
      if (!p) add('error', 'WO_PACKAGE_MISSING', `${n} points at an order package that does not exist`);
      else {
        if (S(p.salesOrder) !== S(w.salesOrder) || S(p.item) !== S(w.item)) add('error', 'WO_PACKAGE_OTHER_ORDER', `${n} is in ${p.ref}, which is another order line or product`);
        if (w.packageRef && w.packageRef !== p.ref) add('error', 'WO_PACKAGE_REF', `${n} carries ${w.packageRef} but its package is ${p.ref}`);
      }
    }
  }
  for (const e of planned.values()) {
    if (e.qty > Number(e.line.quantity || 0) + 0.0005) add('warn', 'LINE_OVERPLANNED', `${e.o.number}: ${e.qty} on work orders (${e.wos.join(', ')}) for a line of ${e.line.quantity}`);
  }
  for (const [id, set] of designCustomers) {
    if (set.size > 1) { const d = designOf.get(id); add('info', 'DESIGN_SHARED_BY_CUSTOMERS', `${d?.number || d?.code} is the live drawing of ${set.size} customers' work orders — its new revisions now move none of them by themselves`); }
  }

  /* packages */
  const lineKeys = new Map(); const refs = new Map();
  for (const p of packages) {
    const lk = `${S(p.salesOrder)}|${S(p.salesOrderLine)}`; lineKeys.set(lk, [...(lineKeys.get(lk) || []), p.ref]);
    refs.set(p.ref, (refs.get(p.ref) || 0) + 1);
    for (const e of p.boms || []) { const b = bomOf.get(S(e.bom)); if (!b) add('error', 'PKG_BOM_MISSING', `${p.ref} lists a BOM that does not exist`); else if (S(b.item) !== S(p.item)) add('error', 'PKG_BOM_OTHER_PRODUCT', `${p.ref} lists ${b.number || b.code} v${b.version}, for another product`); }
    for (const e of p.designs || []) { const d = designOf.get(S(e.package)); if (!d) add('error', 'PKG_DESIGN_MISSING', `${p.ref} lists a design that does not exist`); else if (d.item && S(d.item) !== S(p.item)) add('error', 'PKG_DESIGN_OTHER_PRODUCT', `${p.ref} lists ${d.number || d.code}, drawn for another product`); }
    const woIds = new Set(wos.map((w) => S(w._id)));
    for (const id of p.workOrders || []) {
      if (!woIds.has(S(id))) { add('error', 'PKG_WO_MISSING', `${p.ref} lists a work order that does not exist`); continue; }
      const w = wos.find((x) => S(x._id) === S(id));
      if (S(w.orderPackage) !== S(p._id)) add('error', 'PKG_WO_NOT_BACK', `${p.ref} lists ${w.number}, which points at another package`);
    }
    const primaries = (p.boms || []).filter((b) => b.role === 'PRIMARY').length;
    if (primaries > 1) add('warn', 'PKG_MANY_PRIMARY', `${p.ref} has ${primaries} primary BOMs`);
  }
  for (const [k, list] of lineKeys) if (list.length > 1) add('error', 'PKG_DUPLICATE_LINE', `one order line has ${list.length} packages: ${list.join(', ')} (${k})`);
  for (const [ref, c] of refs) if (c > 1) add('error', 'PKG_DUPLICATE_REF', `${c} packages share the reference ${ref}`);

  /* revision control */
  const defaults = new Map();
  for (const b of boms) {
    if (b.status === 'APPROVED' && b.isDefault) defaults.set(S(b.item), [...(defaults.get(S(b.item)) || []), `${b.number || b.code} v${b.version}`]);
    if (b.supersededBy) { const nx = bomOf.get(S(b.supersededBy)); if (!nx) add('error', 'BOM_CHAIN_MISSING', `${b.number || b.code} v${b.version} is superseded by a BOM that does not exist`); else if (nx.supersedes && S(nx.supersedes) !== S(b._id)) add('warn', 'BOM_CHAIN_BROKEN', `${b.number || b.code} v${b.version} → v${nx.version}, but v${nx.version} says it supersedes another`); }
  }
  for (const [, list] of defaults) if (list.length > 1) add('error', 'BOM_MANY_DEFAULT', `${list.length} approved BOMs are the default for one product: ${list.join(', ')}`);
  for (const d of designs) {
    if (d.currentRevision) { const r = revOf.get(S(d.currentRevision)); if (!r) add('error', 'DESIGN_CURRENT_MISSING', `${d.number || d.code} points at a current revision that does not exist`); else if (S(r.package) !== S(d._id)) add('error', 'DESIGN_CURRENT_FOREIGN', `${d.number || d.code}'s current revision ${r.revisionNo} belongs to another design`); }
  }
  const seq = new Map();
  for (const r of revisions) { const k = `${S(r.package)}|${r.sequence}`; seq.set(k, (seq.get(k) || 0) + 1); }
  for (const [k, c] of seq) if (c > 1) add('error', 'REVISION_DUPLICATE', `${c} revisions share one sequence number (${k})`);
  return out;
}

export default { engineeringFindings, deploymentOf, analyzePlantAccess, gstinCheckChar, gstinProblem, toStateCode, storedSplit, expectedSplit, fyStart, parseNumber, analyzeNumbering, workOrderDrift, INFO_CODES, derivedLineStatus, jobDrift, entryNeedsLedger, duplicateGroups, balanceDrift, ledgerKey, duplicateIssues, STAGE_ORDER };
