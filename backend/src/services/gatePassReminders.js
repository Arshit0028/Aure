import { GatePass, AppSetting } from '../models/index.js';
import { recordAudit } from './audit.js';
import { round2 } from '../utils/totals.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';

/**
 * Returnable gate passes that are late coming back.
 *
 *   Due date     Entered on the pass, or worked out from the pass date and the reason's
 *                return days (settings below). Overdue from the day after it — counted in
 *                plant days (Asia/Kolkata), so a pass due today is not "late" at 00:01.
 *   Reminders    Store (inventory.post) and Accounts (accounts.post) are told the first time a
 *                pass is overdue, then every `repeatEveryDays`. Each reminder is claimed with one
 *                atomic update of `reminder.nextAt`, so two server processes — or the timer and a
 *                click on "Remind now" — never send the same one twice. The bell keeps one unread
 *                row per pass and refreshes it, rather than stacking copies.
 *   Escalation   After `escalateAfterReminders` reminders the store and accounts managers and
 *                management are told as well, and every reminder after that is an escalation.
 *   Stopping     The moment a pass is fully returned, written off or cancelled its reminders stop
 *                (`reminder.stoppedAt`); the query never picks up a closed pass in any case.
 *   History      Every reminder — automatic or sent by hand — is kept on the pass (`reminderLog`):
 *                when, how late, what was still out, how many people were told, escalated or not.
 *
 * Only an RGP has a return. An NRGP closes when it posts and is never overdue.
 */

const KEY = 'gatePass.returnReminders';
const DAY = 86_400_000;
const IST = 330 * 60_000;

export const RGP_REASONS = ['JOB_WORK', 'REPAIR', 'CALIBRATION', 'PLATING', 'TRIAL', 'EXHIBITION', 'LOAN', 'OTHER'];
export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  /** Days from the pass date to the expected return, per reason, when the store leaves the date blank. */
  defaultReturnDays: { JOB_WORK: 30, REPAIR: 15, CALIBRATION: 15, PLATING: 15, TRIAL: 30, EXHIBITION: 30, LOAN: 30, OTHER: 15 },
  /** Days past the due date before the first reminder (0 = the first day it is overdue). */
  firstReminderAfterDays: 0,
  repeatEveryDays: 3,
  escalateAfterReminders: 2,
});

/* -------------------------------------------------------------------------- *
 * Plant days (pure, tested)
 * -------------------------------------------------------------------------- */

export const dayIndex = (d) => Math.floor((new Date(d).getTime() + IST) / DAY);
/** Start of the plant day `d` falls in, as an instant. */
export const startOfPlantDay = (d) => new Date(dayIndex(d) * DAY - IST);
/** Whole plant days since the due date: 0 on the due date, 1 the day after, negative before. */
export const daysOverdue = (due, now = new Date()) => (due ? dayIndex(now) - dayIndex(due) : 0);
export const isOverdue = (gp, now = new Date()) => gp?.type === 'RGP' && gp.status === 'POSTED'
  && ['PENDING', 'PARTIAL'].includes(gp.returnStatus) && Boolean(gp.expectedReturnDate) && daysOverdue(gp.expectedReturnDate, now) > 0;

/** Expected return worked out from the pass date and the reason's days. Pure. */
export function defaultDueDate(date, reason, settings = DEFAULT_SETTINGS) {
  const days = Number(settings.defaultReturnDays?.[reason] ?? settings.defaultReturnDays?.OTHER ?? 15);
  const start = startOfPlantDay(date || new Date());
  return { date: new Date(start.getTime() + days * DAY + IST), days }; // the plant day, noon-safe (05:30 IST)
}

/** What is still out on a pass, line by line. Pure. */
export function pendingOf(gp) {
  return (gp.lines || []).map((l) => {
    const outstanding = round2(Math.max(0, Number(l.quantity || 0) - Number(l.returnedQty || 0)));
    return {
      line: l._id, sku: l.item?.sku || '', name: l.description || l.item?.name || '', uom: l.uom?.code || '',
      quantity: round2(l.quantity), returned: round2(l.returnedQty || 0), outstanding,
      value: round2(outstanding * Number(l.unitCost || 0)),
    };
  }).filter((l) => l.outstanding > 0);
}

