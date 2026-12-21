import mongoose from 'mongoose';
import { lineValueOf } from './salesTotals.js';
import { groupOf } from './productCatalog.js';
import { remember, forget } from './shortCache.js';
import { currentPlantScope } from '../tenancy/plantScope.js';

/**
 * The management dashboard — one call, every figure read from the live collections.
 *
 * Nothing here is estimated or seeded. Each figure carries `hint`: what was counted and how, so a
 * number on the screen can always be traced to the records behind it, and a figure the ERP has
 * no record for (customer complaints) is returned as `null` with that said, never as a guess.
 *
 * Safety:
 *   - model queries only, so plant, division and ownership scoping apply to every read (the
 *     tenancy hooks cover find, count and aggregate); the one collection-level read (invoice
 *     line billing) is limited to the ids of orders already read through the scoped model
 *   - every query has a time limit and a row cap; a slow or failing section is reported in
 *     `sectionErrors` and the rest of the dashboard still returns
 *   - the whole result is held for 30 seconds per person and plant scope, so a refresh storm
 *     does not re-run it
 *
 * Days and months are India time.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r1 = (n) => Math.round((Number(n) || 0) * 10) / 10;
const IST = 5.5 * 3600e3;
const DAY = 864e5;
const LIMIT_MS = 8000;
const dayNo = (d) => Math.floor((new Date(d).getTime() + IST) / DAY);
const dayStart = (d) => new Date(dayNo(d) * DAY - IST);
const istParts = (d) => { const x = new Date(new Date(d).getTime() + IST); return { y: x.getUTCFullYear(), m: x.getUTCMonth(), day: x.getUTCDate() }; };
const monthStart = (d, add = 0) => { const p = istParts(d); return new Date(Date.UTC(p.y, p.m + add, 1) - IST); };
const istYmd = (d) => new Date(new Date(d).getTime() + IST).toISOString().slice(0, 10);
const pctChange = (cur, prev) => (prev ? r1(((cur - prev) / Math.abs(prev)) * 100) : null);
const pct = (num, den) => (den ? r1((num / den) * 100) : null);
const timed = (q) => q.maxTimeMS(LIMIT_MS);
const agg = (model, pipeline) => M(model).aggregate(pipeline).option({ maxTimeMS: LIMIT_MS });

const BUILT = ['COMPLETED', 'INSPECTION', 'QC_PASSED', 'INVOICING', 'CLOSED'];
const OPEN_SO_STATUS = ['CONFIRMED', 'APPROVED', 'RELEASED', 'IN_PRODUCTION', 'READY', 'PARTIALLY_DELIVERED', 'DELIVERED', 'PARTIAL'];
const OPEN_RW = ['OPEN', 'IN_PROGRESS', 'AWAITING_REINSPECTION'];

/* ------------------------------------------------------------------------ *
 * Product categories — the Product Master groups, then the divisions
 * ------------------------------------------------------------------------ */

const GROUP_LABEL = { A: 'Transformers', B: 'Compact Sub-Stations', C: 'MV (HT) Panels', D: 'LV (LT) Panels', E: 'Bus Ducts' };

/* A product with no Product Master group, division or category: said plainly, so it can be fixed at the source. */
const NOT_GROUPED = { key: 'Z', label: 'Not grouped', hint: 'Products with no Group in Product Master (and no division or category)' };

export function categorySorter(divisions = []) {
  return (item) => {
    if (!item) return NOT_GROUPED;
    const g = groupOf(item);
    if (g.letter !== 'Z') return { key: g.letter, label: GROUP_LABEL[g.letter] || g.name };
    const text = `${item.category || ''} ${item.subCategory || ''} ${item.name || ''}`;
    const d = divisions.find((x) => x.categoryPattern && new RegExp(x.categoryPattern, 'i').test(text));
    if (d) return { key: `DIV:${d.code}`, label: d.name || d.code };
    /* Not in a Product Master group or a division: its own category, so the chart still says what it is. */
    const c = String(item.category || '').trim();
    return c ? { key: `CAT:${c.toLowerCase()}`, label: c } : NOT_GROUPED;
  };
}

/** Pure: an open order's stage on the dashboard, from its work orders and dispatch state. */
export const SO_BUCKETS = [
  { key: 'ENGINEERING', label: 'Engineering / to release', hint: 'No work order yet, or engineering not finished' },
  { key: 'MATERIAL', label: 'Material pending', hint: 'Moved to production; the store is checking or short of material' },
  { key: 'PRODUCTION', label: 'In production', hint: 'Material ready or on the floor' },
  { key: 'QC', label: 'Testing / QC', hint: 'Built; final inspection and QC approval pending' },
  { key: 'READY', label: 'Ready for dispatch', hint: 'QC passed; not yet fully dispatched' },
  { key: 'DISPATCHED', label: 'Dispatched', hint: 'Fully dispatched; invoicing, payment or closure still open' },
];
const STAGE_RANK = { ORDER_RECEIVED: 0, ENGINEERING: 0, READY_FOR_PRODUCTION: 0, MATERIAL_CHECK: 1, MATERIAL_SHORTAGE: 1, MATERIAL_READY: 2, IN_PRODUCTION: 2, COMPLETED: 3, INSPECTION: 3, QC_PASSED: 4, INVOICING: 4, CLOSED: 4 };
const RANK_BUCKET = ['ENGINEERING', 'MATERIAL', 'PRODUCTION', 'QC', 'READY'];
export function orderBucket(so, wos = []) {
  if (so.dispatchStatus === 'DISPATCHED' || so.deliveryStatus === 'DELIVERED') return 'DISPATCHED';
  const live = wos.filter((w) => w.productionStage !== 'CANCELLED');
  if (!live.length) return 'ENGINEERING';
  const least = Math.min(...live.map((w) => STAGE_RANK[w.productionStage] ?? 0));
  return RANK_BUCKET[least];
}

