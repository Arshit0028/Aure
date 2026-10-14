import { Router } from 'express';
import { crudRouter } from '../crudFactory.js';
import { StockMovement, StockLedgerEntry, StockBalance, CycleCount, Item, StockReservation } from '../../models/index.js';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { idempotent } from '../../middleware/idempotency.js';
import { asyncHandler, ok, parseQuery, paginate } from '../../utils/http.js';
import { notFound, badRequest } from '../../utils/errors.js';
import { withTransaction } from '../../config/db.js';
import { postMovementLine, availableQty, stockSnapshot, releaseReservation } from '../../services/stockService.js';
import { assertReadyToPost } from '../../services/documentFlow.js';
import { nextNumber } from '../../services/numberSeries.js';
import { recordAudit } from '../../services/audit.js';

const router = Router();

const MOVEMENT_MAP = {
  RECEIPT: { direction: 'IN', type: 'RECEIPT' },
  ISSUE: { direction: 'OUT', type: 'ISSUE' },
  ADJUSTMENT: { direction: null, type: 'ADJUSTMENT' },
  OPENING: { direction: 'IN', type: 'OPENING' },
  TRANSFER: { direction: null, type: 'TRANSFER' }
};

router.use('/movements', crudRouter({
  model: StockMovement, module: 'inventory', entityType: 'StockMovement',
  searchable: ['number', 'reason'], filters: ['type', 'status', 'fromWarehouse', 'toWarehouse'],
  populate: [{ path: 'fromWarehouse', select: 'code name' }, { path: 'toWarehouse', select: 'code name' }],
  detailPopulate: [{ path: 'lines.item', select: 'sku name' }],
  numberField: 'number',
  extend: (r) => {
    /** Posts receipt / issue / transfer / adjustment against the ledger in one transaction. */
    r.post('/:id/post', requirePermission('inventory.post'), idempotent, asyncHandler(async (req, res) => {
      const out = await withTransaction(async (session) => {
        const mv = await StockMovement.findById(req.params.id).session(session);
        if (!mv) throw notFound('Stock movement not found');
        assertReadyToPost(mv, 'stock movement');
        const cfg = MOVEMENT_MAP[mv.type];
        if (!cfg) throw badRequest(`Unsupported movement type ${mv.type}`);

        const context = {
          referenceType: 'StockMovement', referenceId: mv._id, referenceNumber: mv.number,
          user: req.user, remarks: mv.reason
        };

        for (const line of mv.lines) {
          if (mv.type === 'TRANSFER') {
            if (!mv.fromWarehouse || !mv.toWarehouse) throw badRequest('A transfer needs both a source and a destination warehouse');
            await postMovementLine({ ...context, item: line.item, warehouse: mv.fromWarehouse, batchNo: line.batchNo, serialNo: line.serialNo, direction: 'OUT', quantity: line.quantity, movementType: 'TRANSFER_OUT' }, session);
            await postMovementLine({ ...context, item: line.item, warehouse: mv.toWarehouse, bin: line.bin, batchNo: line.batchNo, serialNo: line.serialNo, direction: 'IN', quantity: line.quantity, unitCost: line.unitCost, movementType: 'TRANSFER_IN' }, session);
          } else if (mv.type === 'ADJUSTMENT') {
            const direction = line.quantity >= 0 ? 'IN' : 'OUT';
            await postMovementLine({ ...context, item: line.item, warehouse: mv.toWarehouse || mv.fromWarehouse, bin: line.bin, batchNo: line.batchNo, direction, quantity: Math.abs(line.quantity), unitCost: line.unitCost, movementType: 'ADJUSTMENT', allowNegative: true }, session);
          } else {
            const warehouse = cfg.direction === 'IN' ? (mv.toWarehouse || mv.fromWarehouse) : (mv.fromWarehouse || mv.toWarehouse);
            await postMovementLine({ ...context, item: line.item, warehouse, bin: line.bin, batchNo: line.batchNo, serialNo: line.serialNo, direction: cfg.direction, quantity: line.quantity, unitCost: line.unitCost, movementType: cfg.type }, session);
          }
        }

        mv.status = 'POSTED';
        mv.postedAt = new Date();
        mv.postedBy = req.user._id;
        await mv.save({ session });
        return mv;
      });
      ok(res, out);
    }));
  }
}));

router.get('/ledger', authenticate, requirePermission('inventory.read'), asyncHandler(async (req, res) => {
  const q = parseQuery(req, { searchable: ['referenceNumber', 'batchNo', 'serialNo'], allowed: ['item', 'warehouse', 'movementType', 'direction', 'referenceType', 'batchNo'] });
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
  const rows = await stockSnapshot({ warehouse: req.query.warehouse, itemType: req.query.itemType, materialGroup: group });
  ok(res, rows, { count: rows.length });
}));

router.get('/availability/:itemId', authenticate, requirePermission('inventory.read'), asyncHandler(async (req, res) =>
  ok(res, await availableQty(req.params.itemId, req.query.warehouse, req.query.batchNo))));