/* -------------------------------------------------------------------------- *
 * Settings (AppSetting, with history)
 * -------------------------------------------------------------------------- */

const int = (v, lo, hi, field) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) throw badRequest(`${field} must be a whole number from ${lo} to ${hi}.`);
  return n;
};

/** Pure: checks and normalises a settings change. Tested. */
export function cleanSettings(input = {}, base = DEFAULT_SETTINGS) {
  const out = {
    enabled: input.enabled === undefined ? base.enabled : Boolean(input.enabled),
    firstReminderAfterDays: input.firstReminderAfterDays === undefined ? base.firstReminderAfterDays : int(input.firstReminderAfterDays, 0, 60, 'First reminder after'),
    repeatEveryDays: input.repeatEveryDays === undefined ? base.repeatEveryDays : int(input.repeatEveryDays, 1, 30, 'Repeat every'),
    escalateAfterReminders: input.escalateAfterReminders === undefined ? base.escalateAfterReminders : int(input.escalateAfterReminders, 1, 20, 'Escalate after'),
    defaultReturnDays: { ...base.defaultReturnDays },
  };
  for (const [reason, days] of Object.entries(input.defaultReturnDays || {})) {
    if (!RGP_REASONS.includes(reason)) throw badRequest(`"${reason}" is not a returnable-pass reason.`);
    out.defaultReturnDays[reason] = int(days, 1, 365, `Return days for ${reason.toLowerCase().replace(/_/g, ' ')}`);
  }
  return out;
}

let cache = { at: 0, value: null };
export async function getSettings({ fresh = false } = {}) {
  if (!fresh && cache.value && Date.now() - cache.at < 60_000) return cache.value;
  const row = await AppSetting.findOne({ key: KEY }).lean();
  const value = cleanSettings(row?.value || {}, DEFAULT_SETTINGS);
  cache = { at: Date.now(), value };
  return value;
}

export async function settingsView() {
  const row = await AppSetting.findOne({ key: KEY }).populate('history.by', 'name').lean();
  return {
    settings: await getSettings({ fresh: true }),
    defaults: DEFAULT_SETTINGS,
    history: (row?.history || []).slice(-20).reverse().map((h) => ({ at: h.at, by: h.byName || h.by?.name || null, reason: h.reason })),
  };
}

export async function saveSettings({ value = {}, reason, actor }) {
  const why = String(reason || '').trim().slice(0, 300);
  if (why.length < 5) throw badRequest('Say why the reminder settings are changing (at least 5 characters).');
  const before = await getSettings({ fresh: true });
  const next = cleanSettings(value, before);
  const changed = [
    before.enabled !== next.enabled && `reminders ${next.enabled ? 'on' : 'off'}`,
    before.firstReminderAfterDays !== next.firstReminderAfterDays && `first after ${next.firstReminderAfterDays} d`,
    before.repeatEveryDays !== next.repeatEveryDays && `every ${next.repeatEveryDays} d`,
    before.escalateAfterReminders !== next.escalateAfterReminders && `escalate after ${next.escalateAfterReminders}`,
    ...RGP_REASONS.filter((r) => before.defaultReturnDays[r] !== next.defaultReturnDays[r]).map((r) => `${r.toLowerCase().replace(/_/g, ' ')} ${next.defaultReturnDays[r]} d`),
  ].filter(Boolean);
  await AppSetting.updateOne({ key: KEY }, {
    $set: { value: next, reason: why, updatedBy: actor?._id },
    $push: { history: { at: new Date(), by: actor?._id, byName: actor?.name || actor?.email, reason: `${why}${changed.length ? ` — ${changed.join(', ')}` : ''}` } },
  }, { upsert: true });
  cache = { at: 0, value: null };
  await recordAudit({ action: 'UPDATE', module: 'inventory', entityType: 'AppSetting', entityNumber: 'Gate pass return reminders', actor, message: `${changed.join(', ') || 'no change'} — ${why}` }).catch(() => {});
  return settingsView();
}