/** Pure: an order's committed date — the order's delivery or promised date, else its earliest line date. */
export function committedDate(so) {
  if (so.deliveryDate || so.promisedDate) return new Date(so.deliveryDate || so.promisedDate);
  const lines = (so.lines || []).map((l) => l.deliveryDate).filter(Boolean).map((d) => new Date(d).getTime());
  return lines.length ? new Date(Math.min(...lines)) : null;
}

/** Pure: on-track / at-risk / delayed for the tracker. */
export function deliveryState({ due, today, bucket }) {
  if (bucket === 'DISPATCHED') return 'DISPATCHED';
  if (!due) return bucket === 'READY' ? 'READY' : 'NO_DATE';
  const days = dayNo(due) - dayNo(today);
  if (days < 0) return 'DELAYED';
  if (bucket === 'READY') return 'READY';
  return days <= 7 ? 'AT_RISK' : 'ON_TRACK';
}

/* ------------------------------------------------------------------------ *
 * The sections
 * ------------------------------------------------------------------------ */

async function ledgerBalance(codes, asOf) {
  const accounts = await timed(M('Account').find({ code: { $in: [].concat(codes) } }).select('_id').lean());
  if (!accounts.length) return null;
  const ids = accounts.map((a) => a._id);
  const match = { status: 'POSTED', 'lines.account': { $in: ids }, ...(asOf ? { date: { $lte: asOf } } : {}) };
  const [row] = await agg('JournalEntry', [{ $match: match }, { $unwind: '$lines' }, { $match: { 'lines.account': { $in: ids } } },
    { $group: { _id: null, dr: { $sum: '$lines.debit' }, cr: { $sum: '$lines.credit' } } }]);
  return r2((row?.dr || 0) - (row?.cr || 0));
}

/** Pure: the largest `n` categories, the rest summed into "Others". */
export function topCategories(rows, n, keys) {
  const size = (r) => keys.reduce((t, k) => t + Number(r[k] || 0), 0);
  const named = rows.filter((r) => r.key !== 'Z').sort((x, y) => size(y) - size(x));
  const z = rows.find((r) => r.key === 'Z');
  if (named.length + (z ? 1 : 0) <= n) return [...named, ...(z ? [z] : [])];
  const keep = named.slice(0, n - 1);
  const rest = [...named.slice(n - 1), ...(z ? [z] : [])];
  const other = { key: 'Z', label: 'Others', hint: 'Smaller groups, and products with no Product Master group' };
  for (const k of keys) other[k] = r2(rest.reduce((t, r) => t + Number(r[k] || 0), 0));
  return [...keep, other];
}

/*
 * Receivables and payables as they stood on a date, from the documents: invoices (bills) dated by
 * then, less the money applied to them by then. Used for the 30-day change, because the control
 * accounts also carry advances and opening balances and do not move with the documents alone.
 */
const lookupOne = (from, localField, as) => ({ $lookup: { from, let: { id: localField }, pipeline: [{ $match: { $expr: { $eq: ['$_id', '$$id'] } } }, { $project: { date: 1, status: 1 } }], as } });
export async function receivableAsOf(asOf) {
  const [inv] = await agg('SalesInvoice', [{ $match: { status: 'POSTED', date: { $lte: asOf } } }, { $group: { _id: null, v: { $sum: '$grandTotal' } } }]);
  const [paid] = await agg('CustomerReceipt', [
    { $match: { status: { $in: ['POSTED', 'CANCELLED'] } } },
    { $unwind: '$allocations' },
    { $match: { $and: [
      { $or: [{ 'allocations.appliedAt': { $lte: asOf } }, { 'allocations.appliedAt': null, date: { $lte: asOf } }] },
      { $or: [{ 'allocations.reversedAt': null }, { 'allocations.reversedAt': { $gt: asOf } }] },
    ] } },
    lookupOne('salesinvoices', '$allocations.invoice', 'inv'),
    { $match: { 'inv.0.status': 'POSTED', 'inv.0.date': { $lte: asOf } } },
    { $group: { _id: null, v: { $sum: '$allocations.amount' } } },
  ]);
  return r2((inv?.v || 0) - (paid?.v || 0));
}
export async function payableAsOf(asOf) {
  const [bills] = await agg('VendorBill', [{ $match: { status: { $in: ['POSTED', 'PARTIAL', 'CLOSED'] }, date: { $lte: asOf } } }, { $group: { _id: null, v: { $sum: '$grandTotal' } } }]);
  const [paid] = await agg('SupplierPayment', [
    { $match: { status: 'POSTED', date: { $lte: asOf } } },
    { $unwind: '$allocations' },
    lookupOne('vendorbills', '$allocations.bill', 'b'),
    { $match: { 'b.0.date': { $lte: asOf }, 'b.0.status': { $in: ['POSTED', 'PARTIAL', 'CLOSED'] } } },
    { $group: { _id: null, v: { $sum: '$allocations.amount' } } },
  ]);
  return r2((bills?.v || 0) - (paid?.v || 0));
}

