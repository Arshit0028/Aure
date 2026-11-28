import mongoose from 'mongoose';
import { recordAudit } from './audit.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';

/**
 * The shipment's process: where it is, who is next, how long it has waited — and the record of
 * every step (round 109). Nothing here changes the flow (round 108):
 *
 *   Dispatch creates the shipment → Accounts posts its sales invoice → Dispatch packs → Dispatch
 *   clears (the challan is issued) → the gate checks it out → Dispatch records the delivery.
 *
 *   nextStep()       pure: the step a shipment is waiting on, whose it is, and since when.
 *   processView()    one timeline per shipment: its own audit trail, its invoice's, the copies
 *                    printed (each with its verify ID), tracking, and every reminder sent — with
 *                    the milestones and the time each step took.
 *   reminders        a timer reminds the desk that owns the next step once it has waited longer
 *                    than the setting for that step; again every `repeatEveryHours`; management is
 *                    told as well after `escalateAfterReminders`. Each reminder is claimed with one
 *                    conditional update (two processes never send the same one), kept on the
 *                    shipment (`reminderLog`) and in the audit trail. It stops the moment the step
 *                    is done — the next step starts its own clock.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const SYS = { skipPlantScope: true, skipOwnerScope: true, skipDivisionScope: true };
const HOUR = 3_600_000;
const r1 = (n) => Math.round((Number(n) || 0) * 10) / 10;
const latest = (...ds) => ds.filter(Boolean).map((d) => new Date(d)).sort((a, b) => b - a)[0] || null;

export const STEPS = {
  RELEASE: { label: 'Dispatch releases the shipment', owner: 'Dispatch', permission: 'dispatch.update' },
  INVOICE: { label: 'Accounts raises and posts the sales invoice', owner: 'Accounts', permission: 'accounts.post' },
  PACK: { label: 'Dispatch records the packing', owner: 'Dispatch', permission: 'dispatch.update' },
  TRANSPORT: { label: 'Accounts adds the vehicle and LR to the invoice', owner: 'Accounts', permission: 'accounts.post' },
  CLEAR: { label: 'Dispatch gives the dispatch clearance (issues the challan)', owner: 'Dispatch', permission: 'dispatch.update' },
  CHALLAN: { label: 'Dispatch issues the delivery challan', owner: 'Dispatch', permission: 'dispatch.update' },
  GATE: { label: 'The gate checks the vehicle out', owner: 'Gate', permission: 'gate.update' },
  POD: { label: 'Dispatch records the delivery (POD)', owner: 'Dispatch', permission: 'dispatch.update' },
  DONE: { label: 'Delivered', owner: null, permission: null },
  CANCELLED: { label: 'Cancelled', owner: null, permission: null },
};

/* -------------------------------------------------------------------------- *
 * Where it is (pure, tested)
 * -------------------------------------------------------------------------- */

/** What is still missing on the invoice before clearance (vehicle; transporter and LR for a transporter). */
export function transportMissing(d = {}) {
  const out = [];
  if (!d.vehicleNumber) out.push('vehicle');
  if ((d.mode || 'TRANSPORTER') === 'TRANSPORTER') {
    if (!d.transporter) out.push('transporter');
    if (!d.lrNumber || !d.lrDate) out.push('LR');
  }
  return out;
}

/**
 * The step a shipment waits on. `inv` is its sales invoice (or null), `controls` whether the
 * order-to-cash dispatch controls apply (gate-out after the challan).
 */