/* -------------------------------------------------------------------------- *
 * Sending
 * -------------------------------------------------------------------------- */

const populated = (q) => q.populate('lines.item', 'sku name').populate('lines.uom', 'code').populate('party.supplier', 'name').populate('party.customer', 'name');
const partyOf = (gp) => gp.party?.supplier?.name || gp.party?.customer?.name || gp.party?.name || '—';

function message(gp, { days, level, count, escalated }) {
  const pending = pendingOf(gp);
  return {
    _id: gp._id, number: gp.number, partyName: partyOf(gp), dueDate: gp.expectedReturnDate, daysOverdue: days,
    reminderNo: count, level, escalated,
    pending, pendingQty: round2(pending.reduce((s, l) => s + l.outstanding, 0)), pendingValue: round2(pending.reduce((s, l) => s + l.value, 0)),
  };
}

/** One reminder for an already-claimed pass: notifications, then the log entry. */
async function deliver(gp, { kind, actor, note, settings, now = new Date() }) {
  const days = daysOverdue(gp.expectedReturnDate, now);
  const count = Number(gp.reminder?.count || 0);
  const escalated = count > settings.escalateAfterReminders;
  const level = escalated ? 2 : 1;
  const m = message(gp, { days, level, count, escalated });
  const { announce } = await import('./notificationCentre.js');
  const ctx = { actor: kind === 'MANUAL' ? actor : undefined, note };
  const results = await Promise.all([
    announce('GatePass.returnOverdue', m, { ...ctx, module: 'inventory' }),
    announce('GatePass.returnOverdueAccounts', m, { ...ctx, module: 'accounts' }),
    ...(escalated ? [announce('GatePass.returnEscalated', m, { ...ctx, module: 'inventory' }), announce('GatePass.returnEscalatedAccounts', m, { ...ctx, module: 'accounts' })] : []),
  ].map((p) => p.catch(() => null)));
  const recipients = results.reduce((s, r) => s + Number(r?.recipients || 0), 0);
  await GatePass.updateOne({ _id: gp._id }, {
    $set: { 'reminder.level': level },
    $push: { reminderLog: { at: now, kind, level, escalated, daysOverdue: days, pendingQty: m.pendingQty, pendingValue: m.pendingValue, recipients, by: actor?._id, byName: kind === 'MANUAL' ? (actor?.name || actor?.email) : 'Automatic', note } },
  }, { skipPlantScope: true });
  return { number: gp.number, daysOverdue: days, reminderNo: count, escalated, recipients };
}

/** The filter a reminder is claimed with. Pure; exported for the tests. */
export function dueFilter(now, settings) {
  return {
    type: 'RGP', status: 'POSTED', returnStatus: { $in: ['PENDING', 'PARTIAL'] },
    expectedReturnDate: { $lt: new Date(startOfPlantDay(now).getTime() - settings.firstReminderAfterDays * DAY) },
    'reminder.stoppedAt': null,
    $or: [{ 'reminder.nextAt': null }, { 'reminder.nextAt': { $lte: now } }],
  };
}

/**
 * Sends every reminder that is due. Safe to call from any number of processes at once: each pass
 * is claimed (nextAt moved on, count raised) by one atomic update before anything is sent.
 */
export async function sendOverdueReminders({ now = new Date(), limit = 200 } = {}) {
  const settings = await getSettings({ fresh: true });
  if (!settings.enabled) return { sent: [], skipped: 'disabled' };
  const sent = [];
  for (let i = 0; i < limit; i += 1) {
    const claimed = await populated(GatePass.findOneAndUpdate(
      dueFilter(now, settings),
      { $set: { 'reminder.lastAt': now, 'reminder.nextAt': new Date(now.getTime() + settings.repeatEveryDays * DAY) }, $inc: { 'reminder.count': 1 } },
      { new: true, sort: { expectedReturnDate: 1 }, skipPlantScope: true },
    )).lean();
    if (!claimed) break;
    sent.push(await deliver(claimed, { kind: 'AUTO', settings, now }));
  }
  return { sent };
}

