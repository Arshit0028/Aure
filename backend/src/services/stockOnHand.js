import mongoose from 'mongoose';
import { StockBalance, StockLedgerEntry, StockReservation, Item } from '../models/index.js';
import { UNUSABLE_STORE_TYPES } from './stockService.js';
import { stockHistoryNeedsAll } from './performancePolicy.js';

/**
 * Stock on Hand — one row per item, read from the balances the ledger keeps (never recomputed into
 * them), plus what the ledger says moved. Definitions, the same on every screen:
 *
 *   On hand     physical quantity in every store (scrap, quarantine and WIP included)
 *   Usable      on hand in stores material can be issued from (not scrap, quarantine or WIP)
 *   Reserved    held for released work orders
 *   Available   usable − reserved: what can be issued now
 *   Issued      everything that has gone out to use (issues, production, MRO, gate passes out,
 *               deliveries, scrap) — transfers and adjustments are not issues
 *   On order    approved purchase orders not yet received
 *
 * Status of an item (exactly one): NEGATIVE (a balance below zero, or more reserved than usable),
 * ZERO (available exactly 0), AVAILABLE (available above 0). LOW is separate: a reorder level is
 * set and available is below it.
 */
const r4 = (n) => Math.round(Number(n || 0) * 1000000) / 1000000;
// Preserve the established reporting precision for average unit cost, not quantities.
const roundReportCost = (n) => Math.round(Number(n || 0) * 10000) / 10000;
const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const S = (v) => String(v?._id || v || '');
export const ISSUE_TYPES = ['ISSUE', 'PRODUCTION_CONSUME', 'MRO_ISSUE', 'GATE_PASS_OUT', 'SALES_DELIVERY', 'SCRAP'];
export const RECEIPT_TYPES = ['OPENING', 'RECEIPT', 'PRODUCTION_OUTPUT'];
export const RETURN_IN_TYPES = ['RETURN_IN', 'GATE_PASS_IN'];
export const FILTERS = ['all', 'available', 'zero', 'low', 'negative'];

const oid = (v) => new mongoose.Types.ObjectId(String(v));