export function nextStep(sh = {}, inv = null, { controls = true } = {}) {
  const step = (key, since, extra = {}) => ({ key, ...STEPS[key], since: since ? new Date(since) : null, ...extra });
  if (['CANCELLED'].includes(sh.status)) return step('CANCELLED', sh.cancelledAt);
  if (sh.status === 'COMPLETED' || sh.deliveredAt) return step('DONE', sh.deliveredAt);
  const plan = Boolean(inv && inv.origin === 'DISPATCH_PLAN' && inv.status !== 'CANCELLED');
  if (['DRAFT', 'REJECTED', 'PENDING_APPROVAL'].includes(sh.status)) return step('RELEASE', sh.createdAt);
  if (sh.status === 'APPROVED') {
    if (plan) {
      if (inv.status !== 'POSTED') return step('INVOICE', inv.createdAt || sh.createdAt);
      if (!sh.packing?.at) return step('PACK', inv.postedAt);
      const missing = transportMissing(inv.dispatchDetails || {});
      if (missing.length) return step('TRANSPORT', latest(inv.postedAt, sh.packing.at), { missing });
      return step('CLEAR', latest(inv.postedAt, sh.packing.at, inv.dispatchDetails?.updatedAt));
    }
    if (controls && !sh.packing?.at) return step('PACK', sh.updatedAt || sh.createdAt);
    if (controls && !sh.clearance?.at) return step('CLEAR', sh.packing?.at || sh.createdAt);
    return step('CHALLAN', latest(sh.clearance?.at, sh.packing?.at, sh.createdAt));
  }
  if (sh.status === 'POSTED') {
    if (controls && !sh.gateOut?.at) return step('GATE', sh.postedAt);
    return step('POD', sh.gateOut?.at || sh.postedAt);
  }
  return step('RELEASE', sh.createdAt);
}

/** Hours a shipment has waited on its step. */
export const waitedHours = (next, now = new Date()) => (next?.since ? r1((now - next.since) / HOUR) : 0);

/**
 * The milestones, with who did each and how long it took after the one before. Pure, tested.
 * `who` names the person per step from the audit trail where the shipment does not keep it.
 * For a shipment whose invoice came with the plan, the clearance issues the challan: one milestone.
 * A step the shipment went past without (controls off) is `skipped`, not "waiting".
 */
export function milestones(sh = {}, inv = null, who = {}) {
  const plan = Boolean(inv && inv.origin === 'DISPATCH_PLAN' && inv.status !== 'CANCELLED');
  const posted = plan && inv.status === 'POSTED';
  const rows = [
    ['CREATED', 'Shipment created', sh.createdAt, who.CREATED],
    ...(plan ? [['INVOICED', posted ? `Tax invoice ${inv.number} posted by Accounts` : 'Tax invoice posted by Accounts', posted ? inv.postedAt : null, who.INVOICE]] : []),
    ['PACKED', `Packed${sh.packing?.packingListNo ? ` — packing list ${sh.packing.packingListNo}` : ''}`, sh.packing?.at, sh.packing?.byName || who.PACKING],
    ...(plan
      ? [['CLEARED', `Dispatch clearance${sh.challanNumber ? ` — challan ${sh.challanNumber} issued` : ' — issues the challan'}`, sh.clearance?.at, sh.clearance?.byName || who.CLEARANCE]]
      : [['CLEARED', 'Dispatch clearance', sh.clearance?.at, sh.clearance?.byName || who.CLEARANCE],
        ['CHALLAN', `Challan${sh.challanNumber ? ` ${sh.challanNumber}` : ''} issued`, sh.postedAt, sh.dispatchedByName || who.CHALLAN]]),
    ['GATE_OUT', `Left the gate${sh.gateOut?.vehicleNumber ? ` on ${sh.gateOut.vehicleNumber}` : ''}`, sh.gateOut?.at, sh.gateOut?.byName || who.GATE],
    ['DELIVERED', `Delivered${sh.acknowledgement?.name ? ` — received by ${sh.acknowledgement.name}` : ''}`, sh.deliveredAt, who.DELIVERY],
  ];
  const lastDone = rows.reduce((k, r, idx) => (r[2] ? idx : k), -1);
  let prev = null;
  return rows.map(([key, label, at, by], idx) => {
    const d = at ? new Date(at) : null;
    const took = d && prev ? r1((d - prev) / HOUR) : null;
    if (d) prev = d;
    return { key, label, at: d, by: by || null, done: Boolean(d), skipped: !d && idx < lastDone, hoursAfterPrevious: took };
  });
}

