import { Router } from 'express';
import dayjs from 'dayjs';
import { crudRouter } from '../crudFactory.js';
import { MaintenanceSchedule, BreakdownTicket, MaintenanceLog, Machine } from '../../models/index.js';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { notFound } from '../../utils/errors.js';
import { recordAudit } from '../../services/audit.js';

const router = Router();

const FREQ_UNIT = { DAILY: 'day', WEEKLY: 'week', MONTHLY: 'month', QUARTERLY: 'quarter', YEARLY: 'year' };

router.use('/schedules', crudRouter({
  model: MaintenanceSchedule, module: 'maintenance', entityType: 'MaintenanceSchedule',
  searchable: ['code', 'title'], filters: ['machine', 'isActive'],
  populate: [{ path: 'machine', select: 'code name status' }],
  beforeCreate: async (payload) => {
    if (!payload.nextDueAt && FREQ_UNIT[payload.frequency]) {
      payload.nextDueAt = dayjs().add(payload.intervalValue || 1, FREQ_UNIT[payload.frequency]).toDate();
    }
  }
}));

router.use('/tickets', crudRouter({
  model: BreakdownTicket, module: 'maintenance', entityType: 'BreakdownTicket',
  searchable: ['number', 'symptom'], filters: ['machine', 'status', 'severity', 'assignedTo'],
  populate: [{ path: 'machine', select: 'code name status' }, { path: 'assignedTo', select: 'name' }],
  numberField: 'number',
  afterCreate: async (doc) => {
    await Machine.updateOne({ _id: doc.machine }, { $set: { status: 'BREAKDOWN' } });
  },
  extend: (r) => {
    r.post('/:id/resolve', requirePermission('maintenance.update'), asyncHandler(async (req, res) => {
      const ticket = await BreakdownTicket.findById(req.params.id);
      if (!ticket) throw notFound('Ticket not found');
      const now = new Date();
      ticket.resolvedAt = now;
      ticket.downtimeMinutes = Math.round((now - ticket.reportedAt) / 60000);
      ticket.rootCause = req.body.rootCause ?? ticket.rootCause;
      ticket.actionTaken = req.body.actionTaken ?? ticket.actionTaken;
      ticket.spares = req.body.spares ?? ticket.spares;
      ticket.cost = (ticket.spares || []).reduce((s, x) => s + (x.cost || 0), req.body.labourCost || 0);
      ticket.status = 'RESOLVED';
      await ticket.save();

      await Machine.updateOne({ _id: ticket.machine }, { $set: { status: 'IDLE', lastMaintenanceAt: now } });
      await MaintenanceLog.create({
        machine: ticket.machine, ticket: ticket._id, type: 'BREAKDOWN',
        performedBy: req.user._id, performedAt: now,
        durationMinutes: ticket.downtimeMinutes, cost: ticket.cost,
        notes: ticket.actionTaken, createdBy: req.user._id
      });

      await recordAudit({ action: 'UPDATE', module: 'maintenance', entityType: 'BreakdownTicket', entityId: ticket._id, entityNumber: ticket.number, actor: req.user, message: `Resolved after ${ticket.downtimeMinutes} minutes of downtime` });
      ok(res, ticket);
    }));
  }
}));

router.use('/logs', crudRouter({
  model: MaintenanceLog, module: 'maintenance', entityType: 'MaintenanceLog',
  searchable: ['notes'], filters: ['machine', 'type', 'schedule'],
  populate: [{ path: 'machine', select: 'code name' }, { path: 'performedBy', select: 'name' }],
  afterCreate: async (doc) => {
    if (doc.schedule) {
      const sch = await MaintenanceSchedule.findById(doc.schedule);
      if (sch && FREQ_UNIT[sch.frequency]) {
        sch.lastPerformedAt = doc.performedAt;
        sch.nextDueAt = dayjs(doc.performedAt).add(sch.intervalValue || 1, FREQ_UNIT[sch.frequency]).toDate();
        await sch.save();
      }
    }
    await Machine.updateOne({ _id: doc.machine }, { $set: { lastMaintenanceAt: doc.performedAt } });
  }
}));

router.get('/due', authenticate, requirePermission('maintenance.read'), asyncHandler(async (req, res) => {
  const horizon = dayjs().add(Number(req.query.days || 7), 'day').toDate();
  const rows = await MaintenanceSchedule.find({ isActive: true, nextDueAt: { $lte: horizon } })
    .populate('machine', 'code name status').populate('assignedTo', 'name').sort({ nextDueAt: 1 }).lean();
  ok(res, rows, { count: rows.length });
}));

/** MTBF / MTTR from the breakdown history. */
router.get('/reliability', authenticate, requirePermission('maintenance.read'), asyncHandler(async (req, res) => {
  const since = req.query.from ? new Date(req.query.from) : dayjs().subtract(90, 'day').toDate();
  const tickets = await BreakdownTicket.find({ reportedAt: { $gte: since }, resolvedAt: { $ne: null } }).lean();
  const byMachine = new Map();
  for (const t of tickets) {
    const key = String(t.machine);
    const row = byMachine.get(key) || { machine: key, failures: 0, downtimeMinutes: 0 };
    row.failures += 1;
    row.downtimeMinutes += t.downtimeMinutes || 0;
    byMachine.set(key, row);
  }
  const windowMinutes = (Date.now() - since.getTime()) / 60000;
  const machines = await Machine.find({ _id: { $in: Array.from(byMachine.keys()) } }).select('code name').lean();
  const rows = machines.map((m) => {
    const r = byMachine.get(String(m._id));
    const uptime = Math.max(0, windowMinutes - r.downtimeMinutes);
    return {
      machine: { id: m._id, code: m.code, name: m.name },
      failures: r.failures,
      downtimeMinutes: Math.round(r.downtimeMinutes),
      mtbfHours: r.failures ? Number((uptime / r.failures / 60).toFixed(1)) : null,
      mttrHours: r.failures ? Number((r.downtimeMinutes / r.failures / 60).toFixed(2)) : null
    };
  });
  ok(res, rows, { since, count: rows.length });
}));

export default router;
