import { listWindow, listMeta } from '../../utils/listWindow.js';
import { batchPage } from '../../services/batchPage.js';
import { thresholdStock } from '../../services/thresholdStock.js';
import { Router } from 'express';
import { crudRouter } from '../crudFactory.js';
import { StockMovement, StockLedgerEntry, StockBalance, CycleCount, Item, StockReservation } from '../../models/index.js';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { idempotent } from '../../middleware/idempotency.js';
import { asyncHandler, ok, parseQuery, paginate } from '../../utils/http.js';
import { notFound, badRequest, conflict } from '../../utils/errors.js';
import { withTransaction } from '../../config/db.js';
import { postMovementLine, postOutbound, availableQty, availableQtyMany, stockSnapshot, releaseReservation } from '../../services/stockService.js';
import { assertReadyToPost } from '../../services/documentFlow.js';
import { nextNumber } from '../../services/numberSeries.js';
import { recordAudit } from '../../services/audit.js';

const router = Router();

/* Posted stock documents are the record behind ledger rows: edits and deletes only while DRAFT. */
const draftOnly = (what) => async (doc) => {
  if (doc.status && doc.status !== 'DRAFT') throw conflict(`This ${what} is ${String(doc.status).toLowerCase()} — it is on the stock ledger and can no longer be changed. Post a correcting movement instead.`);
};

const MOVEMENT_MAP = {
  RECEIPT: { direction: 'IN', type: 'RECEIPT' },
  ISSUE: { direction: 'OUT', type: 'ISSUE' },
  ADJUSTMENT: { direction: null, type: 'ADJUSTMENT' },
  OPENING: { direction: 'IN', type: 'OPENING' },
  TRANSFER: { direction: null, type: 'TRANSFER' }
};

/* Posts a draft movement to the ledger, inside the caller's transaction. */
async function postMovementDoc(mv, user, session) {
    assertReadyToPost(mv, 'stock movement');
    const cfg = MOVEMENT_MAP[mv.type];
    if (!cfg) throw badRequest(`Unsupported movement type ${mv.type}`);

    const context = {
      referenceType: 'StockMovement', referenceId: mv._id, referenceNumber: mv.number,
      user: user, remarks: mv.reason
    };

    if (!mv.lines.length) throw badRequest('This movement has no lines.');
    if (mv.type === 'TRANSFER') {
      if (!mv.fromWarehouse || !mv.toWarehouse) throw badRequest('A transfer needs both a source and a destination warehouse');
      if (String(mv.fromWarehouse) === String(mv.toWarehouse)) throw badRequest('A transfer has to go to a different store.');
    }
    if (mv.type === 'ADJUSTMENT' && String(mv.reason || '').trim().length < 5) throw badRequest('An adjustment needs its reason (at least 5 characters) — it is kept on the ledger.');
    for (const line of mv.lines) {
      if (!(Math.abs(Number(line.quantity)) > 0)) throw badRequest('Every line needs a quantity.');
      if (mv.type === 'TRANSFER') {
        /*
         * Out of the source FIFO (or the named batch), and into the destination in the same
         * batches at the cost each left at — a transfer moves goods, it does not change what
         * they cost. It used to take from the unnamed batch only (refusing batched stock) and
         * book the receipt at the destination's own average, so value appeared or vanished.
         */
        const outs = await postOutbound({ ...context, item: line.item, warehouse: mv.fromWarehouse, batchNo: line.batchNo, serialNo: line.serialNo, quantity: line.quantity, movementType: 'TRANSFER_OUT' }, session);
        for (const o of outs) {
          await postMovementLine({ ...context, item: line.item, warehouse: mv.toWarehouse, bin: line.bin, batchNo: o.batchNo || '', serialNo: line.serialNo, direction: 'IN', quantity: o.quantity, unitCost: o.unitCost, movementType: 'TRANSFER_IN' }, session);
        }
      } else if (mv.type === 'ADJUSTMENT') {
        const warehouse = mv.toWarehouse || mv.fromWarehouse;
        if (!warehouse) throw badRequest('Choose the store being adjusted.');
        /* A write-down takes what is there (FIFO) and never drives stock below zero. */
        if (line.quantity >= 0) await postMovementLine({ ...context, item: line.item, warehouse, bin: line.bin, batchNo: line.batchNo, direction: 'IN', quantity: line.quantity, unitCost: line.unitCost, movementType: 'ADJUSTMENT' }, session);
        else await postOutbound({ ...context, item: line.item, warehouse, bin: line.bin, batchNo: line.batchNo, quantity: Math.abs(line.quantity), movementType: 'ADJUSTMENT' }, session);
      } else if (cfg.direction === 'OUT') {
        await postOutbound({ ...context, item: line.item, warehouse: mv.fromWarehouse || mv.toWarehouse, bin: line.bin, batchNo: line.batchNo, serialNo: line.serialNo, quantity: line.quantity, movementType: cfg.type }, session);
      } else {
        const warehouse = mv.toWarehouse || mv.fromWarehouse;
        await postMovementLine({ ...context, item: line.item, warehouse, bin: line.bin, batchNo: line.batchNo, serialNo: line.serialNo, direction: 'IN', quantity: line.quantity, unitCost: line.unitCost, movementType: cfg.type }, session);
      }
    }

    mv.status = 'POSTED';
    mv.postedAt = new Date();
    mv.postedBy = user._id;
    await mv.save({ session });
    await recordAudit({ action: 'POST', module: 'inventory', entityType: 'StockMovement', entityId: mv._id, entityNumber: mv.number, actor: user,
      message: `${mv.type.toLowerCase()} posted: ${mv.lines.length} line(s)${mv.reason ? ` — ${mv.reason}` : ''}` }, session);
    return mv;
}