/* -------------------------------------------------------------------------- *
 * Facts for many shipments at once (lists, reminders)
 * -------------------------------------------------------------------------- */

async function factsFor(shipments) {
  const invIds = [...new Set(shipments.map((s) => S(s.salesInvoice)).filter(Boolean))];
  const invs = invIds.length ? await M('SalesInvoice').find({ _id: { $in: invIds } })
    .select('number status origin createdAt postedAt dispatchDetails').setOptions(SYS).lean() : [];
  const invOf = new Map(invs.map((i) => [S(i._id), i]));
  /* Whether the dispatch controls apply, per order (policy switch × order enrolled). */
  const { getPolicy } = await import('./o2c/policy.js');
  const policy = await getPolicy();
  const soIds = [...new Set(shipments.map((s) => S(s.salesOrder)).filter(Boolean))];
  let enforced = new Set();
  if (policy.dispatchControlsRequired && soIds.length && M('OrderLifecycle')) {
    const lcs = await M('OrderLifecycle').find({ salesOrder: { $in: soIds }, enforced: true }).select('salesOrder').lean();
    enforced = new Set(lcs.map((l) => S(l.salesOrder)));
  }
  return (sh) => {
    const inv = sh.salesInvoice ? invOf.get(S(sh.salesInvoice)) || null : null;
    return { inv, controls: enforced.has(S(sh.salesOrder)) };
  };
}

/** Each shipment with its next step and how long it has waited. */
export async function withNextSteps(shipments, { now = new Date() } = {}) {
  const facts = await factsFor(shipments);
  const settings = await getReminderSettings().catch(() => DEFAULT_REMINDER_SETTINGS);
  return shipments.map((sh) => {
    const { inv, controls } = facts(sh);
    const n = nextStep(sh, inv, { controls });
    const open = !['DONE', 'CANCELLED'].includes(n.key);
    const waited = open ? waitedHours(n, now) : 0;
    /* Late: waited past the reminder time for its step (the desk has been or is about to be reminded). */
    const late = open && waited >= (settings.afterHours?.[n.key] ?? Infinity);
    return { ...sh, next: { key: n.key, label: n.label, owner: n.owner, since: n.since, waitedHours: waited, late, missing: n.missing || null, reminders: sh.stepReminder?.step === n.key ? sh.stepReminder.count || 0 : 0 } };
  });
}

/* -------------------------------------------------------------------------- *
 * The record of every step
 * -------------------------------------------------------------------------- */

/** Which step an audit entry belongs to — by what was done, not by loose wording. Pure, tested. */
export function stageOf(e = {}) {
  const m = String(e.message || '');
  if (/^Reminder\b/.test(m)) return 'REMINDER';
  if (e.entityType === 'SalesInvoice' || /^Tax invoice .* posted by Accounts/.test(m)) return 'INVOICE';
  if (e.action === 'CREATE') return 'CREATED';
  if (e.action === 'SUBMIT') return 'RELEASED';
  if (e.action === 'CANCEL') return 'CANCELLED';
  if (e.action === 'UPLOAD') return 'DOCUMENT';
  if (/^Packed\b/.test(m)) return 'PACKING';
  if (e.action === 'APPROVE' && /clearance/i.test(m)) return 'CLEARANCE';
  if (e.module === 'gate' || /^Left the gate/.test(m)) return 'GATE';
  if (e.action === 'POST' && /^Dispatched against/.test(m)) return 'CHALLAN';
  if (/^Delivery confirmed/.test(m)) return 'DELIVERY';
  if (/^Tracking:/.test(m)) return 'TRACKING';
  return 'SHIPMENT';
}
const PRINT_LABEL = { SALES_INVOICE: 'Tax invoice', TAX_INVOICE: 'Tax invoice', DELIVERY_CHALLAN: 'Delivery challan', GATE_PASS: 'Gate pass' };

