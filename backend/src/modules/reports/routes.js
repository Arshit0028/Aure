import { customerLookup } from '../../services/customerPlant.js';
import { Router } from 'express';
import dayjs from 'dayjs';
import {
  SalesOrder, SalesInvoice, PurchaseOrder, Grn, StockLedgerEntry, StockBalance,
  WorkOrder, ProductionEntry, Inspection, Bom, Machine, BreakdownTicket, Item
} from '../../models/index.js';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { round2 } from '../../utils/totals.js';

const router = Router();
router.use(authenticate, requirePermission('reports.read'));

const range = (req) => {
  const from = req.query.from ? new Date(req.query.from) : dayjs().subtract(90, 'day').toDate();
  const to = req.query.to ? new Date(req.query.to) : new Date();
  return { from, to };
};

router.get('/sales-by-customer', asyncHandler(async (req, res) => {
  const { from, to } = range(req);
  const rows = await SalesInvoice.aggregate([
    { $match: { status: { $in: ['POSTED', 'CLOSED', 'PARTIAL'] }, date: { $gte: from, $lte: to } } },
    { $group: { _id: '$customer', owners: { $addToSet: { $ifNull: ['$plant', null] } }, invoices: { $sum: 1 }, revenue: { $sum: '$subTotal' }, tax: { $sum: '$taxTotal' }, total: { $sum: '$grandTotal' }, outstanding: { $sum: '$outstanding' } } },
    customerLookup('_id', 'customer'),
    { $unwind: '$customer' },
    { $project: { code: '$customer.code', name: '$customer.name', invoices: 1, revenue: 1, tax: 1, total: 1, outstanding: 1 } },
    { $sort: { total: -1 } }
  ]);
  ok(res, rows, { from, to });
}));

router.get('/sales-by-product', asyncHandler(async (req, res) => {
  const { from, to } = range(req);
  const rows = await SalesInvoice.aggregate([
    { $match: { status: { $in: ['POSTED', 'CLOSED', 'PARTIAL'] }, date: { $gte: from, $lte: to } } },
    { $unwind: '$lines' },
    { $group: { _id: '$lines.item', qty: { $sum: '$lines.quantity' }, revenue: { $sum: '$lines.lineTotal' } } },
    { $lookup: { from: 'items', localField: '_id', foreignField: '_id', as: 'item' } },
    { $unwind: '$item' },
    { $project: { sku: '$item.sku', name: '$item.name', qty: 1, revenue: 1 } },
    { $sort: { revenue: -1 } }
  ]);
  ok(res, rows, { from, to });
}));

router.get('/purchase-by-supplier', asyncHandler(async (req, res) => {
  const { from, to } = range(req);
  const rows = await PurchaseOrder.aggregate([
    { $match: { date: { $gte: from, $lte: to }, status: { $nin: ['DRAFT', 'CANCELLED'] } } },
    { $group: { _id: '$supplier', orders: { $sum: 1 }, value: { $sum: '$grandTotal' } } },
    { $lookup: { from: 'suppliers', localField: '_id', foreignField: '_id', as: 'supplier' } },
    { $unwind: '$supplier' },
    { $project: { code: '$supplier.code', name: '$supplier.name', orders: 1, value: 1, onTimeDeliveryPct: '$supplier.onTimeDeliveryPct', qualityRejectPct: '$supplier.qualityRejectPct' } },
    { $sort: { value: -1 } }
  ]);
  ok(res, rows, { from, to });
}));

router.get('/stock-summary', asyncHandler(async (req, res) => {
  const rows = await StockBalance.aggregate([
    { $group: { _id: '$item', qty: { $sum: '$quantity' }, reserved: { $sum: '$reserved' }, value: { $sum: '$valuation' } } },
    { $lookup: { from: 'items', localField: '_id', foreignField: '_id', as: 'item' } },
    { $unwind: '$item' },
    { $project: { sku: '$item.sku', name: '$item.name', type: '$item.type', qty: 1, reserved: 1, free: { $subtract: ['$qty', '$reserved'] }, value: 1, reorderLevel: '$item.reorderLevel' } },
    { $sort: { value: -1 } }
  ]);
  ok(res, rows, { totalValue: round2(rows.reduce((s, r) => s + r.value, 0)) });
}));

router.get('/stock-movement', asyncHandler(async (req, res) => {
  const { from, to } = range(req);
  const rows = await StockLedgerEntry.aggregate([
    { $match: { postedAt: { $gte: from, $lte: to } } },
    { $group: { _id: { item: '$item', type: '$movementType' }, qty: { $sum: '$quantity' }, value: { $sum: '$value' } } },
    { $lookup: { from: 'items', localField: '_id.item', foreignField: '_id', as: 'item' } },
    { $unwind: '$item' },
    { $project: { sku: '$item.sku', name: '$item.name', movementType: '$_id.type', qty: 1, value: 1 } },
    { $sort: { sku: 1 } }
  ]);
  ok(res, rows, { from, to });
}));