router.use('/movements', crudRouter({
  model: StockMovement, module: 'inventory', entityType: 'StockMovement',
  searchable: ['number', 'reason'], filters: ['type', 'status', 'fromWarehouse', 'toWarehouse'],
  populate: [{ path: 'fromWarehouse', select: 'code name' }, { path: 'toWarehouse', select: 'code name' }],
  detailPopulate: [{ path: 'lines.item', select: 'sku name' }],
  numberField: 'number',
  extend: (r) => {
    /*
     * Create and post in one transaction (the Transfer / adjust / count screen): a movement the
     * ledger refuses — not enough stock, no reason — is not left behind as a draft.
     */
    r.post('/post-new', requirePermission('inventory.create'), requirePermission('inventory.post'), idempotent, asyncHandler(async (req, res) => {
      const body = { ...req.body };
      for (const f of ['status', 'postedAt', 'postedBy', 'createdBy', 'updatedBy', '_id']) delete body[f];
      if (!['TRANSFER', 'ADJUSTMENT', 'RECEIPT', 'ISSUE', 'OPENING'].includes(body.type)) throw badRequest('Choose the kind of movement.');
      const number = await nextNumber('StockMovement');
      const out = await withTransaction(async (session) => {
        const [mv] = await StockMovement.create([{ ...body, number, status: 'DRAFT', createdBy: req.user._id }], session ? { session } : {});
        return postMovementDoc(mv, req.user, session);
      });
      ok(res, out);
    }));
    /** Posts receipt / issue / transfer / adjustment against the ledger in one transaction. */
    r.post('/:id/post', requirePermission('inventory.post'), idempotent, asyncHandler(async (req, res) => {
      const out = await withTransaction(async (session) => {
        const mv = await StockMovement.findById(req.params.id).session(session);
        if (!mv) throw notFound('Stock movement not found');
        return postMovementDoc(mv, req.user, session);
      });
      ok(res, out);
    }));
  },
  /* A posted movement is on the ledger: it is corrected by a new movement, never edited or removed. */
  beforeUpdate: draftOnly('stock movement'),
  beforeDelete: draftOnly('stock movement'),
}));

router.get('/ledger', authenticate, requirePermission('inventory.read'), asyncHandler(async (req, res) => {
  /* referenceId: the GRN page asks for its own entries — without it in the list the filter was dropped
     and every GRN showed the latest entries of all receipts (round 66). */
  const q = parseQuery(req, { searchable: ['referenceNumber', 'batchNo', 'serialNo'], allowed: ['item', 'warehouse', 'movementType', 'direction', 'referenceType', 'referenceId', 'batchNo'] });
  q.sort = { postedAt: -1 };
  if (req.query.from || req.query.to) {
    q.filter.postedAt = {};
    if (req.query.from) q.filter.postedAt.$gte = new Date(req.query.from);
    if (req.query.to) q.filter.postedAt.$lte = new Date(req.query.to);
    delete q.filter.createdAt;
  }
  const result = await paginate(StockLedgerEntry, q, [
    { path: 'item', select: 'sku name' },
    { path: 'warehouse', select: 'code name' },
    { path: 'postedBy', select: 'name' }
  ]);
  ok(res, result.data, result.meta);
}));

