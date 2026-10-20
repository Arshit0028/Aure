import mongoose from 'mongoose';
import { FollowUp } from '../models/salesCrm.js';
import { pushStatus, audit, snapshot } from './salesAudit.js';
import { scopeQuery } from '../config/salesPermissions.js';

/**
 * Follow-ups on the sales calendar: scheduling, rescheduling with a history, marking done with
 * remarks and the next action, reminders, and the lead's "next follow-up" kept true.
 *
 * Overdue is not a stored status: a PLANNED follow-up whose time has passed is overdue, worked
 * out when it is read, so it never goes stale and nothing has to run at midnight to flip it.
 */

const E = (status, message, code) => Object.assign(new Error(message), { status, statusCode: status, expose: true, code });
const bad = (m, code = 'BAD_REQUEST') => E(400, m, code);
const conflict = (m) => E(409, m, 'CONFLICT');
const M = (n) => mongoose.models[n];

export const TYPES = FollowUp.schema.path('type').enumValues;
export const OUTCOMES = FollowUp.schema.path('outcome').enumValues;
export const PRIORITIES = FollowUp.schema.path('priority').enumValues;
const OPEN = ['PLANNED', 'OVERDUE'];
const str = (v, max) => (v == null ? undefined : String(v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max));

/** Pure: a date from a request value, or a 400 naming the field. Tested. */
export function asDate(v, label = 'Date') {
  if (v == null || v === '') return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw bad(`${label} is not a valid date and time.`);
  return d;
}

/** Pure: when to remind, or null. Tested. */
export function reminderAtOf(scheduledAt, minutes) {
  const m = Number(minutes);
  if (!scheduledAt || minutes === '' || minutes == null || !Number.isFinite(m) || m < 0) return null;
  return new Date(new Date(scheduledAt).getTime() - m * 60_000);
}

/** Pure: is this follow-up overdue at `now`? Tested. */
export const isOverdue = (f, now = new Date()) => OPEN.includes(f.status) && f.scheduledAt && new Date(f.scheduledAt) < now;

/**
 * The fields a person may set on a follow-up, checked — the rest of the request is ignored.
 * PATCH used to copy every field it was sent, status, outcome and owner included, so a
 * follow-up could be "done" without an outcome or handed to anyone. `mode`:
 *   create  — a new one (planned, or logged as already done)
 *   edit    — details only; the time moves through reschedule, the state through done / cancel
 */
export function cleanFollowUp(body = {}, { mode = 'edit' } = {}) {
  const out = {};
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  if (has('type')) { if (!TYPES.includes(body.type)) throw bad(`Type must be one of ${TYPES.join(', ')}.`); out.type = body.type; }
  if (has('direction')) { if (!['INBOUND', 'OUTBOUND'].includes(body.direction)) throw bad('Direction is INBOUND or OUTBOUND.'); out.direction = body.direction; }
  if (has('subject')) { out.subject = str(body.subject, 200); if (!out.subject) throw bad('Say what the follow-up is about.'); }
  if (has('notes')) out.notes = str(body.notes, 2000) || '';
  if (has('contactName')) out.contactName = str(body.contactName, 120) || '';
  if (has('contactPhone')) out.contactPhone = str(body.contactPhone, 40) || '';
  if (has('contactEmail')) out.contactEmail = str(body.contactEmail, 120) || '';
  if (has('priority')) { if (!PRIORITIES.includes(body.priority)) throw bad(`Priority must be one of ${PRIORITIES.join(', ')}.`); out.priority = body.priority; }
  if (has('nextAction')) out.nextAction = str(body.nextAction, 300) || '';
  if (has('reminderMinutes')) {
    const m = body.reminderMinutes === '' || body.reminderMinutes == null ? null : Number(body.reminderMinutes);
    if (m != null && !(Number.isFinite(m) && m >= 0 && m <= 10080)) throw bad('A reminder is between 0 minutes and 7 days before.');
    out.reminderMinutes = m;
  }
  if (mode === 'create') {
    if (!out.subject) throw bad('Say what the follow-up is about.');
    out.scheduledAt = asDate(body.scheduledAt, 'Date');
    if (!out.scheduledAt) throw bad('Give the date (and time) of the follow-up.');
    const status = body.status === 'DONE' ? 'DONE' : 'PLANNED';
    out.status = status;
    if (status === 'DONE') {
      if (!OUTCOMES.includes(body.outcome) || body.outcome === 'PENDING') throw bad('Record the outcome of what happened.');
      out.outcome = body.outcome;
      out.completedAt = asDate(body.completedAt, 'Completed at') || out.scheduledAt;
      if (has('durationMinutes')) out.durationMinutes = Math.max(0, Number(body.durationMinutes) || 0);
    } else {
      out.outcome = 'PENDING';
    }
    if (body.owner && mongoose.isValidObjectId(String(body.owner))) out.owner = body.owner;
  }
  return out;
}