router.get('/low-stock', authenticate, requirePermission('inventory.read'), asyncHandler(async (req, res) => {
  const items = await Item.find({ isActive: true, $or: [{ reorderLevel: { $gt: 0 } }, { minStock: { $gt: 0 } }] }).lean();
  const balances = await StockBalance.aggregate([{ $group: { _id: '$item', qty: { $sum: '$quantity' } } }]);
  const map = new Map(balances.map((b) => [String(b._id), b.qty]));
  const rows = items
    .map((i) => ({ id: i._id, sku: i.sku, name: i.name, type: i.type, onHand: map.get(String(i._id)) || 0, reorderLevel: i.reorderLevel, minStock: i.minStock }))
    .filter((r) => r.onHand <= Math.max(r.reorderLevel, r.minStock));
  ok(res, rows, { count: rows.length });
}));

router.get('/aging', authenticate, requirePermission('inventory.read'), asyncHandler(async (req, res) => {
  const buckets = [30, 60, 90, 180];
  const now = Date.now();
  const rows = await StockLedgerEntry.aggregate([
    { $match: { direction: 'IN' } },
    { $group: { _id: { item: '$item', batch: '$batchNo' }, qty: { $sum: '$signedQuantity' }, lastIn: { $max: '$postedAt' } } },
    { $match: { qty: { $gt: 0 } } },
    { $lookup: { from: 'items', localField: '_id.item', foreignField: '_id', as: 'item' } },
    { $unwind: '$item' },
    { $project: { sku: '$item.sku', name: '$item.name', batchNo: '$_id.batch', qty: 1, lastIn: 1 } }
  ]);
  const aged = rows.map((r) => {
    const days = Math.floor((now - new Date(r.lastIn).getTime()) / 86400000);
    const bucket = days <= buckets[0] ? '0-30' : days <= buckets[1] ? '31-60' : days <= buckets[2] ? '61-90' : days <= buckets[3] ? '91-180' : '180+';
    return { ...r, days, bucket };
  });
  ok(res, aged, { count: aged.length });
}));

router.get('/dead-stock', authenticate, requirePermission('inventory.read'), asyncHandler(async (req, res) => {
  const days = Number(req.query.days || 180);
  const cutoff = new Date(Date.now() - days * 86400000);
  const rows = await StockBalance.find({ quantity: { $gt: 0 }, $or: [{ lastMovementAt: { $lt: cutoff } }, { lastMovementAt: null }] })
    .populate('item', 'sku name type').populate('warehouse', 'code name').lean();
  ok(res, rows, { thresholdDays: days, count: rows.length });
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

router.use('/cycle-counts', crudRouter({
  model: CycleCount, module: 'inventory', entityType: 'CycleCount',
  searchable: ['number'], filters: ['warehouse', 'status'], numberField: 'number',
  extend: (r) => {
    /** Turns counted variances into a posted adjustment movement. */
    r.post('/:id/apply', requirePermission('inventory.post'), idempotent, asyncHandler(async (req, res) => {
      const out = await withTransaction(async (session) => {
        const count = await CycleCount.findById(req.params.id).session(session);
        if (!count) throw notFound('Cycle count not found');
        if (count.status === 'POSTED') throw badRequest('This count has already been applied');

        const lines = [];
        for (const line of count.lines) {
          const variance = Number(line.countedQty || 0) - Number(line.systemQty || 0);
          line.variance = variance;
          if (variance !== 0) lines.push({ item: line.item, quantity: variance, batchNo: line.batchNo, remarks: line.remarks });
        }

        let movement = null;
        if (lines.length) {
          const [created] = await StockMovement.create([{
            number: await nextNumber('StockMovement'),
            type: 'ADJUSTMENT', toWarehouse: count.warehouse, lines,
            reason: `Cycle count ${count.number}`, status: 'DRAFT', createdBy: req.user._id
          }], session ? { session } : {});
          movement = created;
          for (const line of lines) {
            await postMovementLine({
              item: line.item, warehouse: count.warehouse, batchNo: line.batchNo,
              direction: line.quantity >= 0 ? 'IN' : 'OUT', quantity: Math.abs(line.quantity),
              movementType: 'ADJUSTMENT', referenceType: 'CycleCount', referenceId: count._id,
              referenceNumber: count.number, user: req.user, allowNegative: true, remarks: line.remarks
            }, session);
          }
          movement.status = 'POSTED';
          movement.postedAt = new Date();
          movement.postedBy = req.user._id;
          await movement.save({ session });
          count.adjustmentMovement = movement._id;
        }

        count.status = 'POSTED';
        await count.save({ session });
        await recordAudit({ action: 'POST', module: 'inventory', entityType: 'CycleCount', entityId: count._id, entityNumber: count.number, actor: req.user, message: `${lines.length} variance line(s) adjusted` }, session);
        return { cycleCount: count, adjustment: movement };
      });
      ok(res, out);
    }));
  }
}));

export default router;
