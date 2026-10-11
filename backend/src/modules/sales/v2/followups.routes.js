import { Router } from 'express';
import mongoose from 'mongoose';
import { FollowUp } from '../../../models/salesCrm.js';
import { timeline } from '../../../services/leadTimeline.js';
import { audit, snapshot, pushStatus } from '../../../services/salesAudit.js';
import {
  can, load, asyncRoute, buildQuery, paginate, softDelete, ok, badRequest
} from './guards.js';

/**
 * Follow-ups as a first-class collection, so a salesperson can work a "what's due today"
 * list across every lead rather than opening each lead in turn.
 */

const router = Router();

router.get('/', can('sales.followup.view'), asyncRoute(async (req, res) => {
  const spec = buildQuery(req, {
    searchable: ['number', 'subject', 'notes', 'contactName'],
    allowed: ['lead', 'customer', 'type', 'status', 'outcome', 'owner'],
    scopeField: 'owner',
    defaultSort: 'scheduledAt'
  });

  const now = new Date();
  if (req.query.due === 'today') {
    const start = new Date(now); start.setHours(0, 0, 0, 0);
    const end = new Date(now); end.setHours(23, 59, 59, 999);
    spec.query.scheduledAt = { $gte: start, $lte: end };
    spec.query.status = 'PLANNED';
  }
  if (req.query.due === 'overdue') {
    spec.query.scheduledAt = { $lt: now };
    spec.query.status = 'PLANNED';
  }

  const result = await paginate(FollowUp, spec, [
    { path: 'lead', select: 'number title companyName stage' },
    { path: 'owner', select: 'name email' }
  ]);
  ok(res, result.data, result.meta);
}));

router.get('/:id', can('sales.followup.view'), load('FollowUp', {
  populate: [{ path: 'lead', select: 'number title companyName' }, { path: 'owner', select: 'name email' }]
}), asyncRoute(async (req, res) => ok(res, req.doc)));

router.patch('/:id', can('sales.followup.edit'), load('FollowUp'), asyncRoute(async (req, res) => {
  const before = snapshot(req.doc);
  for (const [key, value] of Object.entries(req.body)) {
    if (['number', 'lead', 'createdBy', 'statusHistory'].includes(key)) continue;
    req.doc[key] = value;
  }
  req.doc.updatedBy = req.user._id;
  await req.doc.save();
  await audit({ action: 'UPDATE', entityType: 'FollowUp', entityId: req.doc._id, entityNumber: req.doc.number, actor: req.user, before, after: snapshot(req.doc), req });
  ok(res, req.doc);
}));

/** Closes a follow-up with its outcome and optionally schedules the next one in one call. */
router.post('/:id/complete', can('sales.followup.edit'), load('FollowUp'), asyncRoute(async (req, res) => {
  const { outcome, notes, durationMinutes, nextFollowUpAt, nextSubject } = req.body;
  if (!outcome) throw badRequest('Record the outcome so the lead score and reports stay meaningful.');

  req.doc.outcome = outcome;
  req.doc.notes = notes || req.doc.notes;
  req.doc.durationMinutes = durationMinutes;
  req.doc.completedAt = new Date();
  req.doc.nextFollowUpAt = nextFollowUpAt;
  pushStatus(req.doc, 'DONE', { by: req.user, reason: outcome });
  await req.doc.save();

  let next = null;
  if (nextFollowUpAt) {
    const { nextNumber } = await import('../../../services/numberSeries.js');
    next = await FollowUp.create({
      number: await nextNumber('FollowUp'),
      lead: req.doc.lead,
      customer: req.doc.customer,
      type: req.body.nextType || req.doc.type,
      subject: nextSubject || `Follow up on: ${req.doc.subject}`,
      scheduledAt: nextFollowUpAt,
      owner: req.doc.owner,
      contactName: req.doc.contactName,
      contactPhone: req.doc.contactPhone,
      contactEmail: req.doc.contactEmail,
      createdBy: req.user._id
    });
  }

  await mongoose.model('Lead').updateOne({ _id: req.doc.lead }, {
    $set: { nextFollowUpAt: nextFollowUpAt || null, lastActivityAt: new Date() }
  });

  await timeline.followUp({
    lead: req.doc.lead, customer: req.doc.customer, action: 'COMPLETED',
    title: `${req.doc.type.toLowerCase()} completed — ${outcome.toLowerCase().replace(/_/g, ' ')}`,
    body: notes, entityType: 'FollowUp', entityId: req.doc._id, entityNumber: req.doc.number,
    badge: outcome, actor: req.user
  });
  await audit({ action: 'COMPLETE', entityType: 'FollowUp', entityId: req.doc._id, entityNumber: req.doc.number, actor: req.user, message: outcome, req });

  ok(res, { followUp: req.doc, next });
}));

router.delete('/:id', can('sales.followup.delete'), load('FollowUp'), asyncRoute(async (req, res) => {
  await softDelete(req.doc, req.user, req.body?.reason);
  await audit({ action: 'DELETE', entityType: 'FollowUp', entityId: req.doc._id, entityNumber: req.doc.number, actor: req.user, req });
  ok(res, { archived: true });
}));

export default router;