export async function processView(shipmentId, { now = new Date() } = {}) {
  if (!mongoose.isValidObjectId(S(shipmentId))) throw badRequest('That is not a shipment id.');
  /* Through the model's plant scope, as the shipment page reads it. */
  const sh = await M('Shipment').findById(shipmentId).lean();
  if (!sh) throw notFound('Shipment not found');
  const facts = await factsFor([sh]);
  const { inv, controls } = facts(sh);

  const or = [{ entityType: 'Shipment', entityId: sh._id }];
  if (inv) or.push({ entityType: 'SalesInvoice', entityId: inv._id });
  const audits = M('AuditEvent') ? await M('AuditEvent').find({ $or: or }).sort({ createdAt: 1 }).limit(500)
    .select('action module entityType entityNumber message actorName createdAt').lean().catch(() => []) : [];
  /* Prints made before round 109 were registered under the file name's spelling (DC-2026-00002). */
  const numbers = [inv?.status === 'POSTED' ? inv.number : null, sh.challanNumber, sh.number].filter(Boolean).flatMap((n) => [n, n.replace(/\//g, '-')]);
  const prints = numbers.length && M('DocumentIssue') ? await M('DocumentIssue').find({ number: { $in: numbers } })
    .select('issueId kind number channel issuedByName pages createdAt').sort({ createdAt: 1 }).lean().catch(() => []) : [];

  /* Every step writes the audit trail (tracking updates included), so the trail is the record;
     the copies printed come from the document register, each with the ID printed in its footer. */
  const events = [
    ...audits.map((a) => ({ at: a.createdAt, stage: stageOf(a), who: a.actorName || 'System', text: a.message || a.action, source: a.entityType === 'SalesInvoice' ? 'Invoice' : 'Shipment' })),
    ...prints.map((p) => ({ at: p.createdAt, stage: 'PRINT', who: p.issuedByName || null, text: `${PRINT_LABEL[p.kind] || String(p.kind || 'Document').replace(/_/g, ' ').toLowerCase()} ${p.number} ${p.channel === 'EMAIL' ? 'e-mailed' : 'printed / downloaded'}${p.pages ? ` (${p.pages} page${p.pages === 1 ? '' : 's'})` : ''} — verify ID ${p.issueId}`, source: 'Print' })),
  ].filter((e) => e.at).sort((a, b) => new Date(a.at) - new Date(b.at));

  /* Who did each step, from the trail (the first entry of its kind; the invoice: who posted it). */
  const who = {};
  for (const a of audits) {
    const st = a.entityType === 'SalesInvoice' ? (a.action === 'POST' ? 'INVOICE' : null) : stageOf(a);
    if (st && st !== 'INVOICE' && !who[st]) who[st] = a.actorName || null;
    if (st === 'INVOICE' && a.entityType === 'SalesInvoice') who.INVOICE = a.actorName || null;
  }
  const next = nextStep(sh, inv, { controls });
  const ms = milestones(sh, inv, who);
  const first = ms.find((m) => m.done)?.at;
  const end = next.key === 'DONE' ? [...ms].reverse().find((m) => m.done)?.at : next.key === 'CANCELLED' ? (sh.cancelledAt ? new Date(sh.cancelledAt) : null) : now;
  const closed = ['DONE', 'CANCELLED'].includes(next.key);
  return {
    shipment: { _id: sh._id, number: sh.number, status: sh.status, invoiceDriven: Boolean(inv && inv.origin === 'DISPATCH_PLAN' && inv.status !== 'CANCELLED'), controls },
    next: { key: next.key, label: next.label, owner: next.owner, since: next.since, waitedHours: closed ? 0 : waitedHours(next, now), missing: next.missing || null },
    milestones: ms,
    totalHours: first && end ? r1((end - first) / HOUR) : 0,
    reminders: (sh.reminderLog || []).slice().reverse(),
    events,
  };
}

/* -------------------------------------------------------------------------- *
 * Reminders — settings with history
 * -------------------------------------------------------------------------- */

const KEY = 'dispatch.stepReminders';
export const DEFAULT_REMINDER_SETTINGS = Object.freeze({
  enabled: true,
  /** Hours a shipment may wait on each step before the desk that owns it is reminded. */
  afterHours: Object.freeze({ RELEASE: 4, INVOICE: 4, PACK: 8, TRANSPORT: 4, CLEAR: 4, CHALLAN: 8, GATE: 12, POD: 72 }),
  repeatEveryHours: 12,
  /** From this reminder on, management is told as well. */
  escalateAfterReminders: 2,
  /** No more automatic reminders for a step after this many — it stays red on the desk; "Remind now" still works. */
  stopAfterReminders: 6,
  /** A step waiting longer than this is a backlog to clear, not a nudge: shown late, not reminded automatically. */
  ignoreOlderThanDays: 30,
});
/** The least time between two reminders sent by hand for the same shipment. */
const MANUAL_GAP_MIN = 15;
const REMINDABLE = Object.keys(DEFAULT_REMINDER_SETTINGS.afterHours);

/** Pure: checks and normalises a settings change. Tested. */
export function cleanReminderSettings(input = {}, base = DEFAULT_REMINDER_SETTINGS) {
  const num = (v, lo, hi, label) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < lo || n > hi) throw badRequest(`${label} must be a number from ${lo} to ${hi}.`);
    return Math.round(n * 10) / 10;
  };
  const afterHours = { ...base.afterHours };
  for (const k of REMINDABLE) if (input.afterHours?.[k] !== undefined) afterHours[k] = num(input.afterHours[k], 0.5, 720, `Hours before reminding (${k.toLowerCase()})`);
  return {
    enabled: input.enabled === undefined ? base.enabled : Boolean(input.enabled),
    afterHours,
    repeatEveryHours: input.repeatEveryHours === undefined ? base.repeatEveryHours : num(input.repeatEveryHours, 1, 168, 'Repeat every (hours)'),
    escalateAfterReminders: input.escalateAfterReminders === undefined ? base.escalateAfterReminders : Math.round(num(input.escalateAfterReminders, 1, 20, 'Escalate after')),
    stopAfterReminders: input.stopAfterReminders === undefined ? (base.stopAfterReminders ?? DEFAULT_REMINDER_SETTINGS.stopAfterReminders) : Math.round(num(input.stopAfterReminders, 1, 50, 'Stop after')),
    ignoreOlderThanDays: input.ignoreOlderThanDays === undefined ? (base.ignoreOlderThanDays ?? DEFAULT_REMINDER_SETTINGS.ignoreOlderThanDays) : Math.round(num(input.ignoreOlderThanDays, 1, 365, 'Leave alone after (days)')),
  };
}

let cache = { at: 0, value: null };
export async function getReminderSettings({ fresh = false } = {}) {
  if (!fresh && cache.value && Date.now() - cache.at < 60_000) return cache.value;
  const row = M('AppSetting') ? await M('AppSetting').findOne({ key: KEY }).lean() : null;
  const value = cleanReminderSettings(row?.value || {}, DEFAULT_REMINDER_SETTINGS);
  cache = { at: Date.now(), value };
  return value;
}

export async function reminderSettingsView() {
  const row = await M('AppSetting').findOne({ key: KEY }).lean();
  return {
    settings: await getReminderSettings({ fresh: true }), defaults: DEFAULT_REMINDER_SETTINGS,
    steps: REMINDABLE.map((k) => ({ key: k, label: STEPS[k].label, owner: STEPS[k].owner })),
    history: (row?.history || []).slice(-20).reverse().map((h) => ({ at: h.at, by: h.byName || null, reason: h.reason })),
  };
}

export async function saveReminderSettings({ value = {}, reason, actor }) {
  const why = String(reason || '').trim().slice(0, 300);
  if (why.length < 5) throw badRequest('Say why the reminder settings are changing (at least 5 characters).');
  const before = await getReminderSettings({ fresh: true });
  const next = cleanReminderSettings(value, before);
  const changed = [
    before.enabled !== next.enabled && `reminders ${next.enabled ? 'on' : 'off'}`,
    before.repeatEveryHours !== next.repeatEveryHours && `repeat every ${next.repeatEveryHours} h`,
    before.escalateAfterReminders !== next.escalateAfterReminders && `escalate after ${next.escalateAfterReminders}`,
    before.stopAfterReminders !== next.stopAfterReminders && `stop after ${next.stopAfterReminders}`,
    before.ignoreOlderThanDays !== next.ignoreOlderThanDays && `leave alone after ${next.ignoreOlderThanDays} days`,
    ...REMINDABLE.filter((k) => before.afterHours[k] !== next.afterHours[k]).map((k) => `${k.toLowerCase()} after ${next.afterHours[k]} h`),
  ].filter(Boolean);
  await M('AppSetting').updateOne({ key: KEY }, {
    $set: { value: next, reason: why, updatedBy: actor?._id },
    $push: { history: { at: new Date(), by: actor?._id, byName: actor?.name || actor?.email, reason: `${why}${changed.length ? ` — ${changed.join(', ')}` : ''}` } },
  }, { upsert: true });
  cache = { at: 0, value: null };
  await recordAudit({ action: 'UPDATE', module: 'dispatch', entityType: 'AppSetting', entityNumber: 'Dispatch step reminders', actor, message: `${changed.join(', ') || 'no change'} — ${why}` }).catch(() => {});
  return reminderSettingsView();
}

/* -------------------------------------------------------------------------- *
 * Reminders — sending
 * -------------------------------------------------------------------------- */

const OPEN = ['DRAFT', 'REJECTED', 'PENDING_APPROVAL', 'APPROVED', 'POSTED'];
const linkFor = (sh, inv, key) => (['INVOICE', 'TRANSPORT'].includes(key) && inv ? `/accounts/sales-invoices?draft=${inv._id}` : `/dispatch/desk/shipments/${sh._id}`);

/**
 * Sends the reminders that are due now. `force` (a "remind now" click) sends for one shipment
 * whatever the clock says, still once per click and logged as MANUAL.
 */
export async function sendStepReminders({ now = new Date(), shipmentId = null, force = false, actor = null } = {}) {
  const settings = await getReminderSettings();
  if (!settings.enabled && !force) return { checked: 0, sent: 0, disabled: true };
  const filter = { salesOrder: { $ne: null }, status: { $in: OPEN } };
  if (shipmentId) filter._id = new mongoose.Types.ObjectId(S(shipmentId));
  const ships = await M('Shipment').find(filter)
    .select('number status salesOrder salesOrderNumber salesInvoice createdAt updatedAt packing clearance postedAt gateOut deliveredAt cancelledAt stepReminder')
    .sort({ createdAt: 1 }).limit(1000).setOptions(SYS).lean();
  const facts = await factsFor(ships);
  /* The notification model lives with the sales models: loaded here so a reminder is delivered
     whatever else this process has loaded (a worker, a script), not only logged. */
  await import('../models/salesCrm.js').catch(() => {});
  const { notify, usersWithPermission } = await import('./salesNotifications.js');
  const people = new Map();
  const who = async (perm) => { if (!people.has(perm)) people.set(perm, (await usersWithPermission(perm)).map((u) => S(u._id || u))); return people.get(perm); };
  const sent = [];
  for (const sh of ships) {
    const { inv, controls } = facts(sh);
    const n = nextStep(sh, inv, { controls });
    if (['DONE', 'CANCELLED'].includes(n.key) || !n.permission) continue;
    const waited = waitedHours(n, now);
    if (!force && waited < (settings.afterHours[n.key] ?? Infinity)) continue;
    if (!force && waited > settings.ignoreOlderThanDays * 24) continue;
    const st = sh.stepReminder || {};
    const sameStep = st.step === n.key;
    if (force && sameStep && st.lastAt) {
      const ago = (now - new Date(st.lastAt)) / 60_000;
      if (ago >= 0 && ago < MANUAL_GAP_MIN) throw conflict(`${n.owner || 'The desk'} was reminded about ${sh.number} ${Math.max(1, Math.round(ago))} min ago — remind again after ${MANUAL_GAP_MIN} minutes.`);
    }
    if (!force && sameStep && st.nextAt && new Date(st.nextAt) > now) continue;
    const count = sameStep ? (Number(st.count) || 0) + 1 : 1;
    if (!force && count > settings.stopAfterReminders) continue;
    const escalated = count > settings.escalateAfterReminders;
    /* Claim it: only if the reminder state is still what we read. */
    const claim = await M('Shipment').collection.updateOne(
      { _id: sh._id, ...(sameStep ? { 'stepReminder.step': n.key, 'stepReminder.count': st.count } : { $or: [{ stepReminder: { $exists: false } }, { 'stepReminder.step': { $ne: n.key } }, { stepReminder: null }] }) },
      { $set: { stepReminder: { step: n.key, count, lastAt: now, nextAt: new Date(now.getTime() + settings.repeatEveryHours * HOUR) } } },
    );
    if (claim.modifiedCount !== 1) continue;
    let to = await who(n.permission);
    if (!to.length && n.permission === 'gate.update') to = await who('dispatch.update');
    if (escalated) to = [...new Set([...to, ...await who('admin.read')])];
    const title = `${sh.number}: ${n.label}${escalated ? ' — escalated' : ''}`;
    const body = `${sh.number} (${sh.salesOrderNumber || ''}) has waited ${waited} h for: ${n.label}${n.missing?.length ? ` (missing: ${n.missing.join(', ')})` : ''}. Reminder ${count}${escalated ? ', escalated to management' : ''}.`;
    try {
      await notify({ recipients: to, type: escalated ? 'DISPATCH_STEP_ESCALATED' : 'DISPATCH_STEP_REMINDER', module: 'dispatch', severity: escalated ? 'WARNING' : 'INFO', title, body, entityType: 'Shipment', entityId: sh._id, entityNumber: sh.number, link: linkFor(sh, inv, n.key) });
    } catch { /* the reminder is still logged */ }
    const log = { at: now, step: n.key, label: n.label, waitedHours: waited, recipients: to.length, escalated, kind: force ? 'MANUAL' : 'AUTO', byName: force ? (actor?.name || actor?.email || null) : 'Automatic' };
    await M('Shipment').collection.updateOne({ _id: sh._id }, { $push: { reminderLog: { $each: [log], $slice: -100 } } });
    await recordAudit({ action: 'UPDATE', module: 'dispatch', entityType: 'Shipment', entityId: sh._id, entityNumber: sh.number, actor: force ? actor : undefined, actorName: force ? undefined : 'System',
      message: `Reminder ${count}${escalated ? ' (escalated)' : ''}${force ? ' sent by hand' : ''}: ${n.label} — waiting ${waited} h; ${to.length} told` }).catch(() => {});
    sent.push({ number: sh.number, step: n.key, count, escalated, recipients: to.length, waitedHours: waited });
  }
  return { checked: ships.length, sent: sent.length, reminders: sent };
}

let timer = null;
export function startDispatchReminderTimer({ everyMs = (Number(process.env.DISPATCH_REMINDER_EVERY_MIN) || 15) * 60_000 } = {}) {
  if (timer || String(process.env.DISPATCH_REMINDERS || '').toLowerCase() === 'off') return timer;
  const tick = () => sendStepReminders().catch((err) => console.error('[dispatch reminders]', err.message));
  timer = setInterval(tick, everyMs);
  if (timer.unref) timer.unref();
  setTimeout(tick, 60_000).unref?.();
  return timer;
}

export default { STEPS, nextStep, milestones, stageOf, waitedHours, transportMissing, withNextSteps, processView, sendStepReminders, startDispatchReminderTimer, getReminderSettings, reminderSettingsView, saveReminderSettings, cleanReminderSettings, DEFAULT_REMINDER_SETTINGS };