router.get('/balances', authenticate, requirePermission('inventory.read'), asyncHandler(async (req, res) => {
  const group = req.query.group && (req.query.group === 'none' || /^[a-f\d]{24}$/i.test(String(req.query.group))) ? String(req.query.group) : undefined;
  const window = listWindow(req.query);
  const snapshot = await stockSnapshot({
    warehouse: req.query.warehouse, itemType: req.query.itemType, materialGroup: group, compact: !!window,
  });
  if (!window) return ok(res, snapshot, { count: snapshot.length });
  const { rows, meta } = batchPage(snapshot, req.query, window);
  await Item.populate(rows.map(row => row.item), { path: 'materialGroup', select: 'code name', options: { lean: true } });
  ok(res, rows, meta);
}));

/* ---------------------------- Stock on Hand ---------------------------- */
const soh = () => import('../../services/stockOnHand.js');
const csvCell = (v) => { const t = v == null ? '' : String(v); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
router.get('/stock-on-hand', authenticate, requirePermission('inventory.read'), asyncHandler(async (req, res) => {
  const { stockOnHand } = await soh();
  const qy = req.query;
  const csv = qy.format === 'csv';
  const out = await stockOnHand({
    warehouse: qy.warehouse, group: qy.group, scope: ['materials', 'products', 'all'].includes(qy.scope) ? qy.scope : 'materials',
    type: qy.type, q: qy.q, filter: qy.filter, sort: qy.sort, page: qy.page, limit: csv ? 'all' : qy.limit,
  });
  if (!csv) return ok(res, out.rows, out.meta);
  const head = ['Code', 'Item', 'Group', 'UOM', 'Status', 'Low', 'On hand', 'Usable', 'Reserved', 'Available', 'Reorder level', 'On order', 'Issued', 'Returned', 'Received', 'Avg cost', 'Value', 'Stores', 'Last movement'];
  const lines = [head.join(',')].concat(out.rows.map((r) => [r.sku, r.name, r.materialGroup?.code || '', r.uom, r.status, r.low ? 'LOW' : '', r.onHand, r.usable, r.reserved, r.available, r.reorderLevel, r.onOrder, r.issued, r.returned, r.received, r.avgCost, r.value,
    r.stores.map((st) => `${st.warehouse?.code || ''}:${st.quantity}`).join(' '), r.lastMovementAt ? new Date(r.lastMovementAt).toISOString().slice(0, 10) : ''].map(csvCell).join(',')));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="stock-on-hand-${out.meta.filter}-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(`\ufeff${lines.join('\n')}`);
}));
router.get('/stock-on-hand/:itemId', authenticate, requirePermission('inventory.read'), asyncHandler(async (req, res) => {
  const { itemStock } = await soh();
  const out = await itemStock(req.params.itemId, { warehouse: req.query.warehouse, limit: req.query.limit });
  if (!out) throw notFound('Item not found');
  ok(res, out);
}));
/* The whole-store check: balances against the ledger, negatives, reservations. Read only. */
router.get('/reconciliation', authenticate, requirePermission('inventory.read'), asyncHandler(async (req, res) => {
  const { reconcile } = await soh();
  const out = await reconcile({ warehouse: req.query.warehouse });
  if (!out.ok) (await import('../../services/stockAlerts.js')).alertDiscrepancy(out, req.user).catch(() => {});
  ok(res, out);
}));

router.get('/availability/:itemId', authenticate, requirePermission('inventory.read'), asyncHandler(async (req, res) =>
  ok(res, await availableQty(req.params.itemId, req.query.warehouse, req.query.batchNo))));

/*
 * Free stock for a page of items at once.
 *
 * The item chooser shows what is actually on the shelf beside each row, and a
 * phone asking fifty times over a factory connection is a list that fills in
 * raggedly over several seconds. availableQtyMany already did this in one
 * query for internal callers; it only ever lacked a route.
 *
 * Capped at 200 ids: the chooser pages at 50, and an uncapped $in is a way to
 * ask the database for the whole stock ledger in one request.
 */
router.get('/availability', authenticate, requirePermission('inventory.read'), asyncHandler(async (req, res) => {
  const ids = String(req.query.items || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^[a-f\d]{24}$/i.test(s))
    .slice(0, 200);
  const map = await availableQtyMany(ids, req.query.warehouse || undefined);
  ok(res, Object.fromEntries(map));
}));

router.get('/low-stock', authenticate, requirePermission('inventory.read'), asyncHandler(async (req, res) => {
  const { rows, meta } = await thresholdStock(req.query, false);
  ok(res, rows, meta);
}));

router.get('/aging', authenticate, requirePermission('inventory.read'), asyncHandler(async (req, res) => {
  const buckets = [30, 60, 90, 180];
  const now = Date.now();
  const window = listWindow(req.query);
  const pipeline = [
    { $match: { direction: 'IN' } },
    { $group: { _id: { item: '$item', batch: '$batchNo' }, qty: { $sum: '$signedQuantity' }, lastIn: { $max: '$postedAt' } } },
    { $match: { qty: { $gt: 0 } } },
    { $lookup: { from: 'items', localField: '_id.item', foreignField: '_id', as: 'item' } },
    { $unwind: '$item' },
    { $project: { sku: '$item.sku', name: '$item.name', batchNo: '$_id.batch', qty: 1, lastIn: 1 } }
  ];
  // Count after the item join, which can remove missing master records.
  if (window) pipeline.push({ $facet: {
    rows: [{ $sort: { '_id.item': 1, '_id.batch': 1 } }, { $skip: window.skip }, { $limit: window.limit }],
    totals: [{ $count: 'n' }],
  } });
  const result = await StockLedgerEntry.aggregate(pipeline);
  const rows = window ? result[0].rows : result;
  const aged = rows.map((r) => {
    const days = Math.floor((now - new Date(r.lastIn).getTime()) / 86400000);
    const bucket = days <= buckets[0] ? '0-30' : days <= buckets[1] ? '31-60' : days <= buckets[2] ? '61-90' : days <= buckets[3] ? '91-180' : '180+';
    return { ...r, days, bucket };
  });
  ok(res, aged, listMeta(window, window ? result[0].totals[0]?.n || 0 : aged.length));
}));

router.get('/dead-stock', authenticate, requirePermission('inventory.read'), asyncHandler(async (req, res) => {
  const days = Number(req.query.days || 180);
  const cutoff = new Date(Date.now() - days * 86400000);
  const window = listWindow(req.query);
  const filter = { quantity: { $gt: 0 }, $or: [{ lastMovementAt: { $lt: cutoff } }, { lastMovementAt: null }] };
  const query = StockBalance.find(filter).populate('item', 'sku name type').populate('warehouse', 'code name').lean();
  if (window) query.sort({ lastMovementAt: 1, _id: 1 }).skip(window.skip).limit(window.limit);
  const [rows, total] = await Promise.all([query, window ? StockBalance.countDocuments(filter) : null]);
  ok(res, rows, { thresholdDays: days, ...listMeta(window, total ?? rows.length) });
}));

router.get('/reservations', authenticate, requirePermission('inventory.read'), asyncHandler(async (req, res) => {
  const q = parseQuery(req, { searchable: ['referenceNumber'], allowed: ['item', 'warehouse', 'referenceType', 'referenceId', 'status'] });
  const result = await paginate(StockReservation, q, [{ path: 'item', select: 'sku name' }]);
  ok(res, result.data, result.meta);
}));

router.delete('/reservations/:refType/:refId', authenticate, requirePermission('inventory.update'), asyncHandler(async (req, res) => {
  const count = await releaseReservation(req.params.refType, req.params.refId);
  ok(res, { released: count });
}));

/* Applies a stock count: posts its differences as one adjustment, inside the caller's transaction. */
async function applyCountDoc(count, user, session) {
    if (count.status === 'POSTED') throw badRequest('This count has already been applied');

    const lines = [];
    for (const line of count.lines) {
      if (line.countedQty == null || !(Number(line.countedQty) >= 0)) throw badRequest('Every counted line needs a counted quantity of zero or more.');
      /* The system figure at the count; read now when the count did not record it. */
      if (line.systemQty == null) line.systemQty = (await availableQty(line.item, count.warehouse, line.batchNo || undefined)).quantity;
      const variance = Number((Number(line.countedQty || 0) - Number(line.systemQty || 0)).toFixed(4));
      line.variance = variance;
      if (variance !== 0) lines.push({ item: line.item, quantity: variance, batchNo: line.batchNo, remarks: line.remarks });
    }

    let movement = null;
    if (lines.length) {
      const [created] = await StockMovement.create([{
        number: await nextNumber('StockMovement'),
        type: 'ADJUSTMENT', toWarehouse: count.warehouse, lines,
        reason: `Cycle count ${count.number}`, status: 'DRAFT', createdBy: user._id
      }], session ? { session } : {});
      movement = created;
      for (const line of lines) {
        const base = {
          item: line.item, warehouse: count.warehouse, batchNo: line.batchNo,
          movementType: 'ADJUSTMENT', referenceType: 'CycleCount', referenceId: count._id,
          referenceNumber: count.number, user: user, remarks: line.remarks || `Physical count ${count.number}`
        };
        /* Found more: in at the item's cost. Found less: out FIFO (or from the counted batch), never below zero. */
        if (line.quantity >= 0) await postMovementLine({ ...base, direction: 'IN', quantity: line.quantity }, session);
        else await postOutbound({ ...base, quantity: Math.abs(line.quantity) }, session);
      }
      movement.status = 'POSTED';
      movement.postedAt = new Date();
      movement.postedBy = user._id;
      await movement.save({ session });
      count.adjustmentMovement = movement._id;
    }

    count.status = 'POSTED';
    await count.save({ session });
    await recordAudit({ action: 'POST', module: 'inventory', entityType: 'CycleCount', entityId: count._id, entityNumber: count.number, actor: user, message: `${lines.length} variance line(s) adjusted` }, session);
    return { cycleCount: count, adjustment: movement };
}

/* The count records the system figure at the moment it is taken (see beforeCreate below). */
async function withSystemQty(payload) {
  if (!payload.warehouse) throw badRequest('Choose the store being counted.');
  payload.lines = await Promise.all((payload.lines || []).map(async (l) => (l.systemQty == null
    ? { ...l, systemQty: (await availableQty(l.item, payload.warehouse, l.batchNo || undefined)).quantity }
    : l)));
  return payload;
}

router.use('/cycle-counts', crudRouter({
  model: CycleCount, module: 'inventory', entityType: 'CycleCount',
  searchable: ['number'], filters: ['warehouse', 'status'], numberField: 'number',
  beforeUpdate: draftOnly('stock count'),
  beforeDelete: draftOnly('stock count'),
  /* The count records the system figure at the moment it is taken: the variance is counted − that,
     not counted − 0 (a count saved without it used to post the whole counted quantity again). */
  beforeCreate: async (payload) => { await withSystemQty(payload); },
  extend: (r) => {
    /* Count and apply in one transaction (the Transfer / adjust / count screen). */
    r.post('/apply-new', requirePermission('inventory.create'), requirePermission('inventory.post'), idempotent, asyncHandler(async (req, res) => {
      const body = { warehouse: req.body?.warehouse, date: req.body?.date, lines: (req.body?.lines || []).map((l) => ({ item: l.item, batchNo: l.batchNo, countedQty: l.countedQty, remarks: l.remarks })) };
      await withSystemQty(body);
      const number = await nextNumber('CycleCount');
      const out = await withTransaction(async (session) => {
        const [count] = await CycleCount.create([{ ...body, number, status: 'DRAFT', createdBy: req.user._id }], session ? { session } : {});
        return applyCountDoc(count, req.user, session);
      });
      ok(res, out);
    }));
    /** Turns counted variances into a posted adjustment movement. */
    r.post('/:id/apply', requirePermission('inventory.post'), idempotent, asyncHandler(async (req, res) => {
      const out = await withTransaction(async (session) => {
        const count = await CycleCount.findById(req.params.id).session(session);
        if (!count) throw notFound('Cycle count not found');
        return applyCountDoc(count, req.user, session);
      });
      ok(res, out);
    }));
  }
}));

export default router;