router.get('/work-order-status', asyncHandler(async (req, res) => {
  const rows = await WorkOrder.aggregate([
    { $group: { _id: '$status', count: { $sum: 1 }, qty: { $sum: '$quantity' }, produced: { $sum: '$producedQty' } } },
    { $sort: { _id: 1 } }
  ]);
  const list = await WorkOrder.find({ status: { $in: ['RELEASED', 'PARTIAL', 'IN_PROGRESS'] } })
    .populate('item', 'sku name').select('number quantity producedQty scrapQty plannedEnd status priority').sort({ plannedEnd: 1 }).lean();
  ok(res, { summary: rows, open: list.map((w) => ({ ...w, overdue: w.plannedEnd ? dayjs(w.plannedEnd).isBefore(dayjs()) : false })) });
}));

router.get('/production-output', asyncHandler(async (req, res) => {
  const { from, to } = range(req);
  const rows = await ProductionEntry.aggregate([
    { $match: { status: 'POSTED', date: { $gte: from, $lte: to } } },
    { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$date' } }, ok: { $sum: '$okQty' }, scrap: { $sum: '$scrapQty' }, rework: { $sum: '$reworkQty' }, downtime: { $sum: '$downtimeMinutes' } } },
    { $sort: { _id: 1 } }
  ]);
  ok(res, rows.map((r) => ({ date: r._id, ...r, _id: undefined })), { from, to });
}));

router.get('/scrap-analysis', asyncHandler(async (req, res) => {
  const { from, to } = range(req);
  const rows = await ProductionEntry.aggregate([
    { $match: { status: 'POSTED', date: { $gte: from, $lte: to }, scrapQty: { $gt: 0 } } },
    { $lookup: { from: 'workorders', localField: 'workOrder', foreignField: '_id', as: 'wo' } },
    { $unwind: '$wo' },
    { $group: { _id: '$wo.item', scrap: { $sum: '$scrapQty' }, ok: { $sum: '$okQty' } } },
    { $lookup: { from: 'items', localField: '_id', foreignField: '_id', as: 'item' } },
    { $unwind: '$item' },
    { $project: { sku: '$item.sku', name: '$item.name', scrap: 1, ok: 1, scrapPct: { $cond: [{ $gt: [{ $add: ['$ok', '$scrap'] }, 0] }, { $multiply: [{ $divide: ['$scrap', { $add: ['$ok', '$scrap'] }] }, 100] }, 0] } } },
    { $sort: { scrap: -1 } }
  ]);
  ok(res, rows, { from, to });
}));

router.get('/downtime-analysis', asyncHandler(async (req, res) => {
  const { from, to } = range(req);
  const rows = await ProductionEntry.aggregate([
    { $match: { status: 'POSTED', date: { $gte: from, $lte: to }, downtimeMinutes: { $gt: 0 } } },
    { $group: { _id: '$downtimeReason', minutes: { $sum: '$downtimeMinutes' }, events: { $sum: 1 } } },
    { $sort: { minutes: -1 } }
  ]);
  ok(res, rows.map((r) => ({ reason: r._id || 'Unspecified', minutes: r.minutes, events: r.events })), { from, to });
}));

router.get('/machine-utilisation', asyncHandler(async (req, res) => {
  const { from, to } = range(req);
  const windowMinutes = (to - from) / 60000;
  const rows = await ProductionEntry.aggregate([
    { $match: { status: 'POSTED', date: { $gte: from, $lte: to }, machine: { $ne: null } } },
    { $group: { _id: '$machine', run: { $sum: '$runMinutes' }, downtime: { $sum: '$downtimeMinutes' }, output: { $sum: '$okQty' } } },
    { $lookup: { from: 'machines', localField: '_id', foreignField: '_id', as: 'machine' } },
    { $unwind: '$machine' },
    { $project: { code: '$machine.code', name: '$machine.name', run: 1, downtime: 1, output: 1 } }
  ]);
  ok(res, rows.map((r) => ({ ...r, utilisationPct: windowMinutes ? Number(((r.run / windowMinutes) * 100).toFixed(1)) : 0 })), { from, to });
}));

router.get('/qc-rejection', asyncHandler(async (req, res) => {
  const { from, to } = range(req);
  const rows = await Inspection.aggregate([
    { $match: { status: 'POSTED', createdAt: { $gte: from, $lte: to } } },
    { $group: { _id: { stage: '$stage', item: '$item' }, accepted: { $sum: '$acceptedQty' }, rejected: { $sum: '$rejectedQty' } } },
    { $lookup: { from: 'items', localField: '_id.item', foreignField: '_id', as: 'item' } },
    { $unwind: '$item' },
    { $project: { stage: '$_id.stage', sku: '$item.sku', name: '$item.name', accepted: 1, rejected: 1, rejectionPct: { $cond: [{ $gt: [{ $add: ['$accepted', '$rejected'] }, 0] }, { $multiply: [{ $divide: ['$rejected', { $add: ['$accepted', '$rejected'] }] }, 100] }, 0] } } },
    { $sort: { rejectionPct: -1 } }
  ]);
  ok(res, rows, { from, to });
}));

/* Approved and superseded (obsolete) versions: a replaced version still has the work orders that
   were built to it, and leaving it out made its usage look like zero. One grouped count, not a
   query per BOM. */
router.get('/bom-usage', asyncHandler(async (req, res) => {
  const boms = await Bom.find({ status: { $in: ['APPROVED', 'OBSOLETE'] } }).populate('item', 'sku name').lean();
  const counts = new Map((await WorkOrder.aggregate([{ $match: { bom: { $in: boms.map((b) => b._id) } } }, { $group: { _id: '$bom', n: { $sum: 1 } } }])).map((x) => [String(x._id), x.n]));
  const rows = boms.map((b) => ({ bom: b.code, number: b.number, version: b.version, status: b.status, item: b.item?.sku, name: b.item?.name, components: b.components.length, workOrders: counts.get(String(b._id)) || 0, estimatedCost: round2(b.estimatedMaterialCost + b.estimatedOperationCost) }));
  ok(res, rows.sort((a, b) => b.workOrders - a.workOrders));
}));

/** Planned (BOM) vs actual (issued) material consumption per work order. */
router.get('/material-variance', asyncHandler(async (req, res) => {
  const wos = await WorkOrder.find({ status: { $in: ['PARTIAL', 'COMPLETED', 'CLOSED'] } }).populate('components.item', 'sku name').lean();
  const rows = [];
  for (const wo of wos) {
    for (const c of wo.components) {
      const variance = round2((c.issuedQty || 0) - (c.returnedQty || 0) - c.requiredQty);
      if (variance !== 0) {
        rows.push({
          workOrder: wo.number, sku: c.item?.sku, name: c.item?.name,
          planned: c.requiredQty, issued: c.issuedQty || 0, returned: c.returnedQty || 0,
          variance, variancePct: c.requiredQty ? Number(((variance / c.requiredQty) * 100).toFixed(1)) : null
        });
      }
    }
  }
  ok(res, rows.sort((a, b) => Math.abs(b.variance) - Math.abs(a.variance)));
}));

router.get('/gst-summary', asyncHandler(async (req, res) => {
  const { from, to } = range(req);
  const [outward, inward] = await Promise.all([
    SalesInvoice.aggregate([
      { $match: { status: { $in: ['POSTED', 'CLOSED', 'PARTIAL'] }, date: { $gte: from, $lte: to } } },
      { $group: { _id: null, taxable: { $sum: '$subTotal' }, tax: { $sum: '$taxTotal' }, total: { $sum: '$grandTotal' }, count: { $sum: 1 } } }
    ]),
    (await import('../../models/index.js')).VendorBill.aggregate([
      { $match: { status: { $in: ['POSTED', 'CLOSED', 'PARTIAL'] }, date: { $gte: from, $lte: to } } },
      { $group: { _id: null, taxable: { $sum: '$subTotal' }, tax: { $sum: '$taxTotal' }, total: { $sum: '$grandTotal' }, count: { $sum: 1 } } }
    ])
  ]);
  const o = outward[0] || { taxable: 0, tax: 0, total: 0, count: 0 };
  const i = inward[0] || { taxable: 0, tax: 0, total: 0, count: 0 };
  ok(res, {
    outwardSupplies: o, inwardSupplies: i,
    netTaxPayable: round2(o.tax - i.tax),
    note: 'Summary figures only. Return-ready GSTR filing needs place-of-supply and HSN breakups — see the deployment checklist.'
  }, { from, to });
}));

router.get('/supplier-performance', asyncHandler(async (req, res) => {
  const grns = await Grn.find({ status: 'POSTED' }).populate('supplier', 'code name').lean();
  const map = new Map();
  for (const g of grns) {
    const key = String(g.supplier?._id);
    const row = map.get(key) || { code: g.supplier?.code, name: g.supplier?.name, receipts: 0, received: 0, rejected: 0 };
    row.receipts += 1;
    for (const l of g.lines) {
      row.received = round2(row.received + (l.receivedQty || 0));
      row.rejected = round2(row.rejected + (l.rejectedQty || 0));
    }
    map.set(key, row);
  }
  const rows = Array.from(map.values()).map((r) => ({ ...r, rejectionPct: r.received ? Number(((r.rejected / r.received) * 100).toFixed(2)) : 0 }));
  ok(res, rows.sort((a, b) => b.received - a.received));
}));

export default router;