/** Open confirmed orders with their value still to invoice (excl. GST), work orders and categories. */
export async function openOrders({ catOf }) {
  const sos = await timed(M('SalesOrder').find({
    deletedAt: null, status: { $in: OPEN_SO_STATUS },
    /* Confirmed: an approved order not yet confirmed is not in the order book. */
    $or: [{ confirmedAt: { $ne: null } }, { status: { $in: ['CONFIRMED', 'RELEASED', 'IN_PRODUCTION', 'READY', 'PARTIALLY_DELIVERED', 'DELIVERED'] } }],
  }).select('number customer date confirmedAt deliveryDate promisedDate status dispatchStatus deliveryStatus lines grandTotal')
    .populate('customer', 'name').sort({ date: -1 }).limit(3000).lean());
  const ids = sos.map((s) => s._id);
  /* Billed quantity per order line — the invoicing service's own rule (workOrderBilling.invoicedBySoLine), batched. */
  const itemIds = [...new Set(sos.flatMap((s) => (s.lines || []).map((l) => S(l.item))).filter(Boolean))];
  // All three queries use the same already-scoped order set and are independent.
  const [invoices, itemRows, wos] = await Promise.all([
    ids.length ? M('SalesInvoice').collection.find(
      { salesOrder: { $in: ids }, status: { $nin: ['CANCELLED', 'VOID'] } },
      { projection: { salesOrder: 1, 'soBilling.lines.soLine': 1, 'soBilling.lines.quantity': 1,
        'lines.item': 1, 'lines.quantity': 1 }, maxTimeMS: LIMIT_MS }
    ).toArray() : [],
    itemIds.length ? timed(M('Item').find({ _id: { $in: itemIds } }).select('sku name category subCategory specSheet').lean()) : [],
    ids.length ? timed(M('WorkOrder').find({ salesOrder: { $in: ids }, status: { $ne: 'CANCELLED' } }).select('salesOrder productionStage quantity producedQty').lean()) : [],
  ]);
  const items = new Map(itemRows.map((i) => [S(i._id), i]));
  const firstLineByOrder = new Map();
  const billed = new Map();
  const soById = new Map(sos.map((s) => [S(s._id), s]));
  for (const inv of invoices) {
    const so = soById.get(S(inv.salesOrder));
    if (!so) continue;
    if (inv.soBilling?.lines?.length) {
      for (const l of inv.soBilling.lines) billed.set(S(l.soLine), r2((billed.get(S(l.soLine)) || 0) + Number(l.quantity || 0)));
      continue;
    }
    // Legacy invoices use the first matching line, including orders with repeated items.
    if (!firstLineByOrder.has(so)) {
      const byItem = new Map();
      for (const line of so.lines || []) if (!byItem.has(S(line.item))) byItem.set(S(line.item), line);
      firstLineByOrder.set(so, byItem);
    }
    for (const il of inv.lines || []) {
      const t = firstLineByOrder.get(so).get(S(il.item));
      if (t) billed.set(S(t._id), r2((billed.get(S(t._id)) || 0) + Number(il.quantity || 0)));
    }
  }
  const wosBySo = new Map();
  for (const w of wos) { const k = S(w.salesOrder); if (!wosBySo.has(k)) wosBySo.set(k, []); wosBySo.get(k).push(w); }
  return sos.map((so) => {
    const lines = (so.lines || []).map((l) => {
      const qty = Number(l.quantity || 0);
      const unit = qty ? lineValueOf(l) / qty : 0;
      const pending = Math.max(0, qty - (billed.get(S(l._id)) || 0));
      const item = items.get(S(l.item));
      return { item: S(l.item), qty, pendingValue: r2(unit * pending), cat: catOf(item), label: item ? `${item.sku || ''}${item.name ? ` — ${item.name}` : ''}` : (l.productName || l.description || 'Line') };
    });
    return { so, lines, pendingValue: r2(lines.reduce((t, l) => t + l.pendingValue, 0)), wos: wosBySo.get(S(so._id)) || [], bucket: orderBucket(so, wosBySo.get(S(so._id)) || []), due: committedDate(so) };
  });
}