function itemMatch({ scope = 'materials', group, type, q, itemIds }) {
  const m = { isActive: { $ne: false } };
  if (scope === 'materials') m.isProduct = { $ne: true };
  else if (scope === 'products') m.isProduct = true;
  if (group === 'none') m.$or = [{ materialGroup: null }, { materialGroup: { $exists: false } }];
  else if (group && mongoose.isValidObjectId(group)) m.materialGroup = oid(group);
  if (type) m.type = type;
  if (q) {
    const rx = new RegExp(String(q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    m.$and = [{ $or: [{ sku: rx }, { name: rx }] }];
  }
  if (itemIds) m._id = { $in: itemIds };
  return m;
}

async function onOrderByItem(itemIds) {
  const PurchaseOrder = mongoose.models.PurchaseOrder;
  if (!PurchaseOrder || (Array.isArray(itemIds) && !itemIds.length)) return new Map();
  const rows = await PurchaseOrder.aggregate([
    { $match: { status: { $in: ['APPROVED', 'PARTIAL'] }, poType: { $ne: 'SERVICE' }, ...(itemIds ? { 'lines.item': { $in: itemIds } } : {}) } },
    { $unwind: '$lines' },
    ...(itemIds ? [{ $match: { 'lines.item': { $in: itemIds } } }] : []),
    { $group: { _id: '$lines.item', open: { $sum: { $max: [0, { $subtract: [{ $subtract: [{ $ifNull: ['$lines.quantity', 0] }, { $ifNull: ['$lines.cancelledQty', 0] }] }, { $ifNull: ['$lines.receivedQty', 0] }] }] } } } },
  ]);
  return new Map(rows.map((r) => [S(r._id), r4(r.open)]));
}

async function movedByItem({ warehouse, itemIds }) {
  if (Array.isArray(itemIds) && !itemIds.length) return new Map();
  const match = {};
  if (warehouse) match.warehouse = oid(warehouse);
  if (itemIds) match.item = { $in: itemIds };
  const rows = await StockLedgerEntry.aggregate([
    { $match: match },
    { $group: {
      _id: '$item',
      issued: { $sum: { $cond: [{ $and: [{ $eq: ['$direction', 'OUT'] }, { $in: ['$movementType', ISSUE_TYPES] }] }, '$quantity', 0] } },
      returned: { $sum: { $cond: [{ $and: [{ $eq: ['$direction', 'IN'] }, { $in: ['$movementType', RETURN_IN_TYPES] }] }, '$quantity', 0] } },
      received: { $sum: { $cond: [{ $and: [{ $eq: ['$direction', 'IN'] }, { $in: ['$movementType', RECEIPT_TYPES] }] }, '$quantity', 0] } },
      lastMovementAt: { $max: '$postedAt' },
      movements: { $sum: 1 },
    } },
  ]);
  return new Map(rows.map((r) => [S(r._id), r]));
}

/** Pure: one item's figures and status from its balance rows. Tested. */
export function itemFigures(item, balances, { unusable = new Set() } = {}) {
  let onHand = 0; let usable = 0; let reserved = 0; let value = 0; let negativeRows = 0;
  const stores = new Map();
  for (const b of balances) {
    const q = Number(b.quantity || 0);
    onHand += q;
    reserved += Number(b.reserved || 0);
    value += Number(b.valuation || 0);
    if (q < -1e-9) negativeRows += 1;
    const wid = S(b.warehouse);
    if (!unusable.has(wid)) usable += q;
    const st = stores.get(wid) || { warehouse: b.warehouse?._id ? { _id: b.warehouse._id, code: b.warehouse.code, name: b.warehouse.name, type: b.warehouse.type } : { _id: b.warehouse }, quantity: 0, reserved: 0, value: 0, batches: 0 };
    st.quantity += q; st.reserved += Number(b.reserved || 0); st.value += Number(b.valuation || 0);
    if (Math.abs(q) > 1e-9) st.batches += 1;
    stores.set(wid, st);
  }
  onHand = r4(onHand); usable = r4(usable); reserved = r4(reserved); value = r2(value);
  const available = r4(usable - reserved);
  const reorderLevel = Number(item.reorderLevel || 0) || Number(item.minStock || 0);
  const status = negativeRows > 0 || available < -1e-9 ? 'NEGATIVE' : Math.abs(available) <= 1e-9 ? 'ZERO' : 'AVAILABLE';
  const low = reorderLevel > 0 && available < reorderLevel - 1e-9;
  return {
    onHand, usable, reserved, available, value,
    avgCost: onHand > 1e-9 ? roundReportCost(value / onHand) : Number(item.movingAverageCost || 0),
    reorderLevel, status, low,
    negativeReason: negativeRows > 0 ? `${negativeRows} balance${negativeRows === 1 ? '' : 's'} below zero` : available < -1e-9 ? 'More reserved than is in usable stores' : null,
    stores: [...stores.values()].filter((s) => Math.abs(s.quantity) > 1e-9 || s.reserved > 0)
      .map((s) => ({ ...s, quantity: r4(s.quantity), reserved: r4(s.reserved), value: r2(s.value) }))
      .sort((a, b) => b.quantity - a.quantity),
  };
}

export const matchesFilter = (row, filter) => (
  filter === 'available' ? row.status === 'AVAILABLE'
    : filter === 'zero' ? row.status === 'ZERO'
      : filter === 'negative' ? row.status === 'NEGATIVE'
        : filter === 'low' ? row.low
          : true);

async function unusableStores() {
  const Warehouse = mongoose.models.Warehouse;
  const rows = Warehouse ? await Warehouse.find({ type: { $in: UNUSABLE_STORE_TYPES } }).select('_id').lean() : [];
  return new Set(rows.map((w) => S(w._id)));
}

/**
 * The list. Every active item in scope appears — with no balance it is zero stock, which is the
 * point of the Zero filter (the balances page only ever listed items that had a balance row).
 */
export async function stockOnHand({ warehouse, group, scope, type, q, filter = 'all', sort = 'name', page = 1, limit = 50 } = {}) {
  const items = await Item.find(itemMatch({ scope, group, type, q }))
    .select('sku name type uom materialGroup reorderLevel minStock movingAverageCost').lean();
  const ids = items.map((i) => i._id);
  const balFilter = { item: { $in: ids } };
  if (warehouse && mongoose.isValidObjectId(warehouse)) balFilter.warehouse = oid(warehouse);
  const historyAll = stockHistoryNeedsAll(sort);
  const movementWarehouse = mongoose.isValidObjectId(warehouse) ? warehouse : null;
  const [balances, moved, unusable] = await Promise.all([
    ids.length ? StockBalance.find(balFilter).select('item warehouse quantity reserved valuation').populate('warehouse', 'code name type').lean() : [],
    historyAll ? movedByItem({ warehouse: movementWarehouse, itemIds: ids }) : new Map(),
    ids.length ? unusableStores() : new Set(),
  ]);
  const byItem = new Map();
  for (const b of balances) { const k = S(b.item); if (!byItem.has(k)) byItem.set(k, []); byItem.get(k).push(b); }
  const all = items.map((i) => {
    const f = itemFigures(i, byItem.get(S(i._id)) || [], { unusable });
    const m = moved.get(S(i._id));
    return {
      _id: i._id, sku: i.sku, name: i.name, type: i.type, uom: i.uom, materialGroup: i.materialGroup,
      ...f,
      issued: r4(m?.issued), returned: r4(m?.returned), received: r4(m?.received), lastMovementAt: m?.lastMovementAt || null, movements: m?.movements || 0,
      onOrder: 0,
    };
  });
  const counts = Object.fromEntries(FILTERS.map((k) => [k, all.filter((r) => matchesFilter(r, k)).length]));
  const f = FILTERS.includes(filter) ? filter : 'all';
  const rows = all.filter((r) => matchesFilter(r, f));
  const sorters = {
    name: (a, b) => String(a.name).localeCompare(String(b.name)),
    available: (a, b) => a.available - b.available,
    value: (a, b) => b.value - a.value,
    issued: (a, b) => b.issued - a.issued,
    recent: (a, b) => new Date(b.lastMovementAt || 0) - new Date(a.lastMovementAt || 0),
  };
  rows.sort(sorters[sort] || sorters.name);
  const totals = {
    value: r2(rows.reduce((a, r) => a + r.value, 0)), onHand: r4(rows.reduce((a, r) => a + r.onHand, 0)),
    reserved: r4(rows.reduce((a, r) => a + r.reserved, 0)), items: rows.length,
  };
  const per = limit === 'all' ? rows.length || 1 : Math.min(Math.max(Number(limit) || 50, 1), 500);
  const pages = Math.max(1, Math.ceil(rows.length / per));
  const p = Math.min(Math.max(Number(page) || 1, 1), pages);
  const visible = rows.slice((p - 1) * per, p * per);
  const pageIds = visible.map(r => r._id);
  // History and on-order quantities are display-only for non-history sorts.
  // Every balance-derived filter, count and total still uses the full matching dataset.
  // Neither label affects sorting, filtering or totals. Resolve the references
  // once for the requested page alongside movement data. CSV uses every row.
  const [pageMoved, onOrder] = await Promise.all([
    historyAll ? moved : movedByItem({ warehouse: movementWarehouse, itemIds: pageIds }),
    onOrderByItem(pageIds),
    visible.length ? Item.populate(visible, [
      { path: 'uom', select: 'code', options: { lean: true } },
      { path: 'materialGroup', select: 'code name', options: { lean: true } },
    ]) : null,
  ]);
  for (const row of visible) {
    row.uom = row.uom?.code || '';
    const group = row.materialGroup;
    row.materialGroup = group ? { _id: group._id, code: group.code, name: group.name } : null;
    const m = pageMoved.get(S(row._id));
    Object.assign(row, { issued: r4(m?.issued), returned: r4(m?.returned), received: r4(m?.received), lastMovementAt: m?.lastMovementAt || null, movements: m?.movements || 0, onOrder: onOrder.get(S(row._id)) || 0 });
  }
  return { rows: visible, meta: { page: p, pages, total: rows.length, limit: per, filter: f, counts, totals } };
}

/**
 * One item: each store and batch, reservations, the movement history, and a check that the
 * balances equal the sum of the ledger (read only — a difference is reported, never "fixed").
 */
export async function itemStock(itemId, { warehouse, limit = 200 } = {}) {
  if (!mongoose.isValidObjectId(itemId)) return null;
  const item = await Item.findById(itemId).select('sku name type uom materialGroup reorderLevel minStock maxStock reorderQty movingAverageCost isProduct')
    .populate('uom', 'code name').populate('materialGroup', 'code name').lean();
  if (!item) return null;
  const bf = { item: item._id };
  if (warehouse && mongoose.isValidObjectId(warehouse)) bf.warehouse = oid(warehouse);
  const [balances, unusable, moved, onOrder, reservations, ledger, ledgerSums] = await Promise.all([
    StockBalance.find(bf).populate('warehouse', 'code name type').lean(),
    unusableStores(),
    movedByItem({ warehouse: bf.warehouse, itemIds: [item._id] }),
    onOrderByItem([item._id]),
    StockReservation.find({ item: item._id, status: 'ACTIVE' }).sort({ createdAt: -1 }).lean(),
    StockLedgerEntry.find(bf).sort({ postedAt: -1, _id: -1 }).limit(Math.min(Number(limit) || 200, 1000))
      .populate('warehouse', 'code name').populate('postedBy', 'name').lean(),
    StockLedgerEntry.aggregate([{ $match: bf }, { $group: { _id: { w: '$warehouse', b: { $ifNull: ['$batchNo', ''] } }, q: { $sum: '$signedQuantity' }, n: { $sum: 1 } } }]),
  ]);
  const f = itemFigures(item, balances, { unusable });
  const sums = new Map(ledgerSums.map((x) => [`${S(x._id.w)}|${x._id.b || ''}`, r4(x.q)]));
  const mismatches = [];
  for (const b of balances) {
    const k = `${S(b.warehouse)}|${b.batchNo || ''}`;
    const l = sums.get(k) ?? 0;
    if (r4(l) !== r4(b.quantity)) mismatches.push({ warehouse: b.warehouse?.code, batchNo: b.batchNo || '', ledger: l, balance: r4(b.quantity) });
    sums.delete(k);
  }
  for (const [k, q] of sums) if (Math.abs(q) > 1e-9) mismatches.push({ warehouse: k.split('|')[0], batchNo: k.split('|')[1], ledger: q, balance: 0 });
  const m = moved.get(S(item._id));
  const batches = balances.filter((b) => Math.abs(Number(b.quantity || 0)) > 1e-9)
    .map((b) => ({ warehouse: b.warehouse?.code, warehouseId: b.warehouse?._id, batchNo: b.batchNo || '', quantity: r4(b.quantity), reserved: r4(b.reserved), avgCost: r4(b.avgCost), value: r2(b.valuation), lastMovementAt: b.lastMovementAt }))
    .sort((a, b) => String(a.warehouse).localeCompare(String(b.warehouse)) || String(a.batchNo).localeCompare(String(b.batchNo)));
  return {
    item: { _id: item._id, sku: item.sku, name: item.name, type: item.type, uom: item.uom?.code || '', materialGroup: item.materialGroup, reorderLevel: item.reorderLevel || 0, minStock: item.minStock || 0, maxStock: item.maxStock || 0, reorderQty: item.reorderQty || 0, isProduct: Boolean(item.isProduct) },
    ...f,
    issued: r4(m?.issued), returned: r4(m?.returned), received: r4(m?.received), lastMovementAt: m?.lastMovementAt || null, movements: m?.movements || 0,
    onOrder: onOrder.get(S(item._id)) || 0,
    batches,
    reservations: reservations.map((r) => ({ _id: r._id, referenceType: r.referenceType, referenceId: r.referenceId, referenceNumber: r.referenceNumber, quantity: r4(r.quantity), consumed: r4(r.consumed), open: r4(r.quantity - (r.consumed || 0)), warehouse: r.warehouse, createdAt: r.createdAt })),
    history: ledger.map((e) => ({ _id: e._id, postedAt: e.postedAt, movementType: e.movementType, direction: e.direction, quantity: e.quantity, signedQuantity: e.signedQuantity, unitCost: e.unitCost, value: e.value, balanceAfter: e.balanceAfter, warehouse: e.warehouse?.code, batchNo: e.batchNo || '', referenceType: e.referenceType, referenceId: e.referenceId, referenceNumber: e.referenceNumber, postedBy: e.postedBy?.name || '', remarks: e.remarks || '' })),
    ledgerCheck: { ok: mismatches.length === 0, mismatches },
  };
}

/**
 * Whole-store check, read only: every balance against the sum of its ledger rows (quantity and
 * value), balances below zero, reserved figures against the open reservations behind them, and
 * reservations larger than the stock. Nothing is changed — a difference is shown with what the
 * ledger says, to be corrected by a posted, reasoned adjustment.
 */
export async function reconcile({ warehouse } = {}) {
  const bf = {};
  if (warehouse && mongoose.isValidObjectId(warehouse)) bf.warehouse = oid(warehouse);
  const [rawBalances, ledger, res] = await Promise.all([
    StockBalance.find(bf).lean(),
    StockLedgerEntry.aggregate([{ $match: bf }, { $group: { _id: { i: '$item', w: '$warehouse', b: { $ifNull: ['$batchNo', ''] } }, q: { $sum: '$signedQuantity' }, v: { $sum: { $cond: [{ $eq: ['$direction', 'IN'] }, '$value', { $multiply: ['$value', -1] }] } }, n: { $sum: 1 } } }]),
    StockReservation.aggregate([{ $match: { status: 'ACTIVE', ...(bf.warehouse ? { warehouse: bf.warehouse } : {}) } }, { $group: { _id: { i: '$item', w: '$warehouse' }, open: { $sum: { $subtract: ['$quantity', { $ifNull: ['$consumed', 0] }] } } } }]),
  ]);
  /* Keyed on the raw ids: a populated reference that no longer resolves (an item removed from the
     masters) must not turn into "null" and look like a mismatch — it is reported as an orphan. */
  const itemIds = [...new Set(rawBalances.map((b) => S(b.item)))].map(oid);
  const Warehouse = mongoose.models.Warehouse;
  const [itemDocs, whDocs] = await Promise.all([
    Item.find({ _id: { $in: itemIds } }).select('sku name').lean(),
    Warehouse ? Warehouse.find({}).select('code').lean() : [],
  ]);
  const itemOf = new Map(itemDocs.map((i) => [S(i._id), i]));
  const whOf = new Map(whDocs.map((w) => [S(w._id), w]));
  const balances = rawBalances;
  const key = (i, w, b) => `${S(i)}|${S(w)}|${b || ''}`;
  const lm = new Map(ledger.map((x) => [key(x._id.i, x._id.w, x._id.b), x]));
  const label = (b) => { const it = itemOf.get(S(b.item)); return { item: it ? `${it.sku} ${it.name}` : `(item ${S(b.item)} not in the masters)`, itemId: S(b.item), warehouse: whOf.get(S(b.warehouse))?.code || S(b.warehouse), batchNo: b.batchNo || '' }; };
  const quantity = []; const value = []; const negative = []; const overReserved = []; const reservedMismatch = []; const orphan = [];
  const reservedByIW = new Map();
  for (const b of balances) {
    if (!itemOf.has(S(b.item)) && Math.abs(Number(b.quantity || 0)) > 1e-9) orphan.push({ ...label(b), balance: r4(b.quantity), value: r2(b.valuation) });
    const l = lm.get(key(b.item, b.warehouse, b.batchNo));
    lm.delete(key(b.item, b.warehouse, b.batchNo));
    const lq = r4(l?.q); const bq = r4(b.quantity);
    if (lq !== bq) quantity.push({ ...label(b), ledger: lq, balance: bq, difference: r4(bq - lq) });
    if (r2(l?.v) !== r2(b.valuation)) value.push({ ...label(b), ledger: r2(l.v), balance: r2(b.valuation) });
    if (bq < -1e-9) negative.push({ ...label(b), balance: bq });
    const iw = `${S(b.item)}|${S(b.warehouse)}`;
    reservedByIW.set(iw, { sum: r4((reservedByIW.get(iw)?.sum || 0) + Number(b.reserved || 0)), physical: r4((reservedByIW.get(iw)?.physical || 0) + bq), b });
  }
  const missingBalance = [...lm.values()].filter((x) => r4(x.q) !== 0 || r2(x.v) !== 0).map((x) => ({ itemId: x._id.i, warehouseId: x._id.w, batchNo: x._id.b || '', ledger: r4(x.q) }));
  const resMap = new Map(res.map((x) => [`${S(x._id.i)}|${S(x._id.w)}`, r4(x.open)]));
  for (const [iw, { sum, physical, b }] of reservedByIW) {
    if (sum > Math.max(0, physical)) overReserved.push({ ...label(b), batchNo: undefined, reserved: sum, balance: physical });
    const open = resMap.get(iw) || 0;
    if (r4(open) !== r4(sum)) reservedMismatch.push({ ...label(b), batchNo: undefined, reservedOnBalance: sum, openReservations: open });
    resMap.delete(iw);
  }
  for (const [iw, open] of resMap) if (open > 1e-9) reservedMismatch.push({ itemId: iw.split('|')[0], warehouseId: iw.split('|')[1], reservedOnBalance: 0, openReservations: open });
  const issues = quantity.length + value.length + negative.length + overReserved.length + reservedMismatch.length + missingBalance.length + orphan.length;
  return {
    checkedAt: new Date(), balances: balances.length, ledgerGroups: ledger.length, ok: issues === 0, issues,
    quantity, value, negative, overReserved, reservedMismatch, missingBalance, orphan,
  };
}

export default { stockOnHand, itemStock, reconcile, itemFigures, matchesFilter };