/**
 * The lead's next follow-up: the earliest one still open (an overdue one included — that is
 * what "next" means to the person who has to make the call), or none. Completing a follow-up
 * used to set it to the date typed for the next one, or blank it, whatever else was planned.
 */
export async function refreshLeadNext(leadId, session) {
  if (!leadId) return null;
  const next = await FollowUp.findOne({ lead: leadId, deletedAt: null, status: { $in: OPEN } })
    .sort({ scheduledAt: 1 }).select('scheduledAt').session(session || null).lean();
  await M('Lead').updateOne({ _id: leadId }, { $set: { nextFollowUpAt: next?.scheduledAt || null, lastActivityAt: new Date() } }, session ? { session } : {});
  return next?.scheduledAt || null;
}

/** Follow-ups in a date range for the calendar, scoped like every sales list. */
export async function calendar(user, { from, to, owner, status, priority, type, lead, q, overdue } = {}) {
  const start = asDate(from, 'From');
  const end = asDate(to, 'To');
  if (!start || !end || end <= start) throw bad('Give the range to show (from, to).');
  if (end - start > 62 * 864e5) throw bad('Show at most two months at a time.');
  const now = new Date();
  const f = { deletedAt: null, ...scopeQuery(user, 'owner') };
  if (overdue === 'true') {
    f.status = { $in: OPEN };
    f.scheduledAt = { $lt: now, $gte: start };
  } else {
    f.scheduledAt = { $gte: start, $lt: end };
    if (status === 'OPEN') f.status = { $in: OPEN };
    else if (['DONE', 'CANCELLED'].includes(status)) f.status = status;
  }
  if (owner && mongoose.isValidObjectId(owner)) {
    if (f.owner?.$in && !f.owner.$in.some((x) => String(x) === String(owner))) return { events: [], now };
    if (f.owner && !f.owner.$in && String(f.owner) !== String(owner)) return { events: [], now };
    f.owner = owner;
  }
  if (priority && PRIORITIES.includes(priority)) f.priority = priority;
  if (type && TYPES.includes(type)) f.type = type;
  if (lead && mongoose.isValidObjectId(lead)) f.lead = lead;
  if (q) {
    const rx = new RegExp(String(q).slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const leads = await M('Lead').find({ $or: [{ companyName: rx }, { number: rx }, { title: rx }] }).select('_id').limit(200).lean();
    f.$or = [{ subject: rx }, { contactName: rx }, { number: rx }, { lead: { $in: leads.map((l) => l._id) } }];
  }
  const rows = await FollowUp.find(f).sort({ scheduledAt: 1 }).limit(1500)
    .select('number lead customer type subject notes outcome scheduledAt completedAt owner contactName contactPhone contactEmail status priority reminderMinutes reminderAt nextAction completionNotes rescheduled cancelReason')
    .populate('lead', 'number title companyName stage')
    .populate('customer', 'code name')
    .populate('owner', 'name email')
    .lean();
  return { events: rows.map((r) => ({ ...r, overdue: isOverdue(r, now) })), now };
}

/** Counts for the calendar's header and the dashboards: overdue, today, the next 7 days. */
export async function summary(user, { now = new Date(), tzOffsetMinutes = 330 } = {}) {
  const scope = { deletedAt: null, status: { $in: OPEN }, ...scopeQuery(user, 'owner') };
  /* "Today" is the plant's day (India by default), not the server's UTC day. */
  const local = new Date(now.getTime() + tzOffsetMinutes * 60_000);
  const dayStart = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - tzOffsetMinutes * 60_000);
  const dayEnd = new Date(dayStart.getTime() + 864e5);
  const weekEnd = new Date(dayStart.getTime() + 8 * 864e5);
  const [overdue, today, upcoming] = await Promise.all([
    FollowUp.countDocuments({ ...scope, scheduledAt: { $lt: now } }),
    FollowUp.countDocuments({ ...scope, scheduledAt: { $gte: now, $lt: dayEnd } }),
    FollowUp.countDocuments({ ...scope, scheduledAt: { $gte: dayEnd, $lt: weekEnd } }),
  ]);
  return { overdue, today, upcoming, asOf: now };
}

