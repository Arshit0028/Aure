import { Router } from 'express';
import mongoose from 'mongoose';
import { FollowUp } from '../../../models/salesCrm.js';
import { timeline } from '../../../services/leadTimeline.js';
import { audit, snapshot } from '../../../services/salesAudit.js';
import fu from '../../../services/followUps.js';
import { scopeQuery } from '../../../config/salesPermissions.js';
import {
  can, load, asyncRoute, buildQuery, paginate, softDelete, ok, badRequest
} from './guards.js';

/**
 * Follow-ups as a first-class collection, so a salesperson can work a "what's due today"
 * list across every lead rather than opening each lead in turn.
 */

const router = Router();

/* The calendar: follow-ups between ?from and ?to (ISO), with ?owner, ?status (OPEN|DONE|CANCELLED),
   ?priority, ?type, ?lead, ?q, ?overdue=true. Reminders that are due go out on the way. */
router.get('/calendar', can('sales.followup.view'), asyncRoute(async (req, res) => {
  fu.sendDueReminders().catch(() => {});
  ok(res, await fu.calendar(req.user, req.query));
}));

/* Overdue / due today / next 7 days, for the calendar header and the dashboards. */
router.get('/summary', can('sales.followup.view'), asyncRoute(async (req, res) => {
  fu.sendDueReminders().catch(() => {});
  ok(res, await fu.summary(req.user));
}));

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
    spec.query.status = { $in: ['PLANNED', 'OVERDUE'] };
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

/* Details only — the time moves through /reschedule, the state through /complete and /cancel.
   It used to copy every field it was sent (status, outcome, owner, dates) onto the follow-up. */
router.patch('/:id', can('sales.followup.edit'), load('FollowUp'), asyncRoute(async (req, res) => {
  const before = snapshot(req.doc);
  const patch = fu.cleanFollowUp(req.body || {}, { mode: 'edit' });
  if (req.body?.owner && String(req.body.owner) !== String(req.doc.owner)) {
    const scope = scopeQuery(req.user, 'owner');
    const allowed = !scope.owner || (scope.owner.$in ? scope.owner.$in.some((x) => String(x) === String(req.body.owner)) : String(scope.owner) === String(req.body.owner));
    if (!mongoose.isValidObjectId(String(req.body.owner)) || !allowed) throw badRequest('You can hand a follow-up only to someone in your team.');
    patch.owner = req.body.owner;
  }
  Object.assign(req.doc, patch);
  if ('reminderMinutes' in patch) { req.doc.reminderAt = fu.reminderAtOf(req.doc.scheduledAt, patch.reminderMinutes); req.doc.reminderSentAt = undefined; }
  req.doc.updatedBy = req.user._id;
  await req.doc.save();
  await audit({ action: 'UPDATE', entityType: 'FollowUp', entityId: req.doc._id, entityNumber: req.doc.number, actor: req.user, before, after: snapshot(req.doc), req });
  ok(res, req.doc);
}));

/** Marks it done — outcome, remarks, next action — and optionally books the next one, in one call. */
router.post('/:id/complete', can('sales.followup.edit'), load('FollowUp'), asyncRoute(async (req, res) => {
  const out = await fu.complete(req.doc, req.body || {}, req.user);
  const outcome = out.followUp.outcome;
  await timeline.followUp({
    lead: req.doc.lead, customer: req.doc.customer, action: 'COMPLETED',
    title: `${req.doc.type.toLowerCase()} completed — ${outcome.toLowerCase().replace(/_/g, ' ')}`,
    body: [req.doc.completionNotes, req.doc.nextAction ? `Next: ${req.doc.nextAction}` : ''].filter(Boolean).join('\n'),
    entityType: 'FollowUp', entityId: req.doc._id, entityNumber: req.doc.number,
    badge: outcome, actor: req.user
  });
  await audit({ action: 'COMPLETE', entityType: 'FollowUp', entityId: req.doc._id, entityNumber: req.doc.number, actor: req.user, message: `${outcome}${out.next ? ` — next ${out.next.number}` : ''}`, req });
  ok(res, out);
}));

/** Moves it to another time: { scheduledAt, reason, reminderMinutes? } — the old time and the reason are kept. */
router.post('/:id/reschedule', can('sales.followup.edit'), load('FollowUp'), asyncRoute(async (req, res) => {
  const from = req.doc.scheduledAt;
  const doc = await fu.reschedule(req.doc, req.body || {}, req.user);
  await timeline.followUp({
    lead: doc.lead, customer: doc.customer, action: 'RESCHEDULED',
    title: `${doc.type.toLowerCase().replace(/_/g, ' ')} moved — ${doc.subject}`,
    body: `${from ? new Date(from).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : '—'} → ${new Date(doc.scheduledAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}: ${doc.rescheduled.at(-1)?.reason || ''}`,
    entityType: 'FollowUp', entityId: doc._id, entityNumber: doc.number, badge: 'RESCHEDULED', actor: req.user
  }).catch(() => {});
  ok(res, doc);
}));

router.post('/:id/cancel', can('sales.followup.edit'), load('FollowUp'), asyncRoute(async (req, res) => {
  ok(res, await fu.cancel(req.doc, req.body?.reason, req.user));
}));

router.delete('/:id', can('sales.followup.delete'), load('FollowUp'), asyncRoute(async (req, res) => {
  await softDelete(req.doc, req.user, req.body?.reason);
  await audit({ action: 'DELETE', entityType: 'FollowUp', entityId: req.doc._id, entityNumber: req.doc.number, actor: req.user, req });
  ok(res, { archived: true });
}));

export default router;
