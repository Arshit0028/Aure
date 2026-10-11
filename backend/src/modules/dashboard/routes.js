import { Router } from 'express';
import dayjs from 'dayjs';
import {
  SalesOrder, PurchaseOrder, ApprovalRequest, WorkOrder, StockBalance, Item,
  SalesInvoice, VendorBill, ProductionEntry, Machine, Inspection, BreakdownTicket, WorkCenter
} from '../../models/index.js';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { round2 } from '../../utils/totals.js';
import { pendingForUser } from '../../services/approvalEngine.js';

const router = Router();
router.use(authenticate);

/*
 * /kpis builds its tiles behind `req.user.permissionSet.has(...)` per module, so
 * it is already scoped and stays open to any signed-in user — a dashboard that
 * 403s is worse than one that shows three tiles instead of nine.
 *
 * The other four are not scoped. They return machine status, work-centre
 * capacity, a cross-module activity feed and the open breakdown list, all of it
 * unfiltered, to anyone with a login. Each now asks for the read permission of
 * the module whose data it actually returns.
 */

/**
 * Every tile is computed from live collections and carries a `link` so the UI
 * can drill through to the underlying list.
 */
router.get('/kpis', asyncHandler(async (req, res) => {
  const can = (p) => req.user.permissionSet.has(p);
  const startOfDay = dayjs().startOf('day').toDate();
  const endOfDay = dayjs().endOf('day').toDate();
  const kpis = [];

  if (can('sales.read')) {
    const [open, value] = await Promise.all([
      SalesOrder.countDocuments({ status: { $in: ['APPROVED', 'PARTIAL', 'PENDING_APPROVAL'] } }),
      SalesOrder.aggregate([{ $match: { status: { $in: ['APPROVED', 'PARTIAL'] } } }, { $group: { _id: null, v: { $sum: '$grandTotal' } } }])
    ]);
    kpis.push({ key: 'openSalesOrders', label: 'Open sales orders', value: open, secondary: round2(value[0]?.v || 0), format: 'count', link: '/sales/orders?status=APPROVED,PARTIAL,PENDING_APPROVAL' });
  }

  if (can('purchase.read')) {
    const open = await PurchaseOrder.countDocuments({ status: { $in: ['APPROVED', 'PARTIAL', 'PENDING_APPROVAL'] } });
    kpis.push({ key: 'openPurchaseOrders', label: 'Open purchase orders', value: open, format: 'count', link: '/purchase/orders?status=APPROVED,PARTIAL,PENDING_APPROVAL' });
  }

  if (can('approvals.read')) {
    const mine = await pendingForUser(req.user);
    kpis.push({ key: 'pendingApprovals', label: 'Waiting on you', value: mine.length, format: 'count', tone: mine.length ? 'alert' : 'neutral', link: '/approvals' });
  }

  if (can('inventory.read')) {
    const items = await Item.find({ isActive: true, reorderLevel: { $gt: 0 } }).select('reorderLevel').lean();
    const balances = await StockBalance.aggregate([{ $group: { _id: '$item', qty: { $sum: '$quantity' } } }]);
    const map = new Map(balances.map((b) => [String(b._id), b.qty]));
    const low = items.filter((i) => (map.get(String(i._id)) || 0) <= i.reorderLevel).length;
    kpis.push({ key: 'lowStock', label: 'Items at or below reorder level', value: low, format: 'count', tone: low ? 'alert' : 'neutral', link: '/inventory/low-stock' });
  }

  if (can('production.read')) {
    const openWo = await WorkOrder.countDocuments({ status: { $in: ['RELEASED', 'PARTIAL', 'IN_PROGRESS', 'APPROVED'] } });
    const today = await ProductionEntry.aggregate([
      { $match: { status: 'POSTED', date: { $gte: startOfDay, $lte: endOfDay } } },
      { $group: { _id: null, ok: { $sum: '$okQty' }, scrap: { $sum: '$scrapQty' }, downtime: { $sum: '$downtimeMinutes' } } }
    ]);
    const t = today[0] || { ok: 0, scrap: 0, downtime: 0 };
    kpis.push({ key: 'openWorkOrders', label: 'Open work orders', value: openWo, format: 'count', link: '/production/work-orders?status=RELEASED,PARTIAL,APPROVED' });
    kpis.push({ key: 'outputToday', label: 'Output today', value: round2(t.ok), format: 'qty', link: '/production/entries' });
    kpis.push({ key: 'scrapToday', label: 'Scrap today', value: round2(t.scrap), format: 'qty', tone: t.scrap > 0 ? 'warn' : 'neutral', link: '/production/entries' });
    kpis.push({ key: 'downtimeToday', label: 'Downtime today (min)', value: round2(t.downtime), format: 'qty', tone: t.downtime > 60 ? 'alert' : 'neutral', link: '/maintenance/tickets' });
  }

  if (can('accounts.read') || can('sales.read')) {
    const [ar] = await SalesInvoice.aggregate([{ $match: { outstanding: { $gt: 0 }, dueDate: { $lt: new Date() } } }, { $group: { _id: null, v: { $sum: '$outstanding' } } }]);
    kpis.push({ key: 'overdueReceivables', label: 'Overdue receivables', value: round2(ar?.v || 0), format: 'currency', tone: (ar?.v || 0) > 0 ? 'alert' : 'neutral', link: '/accounts/receivable-aging' });
  }

  if (can('accounts.read') || can('purchase.read')) {
    const [ap] = await VendorBill.aggregate([{ $match: { outstanding: { $gt: 0 }, dueDate: { $lt: new Date() } } }, { $group: { _id: null, v: { $sum: '$outstanding' } } }]);
    kpis.push({ key: 'overduePayables', label: 'Overdue payables', value: round2(ap?.v || 0), format: 'currency', tone: (ap?.v || 0) > 0 ? 'warn' : 'neutral', link: '/accounts/payable-aging' });
  }

  if (can('quality.read')) {
    const since = dayjs().subtract(30, 'day').toDate();
    const rows = await Inspection.aggregate([
      { $match: { status: 'POSTED', createdAt: { $gte: since } } },
      { $group: { _id: null, accepted: { $sum: '$acceptedQty' }, rejected: { $sum: '$rejectedQty' } } }
    ]);
    const r = rows[0] || { accepted: 0, rejected: 0 };
    const total = r.accepted + r.rejected;
    kpis.push({ key: 'qcRejectionRate', label: 'QC rejection rate (30d)', value: total ? Number(((r.rejected / total) * 100).toFixed(1)) : 0, format: 'percent', tone: total && r.rejected / total > 0.05 ? 'alert' : 'neutral', link: '/quality/inspections' });
  }

  if (can('maintenance.read') || can('production.read')) {
    const machines = await Machine.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]);
    const down = machines.find((m) => m._id === 'BREAKDOWN')?.n || 0;
    kpis.push({ key: 'machinesDown', label: 'Machines in breakdown', value: down, format: 'count', tone: down ? 'alert' : 'neutral', link: '/maintenance/tickets?status=OPEN' });
  }

  ok(res, kpis, { generatedAt: new Date().toISOString() });
}));