/** Moves a planned follow-up to another time, keeping where it was and why it moved. */
export async function reschedule(doc, { scheduledAt, reason, reminderMinutes }, actor) {
  if (!OPEN.includes(doc.status)) throw conflict(`${doc.number} is ${doc.status.toLowerCase()} — only a planned follow-up can be moved.`);
  const to = asDate(scheduledAt, 'New date');
  if (!to) throw bad('Give the new date and time.');
  const why = str(reason, 300);
  if (!why || why.length < 3) throw bad('Say why it is moving — it is kept with the follow-up.');
  if (doc.scheduledAt && to.getTime() === new Date(doc.scheduledAt).getTime()) throw bad('That is the time it is already set for.');
  const before = snapshot(doc);
  doc.rescheduled = [...(doc.rescheduled || []), { from: doc.scheduledAt, to, reason: why, by: actor?._id, byName: actor?.name, at: new Date() }];
  doc.scheduledAt = to;
  if (reminderMinutes !== undefined) doc.reminderMinutes = reminderMinutes === '' || reminderMinutes == null ? null : Number(reminderMinutes);
  doc.reminderAt = reminderAtOf(to, doc.reminderMinutes);
  doc.reminderSentAt = undefined;
  if (doc.status === 'OVERDUE') pushStatus(doc, 'PLANNED', { by: actor, reason: `Rescheduled — ${why}` });
  doc.updatedBy = actor?._id;
  await doc.save();
  await refreshLeadNext(doc.lead);
  await audit({ action: 'UPDATE', entityType: 'FollowUp', entityId: doc._id, entityNumber: doc.number, actor, before, after: snapshot(doc), message: `Rescheduled to ${to.toISOString()} — ${why}` });
  return doc;
}