/** "Remind now" from the dashboard. Never twice within an hour, so a double click is one reminder. */
export async function remindNow({ id, note, actor, now = new Date() }) {
  const gp = await GatePass.findById(id).lean();
  if (!gp) throw notFound('Gate pass not found');
  if (!isOverdue(gp, now)) throw conflict(`${gp.number} is not overdue${gp.expectedReturnDate ? ` — it is due back on ${new Date(gp.expectedReturnDate).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' })}` : ''}.`);
  const settings = await getSettings();
  const claimed = await populated(GatePass.findOneAndUpdate(
    { _id: gp._id, status: 'POSTED', returnStatus: { $in: ['PENDING', 'PARTIAL'] }, 'reminder.stoppedAt': null, $or: [{ 'reminder.lastAt': null }, { 'reminder.lastAt': { $lte: new Date(now.getTime() - 3_600_000) } }] },
    { $set: { 'reminder.lastAt': now, 'reminder.nextAt': new Date(now.getTime() + settings.repeatEveryDays * DAY) }, $inc: { 'reminder.count': 1 } },
    { new: true },
  )).lean();
  if (!claimed) {
    const now2 = await GatePass.findById(gp._id).select('status returnStatus reminder').lean();
    if (now2?.status !== 'POSTED' || !['PENDING', 'PARTIAL'].includes(now2?.returnStatus) || now2?.reminder?.stoppedAt) throw conflict(`${gp.number} is no longer out (${String(now2?.status || '').toLowerCase()}) — no reminder was sent.`);
    throw conflict(`A reminder for ${gp.number} went out at ${new Date(now2.reminder?.lastAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' })} — the next one can go an hour after it.`);
  }
  const out = await deliver(claimed, { kind: 'MANUAL', actor, note: String(note || '').trim().slice(0, 300) || undefined, settings, now });
  await recordAudit({ action: 'UPDATE', module: 'inventory', entityType: 'GatePass', entityId: gp._id, entityNumber: gp.number, actor, message: `Overdue reminder sent by hand (${out.recipients} told)${out.escalated ? ' — escalated' : ''}` }).catch(() => {});
  return out;
}

/** Called when a pass closes: no reminder after this. */
export function stopFields(reason, now = new Date()) {
  return { 'reminder.stoppedAt': now, 'reminder.stopReason': reason, 'reminder.nextAt': null };
}

/* -------------------------------------------------------------------------- *
 * Reading: dashboard and history
 * -------------------------------------------------------------------------- */

export async function overdueDashboard({ now = new Date(), q } = {}) {
  const settings = await getSettings();
  const rows = await populated(GatePass.find({ type: 'RGP', status: 'POSTED', returnStatus: { $in: ['PENDING', 'PARTIAL'] } }).sort({ expectedReturnDate: 1 }).limit(500))
    .populate('warehouse', 'code name').lean();
  const rx = q ? new RegExp(String(q).slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
  const list = rows.map((gp) => {
    const pending = pendingOf(gp);
    const days = daysOverdue(gp.expectedReturnDate, now);
    return {
      _id: gp._id, number: gp.number, date: gp.date, party: partyOf(gp), reason: gp.reason, warehouse: gp.warehouse ? `${gp.warehouse.code}` : '',
      expectedReturnDate: gp.expectedReturnDate, returnDueSource: gp.returnDueSource || 'ENTERED', daysOverdue: days, overdue: isOverdue(gp, now),
      dueSoon: days <= 0 && days >= -7, returnStatus: gp.returnStatus, exitedAt: gp.exitedAt || null,
      pending, pendingQty: round2(pending.reduce((s, l) => s + l.outstanding, 0)), pendingValue: round2(pending.reduce((s, l) => s + l.value, 0)),
      reminders: Number(gp.reminder?.count || 0), lastReminderAt: gp.reminder?.lastAt || null, nextReminderAt: gp.reminder?.nextAt || null,
      escalated: Number(gp.reminder?.level || 0) >= 2, deliveryChallanNumber: gp.deliveryChallanNumber || null,
    };
  }).filter((r) => !rx || rx.test(r.number) || rx.test(r.party) || r.pending.some((l) => rx.test(l.sku) || rx.test(l.name)));
  const overdue = list.filter((r) => r.overdue);
  const byParty = [...overdue.reduce((m, r) => {
    const e = m.get(r.party) || { party: r.party, passes: 0, pendingValue: 0, oldestDays: 0 };
    e.passes += 1; e.pendingValue = round2(e.pendingValue + r.pendingValue); e.oldestDays = Math.max(e.oldestDays, r.daysOverdue);
    return m.set(r.party, e);
  }, new Map()).values()].sort((a, b) => b.pendingValue - a.pendingValue);
  /* Escalation history is history: it includes passes since returned, written off or cancelled. */
  const logged = await GatePass.find({ type: 'RGP', 'reminderLog.0': { $exists: true } }).sort({ 'reminder.lastAt': -1, updatedAt: -1 }).limit(100)
    .select('number party reminderLog status returnStatus').populate('party.supplier', 'name').populate('party.customer', 'name').lean();
  const escalations = logged.flatMap((gp) => (gp.reminderLog || []).map((l) => ({ ...l, number: gp.number, gatePass: gp._id, party: partyOf(gp), passStatus: gp.status, returnStatus: gp.returnStatus })))
    .sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 40);
  return {
    asOf: now, settings,
    summary: {
      open: list.length, overdue: overdue.length, escalated: overdue.filter((r) => r.escalated).length,
      dueThisWeek: list.filter((r) => r.dueSoon).length,
      overdueValue: round2(overdue.reduce((s, r) => s + r.pendingValue, 0)),
      oldestDaysOverdue: overdue.reduce((m, r) => Math.max(m, r.daysOverdue), 0),
    },
    rows: list, byParty, history: escalations,
  };
}

export async function passHistory(id) {
  const gp = await populated(GatePass.findById(id)).populate('returns.receivedBy', 'name').populate('postedBy', 'name').populate('cancelledBy', 'name').lean();
  if (!gp) throw notFound('Gate pass not found');
  return {
    _id: gp._id, number: gp.number, type: gp.type, party: partyOf(gp), status: gp.status, returnStatus: gp.returnStatus,
    expectedReturnDate: gp.expectedReturnDate, daysOverdue: daysOverdue(gp.expectedReturnDate), overdue: isOverdue(gp),
    pending: pendingOf(gp), reminder: gp.reminder || {}, reminders: [...(gp.reminderLog || [])].reverse(),
    returns: (gp.returns || []).map((r) => ({ date: r.date, documentNo: r.documentNo, remarks: r.remarks, receivedBy: r.receivedBy?.name || null, lines: r.lines })).reverse(),
    postedAt: gp.postedAt, postedBy: gp.postedBy?.name || null, exitedAt: gp.exitedAt || null,
    cancelledAt: gp.cancelledAt || null, cancelledBy: gp.cancelledBy?.name || null, cancelReason: gp.cancelReason || null,
    writeOffReason: gp.writeOffReason || null, deliveryChallanNumber: gp.deliveryChallanNumber || null,
  };
}

let timer = null;
/** Every 15 minutes while the server runs (GATEPASS_REMINDER_EVERY_MIN); GATEPASS_REMINDERS=off stops the timer. */
export function startGatePassReminderTimer({ everyMs = (Number(process.env.GATEPASS_REMINDER_EVERY_MIN) || 15) * 60_000 } = {}) {
  if (timer || String(process.env.GATEPASS_REMINDERS || '').toLowerCase() === 'off') return timer;
  const tick = () => sendOverdueReminders().catch((err) => console.error('[gate-pass reminders]', err.message));
  timer = setInterval(tick, everyMs);
  timer.unref?.();
  setTimeout(tick, 30_000).unref?.();
  return timer;
}

export default { getSettings, settingsView, saveSettings, sendOverdueReminders, remindNow, overdueDashboard, passHistory, stopFields, defaultDueDate, daysOverdue, isOverdue, pendingOf, cleanSettings, dueFilter, startGatePassReminderTimer };