export async function computeOverview({ user, now = new Date() } = {}) {
  const errors = [];
  const section = async (name, fn) => {
    try { return await fn(); } catch (err) {
      console.error(`[dashboard] ${name}:`, err.message);
      errors.push({ section: name, message: 'Could not be computed just now.' });
      return null;
    }
  };
  const today = dayStart(now);
  const tomorrow = new Date(today.getTime() + DAY);
  const mStart = monthStart(now);
  const nextMonth = monthStart(now, 1);
  const pmStart = monthStart(now, -1);
  const pmSame = new Date(Math.min(pmStart.getTime() + (now.getTime() - mStart.getTime()), mStart.getTime() - 1));
  const { loadAccess } = await import('../tenancy/divisionScope.js');
  const divisions = await section('divisions', async () => (await loadAccess()).divisions || []) || [];
  const catOf = categorySorter(divisions);

  const orders = await section('orders', () => openOrders({ catOf })) || [];

  // Run independent sections in small groups. Finance depends on receivables,
  // and the attention list waits for all contributing sections.
  /* ---------------- KPI tiles ---------------- */
  const orderBookTask = section('orderBook', async () => {
    const intake = async (from, to) => {
      const rows = await timed(M('SalesOrder').find({ deletedAt: null, confirmedAt: { $gte: from, $lte: to }, status: { $ne: 'CANCELLED' } }).select('lines').lean());
      return r2(rows.reduce((t, s) => t + (s.lines || []).reduce((a, l) => a + lineValueOf(l), 0), 0));
    };
    const [cur, prev] = await Promise.all([intake(mStart, now), intake(pmStart, pmSame)]);
    const live = orders.filter((o) => o.pendingValue > 0.005);
    return {
      value: r2(live.reduce((t, o) => t + o.pendingValue, 0)), orders: live.length, openOrders: orders.length,
      intakeMtd: cur, intakePrevMtd: prev, deltaPct: pctChange(cur, prev),
      hint: 'Value still to invoice (excl. GST) on confirmed, open sales orders. The change compares orders booked this month with the same days last month.',
      link: '/o2c',
    };
  });

  const salesMtdTask = section('salesMtd', async () => {
    const sum = async (from, to) => {
      const [r] = await agg('SalesInvoice', [{ $match: { status: 'POSTED', date: { $gte: from, $lte: to } } },
        { $group: { _id: null, v: { $sum: { $ifNull: ['$taxableValue', '$subTotal'] } }, gross: { $sum: '$grandTotal' }, n: { $sum: 1 } } }]);
      return { v: r2(r?.v), gross: r2(r?.gross), n: r?.n || 0 };
    };
    const [cur, prev] = await Promise.all([sum(mStart, now), sum(pmStart, pmSame)]);
    return { value: cur.v, withGst: cur.gross, invoices: cur.n, prevValue: prev.v, deltaPct: pctChange(cur.v, prev.v), hint: 'Posted tax invoices dated this month, taxable value (excl. GST). Compared with the same days last month.', link: '/accounts/sales-invoices' };
  });

  const productionTask = section('production', async () => {
    const wos = await timed(M('WorkOrder').find({
      status: { $ne: 'CANCELLED' }, productionStage: { $ne: 'CANCELLED' },
      $or: [{ plannedEnd: { $gte: mStart, $lt: nextMonth } }, { plannedEnd: null, requiredBy: { $gte: mStart, $lt: nextMonth } }],
    }).select('number item quantity producedQty productionStage').populate('item', 'sku name category subCategory specSheet').limit(5000).lean());
    const done = wos.filter((w) => BUILT.includes(w.productionStage) || Number(w.producedQty || 0) >= Number(w.quantity || 0));
    /* Good output booked this month on a final operation (or an entry naming no operation). */
    const out = await agg('ProductionEntry', [
      { $match: { status: 'POSTED', date: { $gte: mStart, $lt: nextMonth }, $or: [{ isFinalOperation: true }, { operationSeq: null }] } },
      { $group: { _id: '$workOrder', ok: { $sum: '$okQty' } } }]);
    const outWos = new Map((out.length ? await timed(M('WorkOrder').find({ _id: { $in: out.map((o) => o._id) } }).select('item').populate('item', 'sku name category subCategory specSheet').lean()) : []).map((w) => [S(w._id), w]));
    const cats = new Map();
    const bump = (cat, k, v) => { if (!cats.has(cat.key)) cats.set(cat.key, { key: cat.key, label: cat.label, planned: 0, actual: 0 }); cats.get(cat.key)[k] = r2(cats.get(cat.key)[k] + v); };
    for (const w of wos) bump(catOf(w.item), 'planned', Number(w.quantity || 0));
    for (const o of out) bump(catOf(outWos.get(S(o._id))?.item), 'actual', Number(o.ok || 0));
    return {
      planned: wos.length, completed: done.length, pct: pct(done.length, wos.length),
      byCategory: topCategories([...cats.values()], 6, ['planned', 'actual']),
      hint: 'Work orders due to finish this month (planned finish, else required-by) and how many are built. The chart compares their quantity with good output booked this month.',
      link: '/workflow/work-orders',
    };
  });
  const [orderBook, salesMtd, production] = await Promise.all([orderBookTask, salesMtdTask, productionTask]);

  const otdTask = section('onTimeDelivery', async () => {
    const window = async (from, to) => {
      const ships = await timed(M('Shipment').find({ status: { $in: ['POSTED', 'COMPLETED'] }, salesOrder: { $ne: null }, dispatchedAt: { $gte: from, $lt: to } })
        .select('salesOrder dispatchedAt lines.salesOrderLine').limit(5000).lean());
      const sos = new Map((ships.length ? await timed(M('SalesOrder').find({ _id: { $in: [...new Set(ships.map((s) => S(s.salesOrder)))] } }).select('deliveryDate promisedDate lines._id lines.deliveryDate').lean()) : []).map((s) => [S(s._id), s]));
      let onTime = 0; let dated = 0;
      for (const sh of ships) {
        const so = sos.get(S(sh.salesOrder));
        if (!so) continue;
        const dues = (sh.lines || []).map((l) => (so.lines || []).find((x) => S(x._id) === S(l.salesOrderLine))?.deliveryDate).filter(Boolean);
        const due = dues.length ? new Date(Math.min(...dues.map((d) => new Date(d).getTime()))) : (so.deliveryDate || so.promisedDate ? new Date(so.deliveryDate || so.promisedDate) : null);
        if (!due) continue;
        dated += 1;
        if (dayNo(sh.dispatchedAt) <= dayNo(due)) onTime += 1;
      }
      return { shipments: ships.length, dated, onTime, pct: pct(onTime, dated) };
    };
    const [cur, prev] = await Promise.all([window(new Date(tomorrow.getTime() - 30 * DAY), tomorrow), window(new Date(tomorrow.getTime() - 60 * DAY), new Date(tomorrow.getTime() - 30 * DAY))]);
    return { ...cur, prevPct: prev.pct, deltaPts: cur.pct != null && prev.pct != null ? r1(cur.pct - prev.pct) : null,
      hint: 'Shipments dispatched in the last 30 days on or before their committed date (line delivery date, else the order\'s delivery or promised date). Shipments with no committed date are left out.', link: '/dispatch/shipments' };
  });

  const shortagesTask = section('shortages', async () => {
    /* Live: each open work order's own material check, as its page and the WO shortages page
       show it. This counted only the figures saved by the store's last "Re-check stock", so a
       work order nobody had checked yet — WO/2026/00020, 86 lines short — showed 0 here. */
    const { liveShortages } = await import('./storeRequisition.js');
    const live = await liveShortages();
    const items = live.items;
    const wos = live.workOrderIds;
    const ids = [...items.keys()];
    const [prs, pos] = ids.length ? await Promise.all([
      timed(M('MaterialRequest').find({ status: { $nin: ['CANCELLED', 'CLOSED', 'COMPLETED', 'REJECTED'] }, 'lines.item': { $in: ids } }).select('lines.item lines.status').lean()),
      timed(M('PurchaseOrder').find({ status: { $in: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'RELEASED', 'PARTIAL'] }, 'lines.item': { $in: ids } }).select('lines.item').lean()),
    ]) : [[], []];
    const covered = new Set([...prs.flatMap((p) => (p.lines || []).filter((l) => l.status !== 'CANCELLED').map((l) => S(l.item))), ...pos.flatMap((p) => (p.lines || []).map((l) => S(l.item)))]);
    return { items: ids.length, critical: [...items.values()].filter((v) => v.critical).length, toOrder: ids.filter((k) => !covered.has(k)).length, workOrders: wos.length,
      hint: 'Distinct items short on open work orders right now: what each work order still needs against free stock and open requests, as on its material check. Critical = marked critical on the BOM; to order = not yet on an open requisition or purchase order.', link: '/inventory/shortages' };
  });

  const receivablesTask = section('receivables', async () => {
    const [all, over] = await Promise.all([
      agg('SalesInvoice', [{ $match: { status: 'POSTED', outstanding: { $gt: 0.005 } } }, { $group: { _id: null, v: { $sum: '$outstanding' }, n: { $sum: 1 } } }]),
      agg('SalesInvoice', [{ $match: { status: 'POSTED', outstanding: { $gt: 0.005 }, dueDate: { $lt: today } } }, { $group: { _id: null, v: { $sum: '$outstanding' }, n: { $sum: 1 } } }]),
    ]);
    const [asNow, then] = await Promise.all([receivableAsOf(now), receivableAsOf(new Date(now.getTime() - 30 * DAY))]);
    return { value: r2(all[0]?.v), invoices: all[0]?.n || 0, overdue: r2(over[0]?.v), overdueInvoices: over[0]?.n || 0,
      rebuiltNow: asNow, thirtyDaysAgo: then, deltaPct: pctChange(asNow, then),
      hint: 'Outstanding on posted tax invoices; overdue = past the due date. The change compares what was owed 30 days ago (invoices then, less receipts applied by then).', link: '/accounts/receivables' };
  });
  const [otd, shortages, receivables] = await Promise.all([otdTask, shortagesTask, receivablesTask]);

  const qualityRateTask = section('qualityRejection', async () => {
    const rate = async (from, to) => {
      const [r] = await agg('Inspection', [{ $match: { status: 'POSTED', date: { $gte: from, $lte: to } } },
        { $group: { _id: null, acc: { $sum: { $ifNull: ['$acceptedQty', 0] } }, rej: { $sum: { $ifNull: ['$rejectedQty', 0] } }, rw: { $sum: { $ifNull: ['$reworkQty', 0] } }, n: { $sum: 1 } } }]);
      const total = (r?.acc || 0) + (r?.rej || 0) + (r?.rw || 0);
      return { pct: pct((r?.rej || 0) + (r?.rw || 0), total), inspected: r2(total), notAccepted: r2((r?.rej || 0) + (r?.rw || 0)), inspections: r?.n || 0 };
    };
    const [cur, prev] = await Promise.all([rate(mStart, now), rate(pmStart, pmSame)]);
    return { ...cur, prevPct: prev.pct, deltaPts: cur.pct != null && prev.pct != null ? r1(cur.pct - prev.pct) : null,
      hint: 'Quantity rejected or sent for rework at inspections recorded this month, as a share of the quantity inspected. Compared with the same days last month.', link: '/quality/inspections' };
  });

  const attendanceTask = section('attendance', async () => {
    if (!M('Employee') || !M('AttendanceDay')) return null;
    const [staff, rows] = await Promise.all([
      timed(M('Employee').countDocuments({ status: { $in: ['ACTIVE', 'ON_NOTICE'] } })),
      timed(M('AttendanceDay').find({ day: istYmd(now) }).select('status').lean()),
    ]);
    const present = rows.filter((r) => ['PRESENT', 'ON_DUTY', 'HALF_DAY'].includes(r.status)).length;
    return { staff, marked: rows.length, present, onLeave: rows.filter((r) => r.status === 'LEAVE').length, pct: pct(present, staff),
      hint: 'Employees on the HR register (active or on notice) and today\'s attendance — present, on duty or half day.', link: '/hr' };
  });
  const [qualityRate, attendance] = await Promise.all([qualityRateTask, attendanceTask]);

  /* ---------------- Sales order status, order value by product ---------------- */
  const soStatus = await section('soStatus', async () => {
    const buckets = SO_BUCKETS.map((b) => ({ ...b, count: 0, value: 0 }));
    for (const o of orders) { const b = buckets.find((x) => x.key === o.bucket); b.count += 1; b.value = r2(b.value + o.pendingValue); }
    return { total: orders.length, buckets, link: '/o2c' };
  });

  const orderValue = await section('orderValue', async () => {
    const cats = new Map();
    for (const o of orders) for (const l of o.lines) {
      if (!(l.pendingValue > 0)) continue;
      const c = cats.get(l.cat.key) || { key: l.cat.key, label: l.cat.label, ...(l.cat.hint ? { hint: l.cat.hint } : {}), value: 0 };
      c.value = r2(c.value + l.pendingValue); cats.set(l.cat.key, c);
    }
    const total = r2([...cats.values()].reduce((t, c) => t + c.value, 0));
    return { total, categories: topCategories([...cats.values()], 6, ['value']).map((c) => ({ ...c, pct: pct(c.value, total) })), hint: 'The order book by Product Master group (else division, else the product\'s category).' };
  });

  /* ---------------- Stock, purchase, quality, dispatch, finance, maintenance ---------------- */
  const scope = await currentPlantScope();
  const scopeKey = scope ? scope.ids.map(String).sort().join(',') : 'all';
  const stockTask = section('stock', () => remember(`dash:stock:${scopeKey}`, 60_000, async () => {
    const [items, unavailable] = await Promise.all([
      timed(M('Item').find({ isActive: { $ne: false }, type: { $in: ['RAW', 'CONSUMABLE', 'SPARE'] } }).select('reorderLevel').lean()),
      timed(M('Warehouse').find({ type: { $in: ['SCRAP', 'QUARANTINE'] } }).select('_id').lean()),
    ]);
    const unusable = unavailable.map((w) => w._id);
    const bal = await agg('StockBalance', [{ $match: { item: { $in: items.map((i) => i._id) }, warehouse: { $nin: unusable } } }, { $group: { _id: '$item', q: { $sum: '$quantity' } } }]);
    const qty = new Map(bal.map((b) => [S(b._id), Number(b.q || 0)]));
    const tracked = items.filter((i) => qty.has(S(i._id)) || Number(i.reorderLevel) > 0);
    const out = tracked.filter((i) => (qty.get(S(i._id)) || 0) <= 0).length;
    const low = tracked.filter((i) => { const q = qty.get(S(i._id)) || 0; return q > 0 && Number(i.reorderLevel) > 0 && q <= Number(i.reorderLevel); }).length;
    return { total: tracked.length, low, out, normal: tracked.length - low - out, catalogue: items.length,
      hint: 'Raw material, consumables and spares that are stocked (a balance on record or a reorder level). Usable stock only — scrap and quarantine stores left out. Low = at or below the reorder level.', link: '/inventory/low-stock' };
  }));

  const purchaseTask = section('purchase', async () => {
    const [prPending, rfqOpen, poPending, awaited] = await Promise.all([
      timed(M('MaterialRequest').countDocuments({ status: 'PENDING_APPROVAL' })),
      M('Rfq') ? timed(M('Rfq').countDocuments({ status: { $nin: ['DRAFT', 'CLOSED', 'CANCELLED', 'COMPLETED', 'REJECTED'] } })) : 0,
      timed(M('PurchaseOrder').countDocuments({ status: 'PENDING_APPROVAL' })),
      timed(M('PurchaseOrder').countDocuments({ status: { $in: ['APPROVED', 'RELEASED', 'PARTIAL'] } })),
    ]);
    return { prPending, rfqOpen, poPending, materialAwaited: awaited, links: { prPending: '/purchase/requests', rfqOpen: '/purchase/rfqs', poPending: '/purchase/orders', materialAwaited: '/purchase/orders' } };
  });
  const [stock, purchase] = await Promise.all([stockTask, purchaseTask]);

  const qualityTask = section('quality', async () => {
    const [inspectionPending, ncrOpen, testingPending, reworkOpen] = await Promise.all([
      timed(M('Inspection').countDocuments({ status: { $nin: ['POSTED', 'CANCELLED'] } })),
      M('Ncr') ? timed(M('Ncr').countDocuments({ status: { $nin: ['CLOSED', 'CANCELLED', 'COMPLETED'] } })) : 0,
      timed(M('WorkOrder').countDocuments({ productionStage: { $in: ['COMPLETED', 'INSPECTION'] }, status: { $ne: 'CANCELLED' } })),
      M('ReworkOrder') ? timed(M('ReworkOrder').countDocuments({ status: { $in: OPEN_RW } })) : 0,
    ]);
    return { inspectionPending, ncrOpen, testingPending, reworkOpen, customerComplaints: null,
      complaintsNote: 'Customer complaints are not recorded in the ERP yet — there is no complaint register to count.',
      links: { inspectionPending: '/quality/queue', ncrOpen: '/quality/ncrs', testingPending: '/quality/queue', reworkOpen: '/quality/rework' } };
  });

  const dispatchTask = section('dispatch', async () => {
    const [clearance, awaitingInvoice, todayShips] = await Promise.all([
      timed(M('Shipment').countDocuments({ salesOrder: { $ne: null }, status: { $in: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'] }, 'clearance.at': { $exists: false } })),
      timed(M('Shipment').countDocuments({ salesOrder: { $ne: null }, status: 'POSTED', salesInvoice: { $exists: false } })),
      timed(M('Shipment').find({ status: { $in: ['POSTED', 'COMPLETED'] }, $or: [{ 'gateOut.at': { $gte: today, $lt: tomorrow } }, { 'gateOut.at': { $exists: false }, dispatchedAt: { $gte: today, $lt: tomorrow }, transitStatus: { $ne: 'NOT_STARTED' } }] }).select('_id').lean()),
    ]);
    return { ready: orders.filter((o) => o.bucket === 'READY').length, clearancePending: clearance, awaitingInvoice, dispatchedToday: todayShips.length,
      hint: 'Ready = orders whose work orders have all passed QC and are not fully dispatched. Clearance pending = planned shipments not yet cleared. Awaiting invoice = challans issued without a tax invoice. Dispatched today = left the gate today.',
      links: { ready: '/dispatch/desk', clearancePending: '/dispatch/desk?tab=shipments', awaitingInvoice: '/accounts/sales-invoices', dispatchedToday: '/dispatch/shipments' } };
  });
  const [quality, dispatch] = await Promise.all([qualityTask, dispatchTask]);

  const financeTask = section('finance', async () => {
    const day = async (from) => { const [r] = await agg('CustomerReceipt', [{ $match: { status: 'POSTED', date: { $gte: from, $lt: new Date(from.getTime() + DAY) } } }, { $group: { _id: null, v: { $sum: '$amount' } } }]); return r2(r?.v); };
    const [pay, payNow, payThen, todayIn, yesterdayIn, money] = await Promise.all([
      agg('VendorBill', [{ $match: { status: { $in: ['POSTED', 'PARTIAL'] }, outstanding: { $gt: 0.005 } } }, { $group: { _id: null, v: { $sum: '$outstanding' }, n: { $sum: 1 } } }]),
      payableAsOf(now), payableAsOf(new Date(now.getTime() - 30 * DAY)),
      day(today), day(new Date(today.getTime() - DAY)),
      (async () => { const { moneyAccounts } = await import('./moneyAccounts.js'); return moneyAccounts(); })(),
    ]);
    const cash = money?.length ? await ledgerBalance(money.map((a) => a.code)) : null;
    return {
      receivables: receivables ? { value: receivables.value, deltaPct: receivables.deltaPct } : null,
      payables: { value: r2(pay[0]?.v), bills: pay[0]?.n || 0, rebuiltNow: payNow, thirtyDaysAgo: payThen, deltaPct: pctChange(payNow, payThen) },
      collectionToday: { value: todayIn, yesterday: yesterdayIn, deltaPct: pctChange(todayIn, yesterdayIn) },
      cash: { value: cash, accounts: (money || []).length },
      hint: 'Payables = outstanding on posted vendor bills (change: owed 30 days ago — bills then, less payments by then). Collection = customer receipts posted today, against yesterday. Cash = balance of the bank and cash accounts in the ledger.',
      links: { receivables: '/accounts/receivables', payables: '/accounts/reports', collectionToday: '/accounts/receipts', cash: '/accounts/reports' },
    };
  });

  const maintenanceTask = section('maintenance', async () => {
    const [down, pmDue, open, closed] = await Promise.all([
      M('Machine') ? timed(M('Machine').countDocuments({ isActive: { $ne: false }, status: 'BREAKDOWN' })) : 0,
      M('Machine') ? timed(M('Machine').countDocuments({ isActive: { $ne: false }, nextMaintenanceAt: { $lt: new Date(tomorrow.getTime() + 7 * DAY) } })) : 0,
      M('BreakdownTicket') ? timed(M('BreakdownTicket').countDocuments({ status: { $in: ['OPEN', 'ASSIGNED', 'IN_PROGRESS'] } })) : 0,
      M('BreakdownTicket') ? timed(M('BreakdownTicket').countDocuments({ status: { $in: ['RESOLVED', 'CLOSED'] }, resolvedAt: { $gte: mStart, $lt: nextMonth } })) : 0,
    ]);
    return { breakdowns: down, pmDue, openTickets: open, closedThisMonth: closed, hint: 'Machines in breakdown now; preventive maintenance due within 7 days (or overdue); open breakdown tickets; tickets resolved this month.',
      links: { breakdowns: '/maintenance/machines', pmDue: '/maintenance/machines', openTickets: '/maintenance/tickets', closedThisMonth: '/maintenance/tickets' } };
  });
  const [finance, maintenance] = await Promise.all([financeTask, maintenanceTask]);

  /* ---------------- The production order tracker ---------------- */
  const tracker = await section('tracker', async () => {
    const live = orders.filter((o) => o.bucket !== 'DISPATCHED' || o.pendingValue > 0);
    live.sort((a, b) => (a.due ? a.due.getTime() : Infinity) - (b.due ? b.due.getTime() : Infinity) || String(a.so.number).localeCompare(String(b.so.number)));
    const top = live.slice(0, 8);
    const { deriveMany } = await import('./o2c/derive.js');
    const derived = new Map((top.length ? await deriveMany(top.map((o) => o.so._id)) : []).map((d) => [S(d.order._id), d]));
    return top.map((o) => {
      const d = derived.get(S(o.so._id));
      const counted = (d?.phases || []).reduce((t, p) => t + p.total, 0);
      const doneN = (d?.phases || []).reduce((t, p) => t + p.done, 0);
      const first = o.lines[0];
      return {
        _id: o.so._id, number: o.so.number, customer: o.so.customer?.name || null,
        product: first ? `${first.label}${o.lines.length > 1 ? ` +${o.lines.length - 1} more` : ''}` : '—',
        quantity: r2(o.lines.reduce((t, l) => t + l.qty, 0)), due: o.due,
        progress: counted ? Math.round((doneN / counted) * 100) : null,
        stage: d ? { code: d.current.code, name: d.current.name } : null,
        state: deliveryState({ due: o.due, today: now, bucket: o.bucket }), link: `/o2c/orders/${o.so._id}`,
      };
    });
  });

  /* ---------------- Needs your attention ---------------- */
  const attention = await section('attention', async () => {
    const delayed = orders.filter((o) => o.bucket !== 'DISPATCHED' && o.due && dayNo(o.due) < dayNo(now));
    const { pendingForUser } = await import('./approvalEngine.js');
    const mine = user ? await pendingForUser(user).catch(() => []) : [];
    return [
      { key: 'approvals', count: mine.length, text: 'documents waiting on your approval', link: '/approvals', tone: 'warn' },
      { key: 'delayed', count: delayed.length, text: 'orders past their committed delivery date', link: '/o2c', tone: 'alert' },
      { key: 'shortage', count: shortages?.items || 0, text: 'material items short on open work orders', link: '/inventory/shortages', tone: 'warn' },
      { key: 'quality', count: (quality?.ncrOpen || 0) + (quality?.reworkOpen || 0), text: 'QC failures in rework / NCRs open', link: '/quality/rework', tone: 'alert' },
      { key: 'receivables', count: receivables?.overdueInvoices || 0, amount: receivables?.overdue || 0, text: 'invoices overdue for payment', link: '/accounts/receivables?due=true', tone: 'alert' },
      { key: 'purchase', count: (purchase?.poPending || 0) + (purchase?.prPending || 0), text: 'purchase orders / requisitions awaiting approval', link: '/purchase/orders', tone: 'warn' },
      { key: 'breakdowns', count: maintenance?.breakdowns || 0, text: 'machines in breakdown', link: '/maintenance/tickets', tone: 'alert' },
    ];
  });

  const groups = [...new Set([
    ...(orderValue?.categories || []).map((c) => c.label),
    ...(production?.byCategory || []).map((c) => c.label),
  ])].filter((l) => l !== 'Others' && l !== 'Not grouped');

  return {
    asOf: now.toISOString(), today: istYmd(now), monthStart: istYmd(mStart), groups,
    kpis: { orderBook, salesMtd, production, onTimeDelivery: otd, shortages, receivables, qualityRejection: qualityRate, attendance },
    soStatus, orderValue, stock, purchase, quality, dispatch, finance, maintenance, tracker, attention,
    sectionErrors: errors,
  };
}

/**
 * Held for 30 seconds per person and plant scope, then served while a fresh one is worked out
 * behind the reader (DASHBOARD_STALE_SECONDS, five minutes by default) so nobody waits on a
 * figure that already exists. `fresh` — the refresh button — skips the cache and waits.
 */
export async function overview({ user, fresh = false }) {
  const scope = await currentPlantScope();
  const key = `dash:overview:${S(user?._id)}:${scope ? scope.ids.map(String).sort().join(',') : 'all'}`;
  const staleMs = Math.max(0, Number(process.env.DASHBOARD_STALE_SECONDS ?? 300)) * 1000;
  if (fresh) forget(key);
  return remember(key, 30_000, () => computeOverview({ user }), { staleMs, cacheable: data => !data.sectionErrors.length });
}

export default { overview, computeOverview, orderBucket, committedDate, deliveryState, categorySorter, SO_BUCKETS };