/** Marks a follow-up done: outcome, remarks, the next action, and optionally books the next one. */
export async function complete(doc, body = {}, actor) {
  if (!OPEN.includes(doc.status)) throw conflict(`${doc.number} is already ${doc.status.toLowerCase()}.`);
  const outcome = body.outcome;
  if (!OUTCOMES.includes(outcome) || outcome === 'PENDING') throw bad('Record the outcome so the lead score and reports stay meaningful.');
  const nextAt = asDate(body.nextFollowUpAt, 'Next follow-up');
  if (nextAt && nextAt <= new Date(Date.now() - 60_000)) throw bad('The next follow-up has to be in the future.');
  const remarks = str(body.remarks ?? body.notes, 2000);
  doc.outcome = outcome;
  if (remarks) doc.completionNotes = remarks;
  if (body.nextAction !== undefined) doc.nextAction = str(body.nextAction, 300) || '';
  if (body.durationMinutes !== undefined && body.durationMinutes !== '') doc.durationMinutes = Math.max(0, Number(body.durationMinutes) || 0);
  doc.completedAt = new Date();
  doc.nextFollowUpAt = nextAt || undefined;
  doc.updatedBy = actor?._id;
  pushStatus(doc, 'DONE', { by: actor, reason: outcome });
  await doc.save();

  let next = null;
  if (nextAt) {
    const { nextNumber } = await import('./numberSeries.js');
    const priority = PRIORITIES.includes(body.nextPriority) ? body.nextPriority : doc.priority || 'NORMAL';
    const reminderMinutes = body.nextReminderMinutes === '' || body.nextReminderMinutes == null ? doc.reminderMinutes : Number(body.nextReminderMinutes);
    next = await FollowUp.create({
      number: await nextNumber('FollowUp'),
      lead: doc.lead, customer: doc.customer,
      type: TYPES.includes(body.nextType) ? body.nextType : doc.type,
      subject: str(body.nextSubject, 200) || str(body.nextAction, 200) || `Follow up on: ${doc.subject}`,
      notes: doc.nextAction ? `Next action from ${doc.number}: ${doc.nextAction}` : undefined,
      scheduledAt: nextAt, priority, reminderMinutes, reminderAt: reminderAtOf(nextAt, reminderMinutes),
      owner: doc.owner, contactName: doc.contactName, contactPhone: doc.contactPhone, contactEmail: doc.contactEmail,
      createdBy: actor?._id,
    });
  }
  await refreshLeadNext(doc.lead);
  return { followUp: doc, next };
}

export async function cancel(doc, reason, actor) {
  if (!OPEN.includes(doc.status)) throw conflict(`${doc.number} is ${doc.status.toLowerCase()} — only a planned follow-up can be cancelled.`);
  const why = str(reason, 300);
  if (!why || why.length < 3) throw bad('Say why it is cancelled.');
  doc.cancelReason = why;
  doc.updatedBy = actor?._id;
  pushStatus(doc, 'CANCELLED', { by: actor, reason: why });
  await doc.save();
  await refreshLeadNext(doc.lead);
  await audit({ action: 'CANCEL', entityType: 'FollowUp', entityId: doc._id, entityNumber: doc.number, actor, message: why });
  return doc;
}

/**
 * Sends the reminders that are due. Each follow-up is claimed with one atomic update
 * (reminderSentAt still empty → now), so two server processes, or a run from the timer and
 * one from a page load, never send the same reminder twice.
 */
export async function sendDueReminders({ now = new Date(), limit = 200 } = {}) {
  const { salesNotify } = await import('./salesNotifications.js');
  let sent = 0;
  for (let i = 0; i < limit; i += 1) {
    const f = await FollowUp.findOneAndUpdate(
      { deletedAt: null, status: { $in: OPEN }, reminderAt: { $ne: null, $lte: now }, reminderSentAt: null },
      { $set: { reminderSentAt: now } },
      { new: true, sort: { reminderAt: 1 }, skipPlantScope: true },
    ).populate('lead', 'number companyName').lean();
    if (!f) break;
    const when = new Date(f.scheduledAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
    await salesNotify.followUpDue({ ...f, lead: f.lead?._id || f.lead, subject: `${f.subject} — ${f.lead?.companyName || f.lead?.number || ''} at ${when}` });
    sent += 1;
  }
  return sent;
}

let timer = null;
/** Every five minutes while the server runs; a page that reads the calendar also triggers it. */
export function startReminderTimer({ everyMs = 5 * 60_000 } = {}) {
  if (timer) return timer;
  timer = setInterval(() => { sendDueReminders().catch(() => {}); }, everyMs);
  timer.unref?.();
  return timer;
}

export default { TYPES, OUTCOMES, PRIORITIES, asDate, reminderAtOf, isOverdue, cleanFollowUp, refreshLeadNext, calendar, summary, reschedule, complete, cancel, sendDueReminders, startReminderTimer };