router.get('/machine-status', requirePermission('maintenance.read', 'production.read'), asyncHandler(async (req, res) => {
  const rows = await Machine.find({ isActive: true }).select('code name status workCenter nextMaintenanceAt').populate('workCenter', 'code name').lean();
  const summary = rows.reduce((a, m) => { a[m.status] = (a[m.status] || 0) + 1; return a; }, {});
  ok(res, rows, { summary });
}));

/** Rough capacity load: planned work-order minutes against work-center capacity. */
router.get('/capacity', requirePermission('production.read'), asyncHandler(async (req, res) => {
  const days = Number(req.query.days || 7);
  const centers = await WorkCenter.find({ isActive: true }).lean();
  const wos = await WorkOrder.find({ status: { $in: ['RELEASED', 'APPROVED', 'PARTIAL'] } }).lean();
  const load = new Map();
  for (const wo of wos) {
    for (const op of wo.operations || []) {
      if (op.status === 'DONE' || !op.workCenter) continue;
      const key = String(op.workCenter);
      load.set(key, (load.get(key) || 0) + (op.plannedMinutes || 0) - (op.actualMinutes || 0));
    }
  }
  const rows = centers.map((c) => {
    const plannedMinutes = Math.max(0, load.get(String(c._id)) || 0);
    const capacityMinutes = (c.capacityHoursPerDay || 8) * 60 * days;
    return {
      workCenter: { id: c._id, code: c.code, name: c.name },
      plannedMinutes: Math.round(plannedMinutes),
      capacityMinutes,
      utilisationPct: capacityMinutes ? Number(((plannedMinutes / capacityMinutes) * 100).toFixed(1)) : 0,
      overloaded: plannedMinutes > capacityMinutes
    };
  });
  ok(res, rows, { horizonDays: days });
}));

router.get('/activity', requirePermission('admin.read', 'reports.read'), asyncHandler(async (req, res) => {
  const { AuditEvent } = await import('../../models/index.js');
  const rows = await AuditEvent.find({}).sort({ createdAt: -1 }).limit(Number(req.query.limit || 20)).populate('actor', 'name').lean();
  ok(res, rows);
}));

router.get('/open-tickets', requirePermission('maintenance.read'), asyncHandler(async (req, res) => {
  const rows = await BreakdownTicket.find({ status: { $in: ['OPEN', 'ASSIGNED', 'IN_PROGRESS'] } })
    .populate('machine', 'code name').populate('assignedTo', 'name').sort({ reportedAt: 1 }).lean();
  ok(res, rows, { count: rows.length });
}));

export default router;
