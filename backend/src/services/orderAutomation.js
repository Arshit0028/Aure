import { singleFlight } from './performancePolicy.js';
import mongoose from 'mongoose';
import { recordAudit } from './audit.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';
import { STAGE, PHASES } from './o2c/stages.js';

/**
 * Automation from sales to dispatch (round 110) — the system takes the hand-offs and the chasing;
 * who decides what does not change.
 *
 *   Order step reminders   every open order's current step (services/o2c/derive.js knows it and
 *                          since when) is watched. Once it has waited longer than the time set for
 *                          its phase, the desk that owns it is reminded — a Sales step goes to the
 *                          order's salesperson — with a link to where the step is done; again every
 *                          `repeatEveryHours`; management is told from reminder `escalateAfter + 1`;
 *                          after `stopAfter` it stays on the board without more messages; a step
 *                          older than `ignoreOlderThanDays` is backlog, not nudged. Dispatch steps
 *                          after the shipment is created are the shipment reminders' (round 109);
 *                          payment follow-up has its own reminders.
 *   Production hand-over   when Design freezes the drawings and BOM, the order is handed to
 *                          Production at once (the freeze is the decision; the hand-over is a
 *                          hand-off) — a switch, like Sales → Design on confirmation.
 *   Ready for dispatch     when goods for an order enter finished goods, its salesperson is told
 *                          they can release it for dispatch; once Sales has released it (or goods
 *                          arrive after the release), Dispatch is told how many can ship now.
 *
 * Every automatic action is kept on the order (OrderLifecycle.automationLog) and in the audit trail.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const HOUR = 3_600_000;
const r1 = (n) => Math.round((Number(n) || 0) * 10) / 10;
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const nameOf = (a) => a?.name || a?.email || null;

/* -------------------------------------------------------------------------- *
 * Settings — with a reason and a history
 * -------------------------------------------------------------------------- */

const KEY = 'o2c.automation';
export const REMIND_PHASES = ['SALES', 'ENGINEERING', 'COSTING', 'MATERIALS', 'PRODUCTION', 'DISPATCH'];
export const DEFAULT_AUTOMATION = Object.freeze({
  productionHandoverOnFreeze: true,
  readyForDispatchNotices: true,
  reminders: Object.freeze({
    enabled: true,
    /** Hours an order may wait on a step of each phase before its desk is reminded. */
    afterHours: Object.freeze({ SALES: 24, ENGINEERING: 48, COSTING: 24, MATERIALS: 48, PRODUCTION: 72, DISPATCH: 8 }),
    repeatEveryHours: 24,
    escalateAfterReminders: 2,
    stopAfterReminders: 5,
    ignoreOlderThanDays: 45,
  }),
});
const MANUAL_GAP_MIN = 15;

/** Pure: checks and normalises a settings change. Tested. */
export function cleanAutomationSettings(input = {}, base = DEFAULT_AUTOMATION) {
  const num = (v, lo, hi, label) => {
    const n = Number(v);
    if (v === '' || v == null || !Number.isFinite(n) || n < lo || n > hi) throw badRequest(`${label} must be a number from ${lo} to ${hi}.`);
    return Math.round(n * 10) / 10;
  };
  const bool = (v, b) => (v === undefined ? b : Boolean(v));
  const rb = { ...DEFAULT_AUTOMATION.reminders, ...(base.reminders || {}) };
  const ri = input.reminders || {};
  const afterHours = { ...DEFAULT_AUTOMATION.reminders.afterHours, ...(rb.afterHours || {}) };
  for (const k of REMIND_PHASES) if (ri.afterHours?.[k] !== undefined) afterHours[k] = num(ri.afterHours[k], 1, 2000, `Hours before reminding (${k.toLowerCase()})`);
  const pick = (k, lo, hi, label, whole = false) => {
    if (ri[k] === undefined) return rb[k];
    const n = num(ri[k], lo, hi, label);
    return whole ? Math.round(n) : n;
  };
  return {
    productionHandoverOnFreeze: bool(input.productionHandoverOnFreeze, base.productionHandoverOnFreeze ?? true),
    readyForDispatchNotices: bool(input.readyForDispatchNotices, base.readyForDispatchNotices ?? true),
    reminders: {
      enabled: bool(ri.enabled, rb.enabled),
      afterHours,
      repeatEveryHours: pick('repeatEveryHours', 1, 336, 'Repeat every (hours)'),
      escalateAfterReminders: pick('escalateAfterReminders', 1, 20, 'Tell management after', true),
      stopAfterReminders: pick('stopAfterReminders', 1, 50, 'Stop after', true),
      ignoreOlderThanDays: pick('ignoreOlderThanDays', 1, 365, 'Leave alone after (days)', true),
    },
  };
}

let cache = { at: 0, value: null };
export async function getAutomationSettings({ fresh = false } = {}) {
  if (!fresh && cache.value && Date.now() - cache.at < 60_000) return cache.value;
  const row = M('AppSetting') ? await M('AppSetting').findOne({ key: KEY }).lean() : null;
  const value = cleanAutomationSettings(row?.value || {}, DEFAULT_AUTOMATION);
  cache = { at: Date.now(), value };
  return value;
}

const PHASE_LABEL = Object.fromEntries(PHASES.map((p) => [p.key, p.name]));
export async function automationView() {
  const row = await M('AppSetting').findOne({ key: KEY }).lean();
  const { getPolicy } = await import('./o2c/policy.js');
  const policy = await getPolicy();
  const { autoReleaseEnabled } = await import('./fgAutoRelease.js');
  return {
    settings: await getAutomationSettings({ fresh: true }),
    defaults: DEFAULT_AUTOMATION,
    phases: REMIND_PHASES.map((k) => ({ key: k, label: k === 'DISPATCH' ? 'Release for dispatch (until a shipment is created)' : PHASE_LABEL[k] })),
    /* Automation that already runs elsewhere, shown so the whole picture is in one place. */
    elsewhere: [
      { key: 'designHandoverOnConfirm', label: 'Confirming an order hands it to Design (Order workflow policy)', on: Boolean(policy.designHandoverOnConfirm) },
      { key: 'fgAutoRelease', label: 'What final inspection accepts goes into finished goods by itself (server setting FG_AUTO_RELEASE)', on: autoReleaseEnabled() },
      { key: 'materialCheck', label: 'Moving a work order to production checks its material at once; a goods receipt re-checks the work orders waiting on it', on: true },
      { key: 'finalInspection', label: 'Sending a work order to quality opens its final inspection', on: true },
      { key: 'invoiceDraft', label: 'Creating a shipment generates its sales invoice for Accounts', on: true },
      { key: 'challanOnClearance', label: 'The dispatch clearance issues the delivery challan and gate pass', on: true },
      { key: 'shipmentReminders', label: 'Shipment step reminders — invoice, packing, clearance, gate, POD (Dispatch desk › Reminders)', on: true },
    ],
    history: (row?.history || []).slice(-20).reverse().map((h) => ({ at: h.at, by: h.byName || null, reason: h.reason })),
  };
}

export async function saveAutomationSettings({ value = {}, reason, actor }) {
  const why = String(reason || '').trim().slice(0, 300);
  if (why.length < 5) throw badRequest('Say why the automation is changing (at least 5 characters).');
  const before = await getAutomationSettings({ fresh: true });
  const next = cleanAutomationSettings(value, before);
  const b = before.reminders; const n = next.reminders;
  const changed = [
    before.productionHandoverOnFreeze !== next.productionHandoverOnFreeze && `production hand-over on freeze ${next.productionHandoverOnFreeze ? 'on' : 'off'}`,
    before.readyForDispatchNotices !== next.readyForDispatchNotices && `ready-for-dispatch notices ${next.readyForDispatchNotices ? 'on' : 'off'}`,
    b.enabled !== n.enabled && `order reminders ${n.enabled ? 'on' : 'off'}`,
    ...REMIND_PHASES.filter((k) => b.afterHours[k] !== n.afterHours[k]).map((k) => `${k.toLowerCase()} after ${n.afterHours[k]} h`),
    b.repeatEveryHours !== n.repeatEveryHours && `repeat every ${n.repeatEveryHours} h`,
    b.escalateAfterReminders !== n.escalateAfterReminders && `management after ${n.escalateAfterReminders}`,
    b.stopAfterReminders !== n.stopAfterReminders && `stop after ${n.stopAfterReminders}`,
    b.ignoreOlderThanDays !== n.ignoreOlderThanDays && `leave alone after ${n.ignoreOlderThanDays} days`,
  ].filter(Boolean);
  await M('AppSetting').updateOne({ key: KEY }, {
    $set: { value: next, reason: why, updatedBy: actor?._id },
    $push: { history: { at: new Date(), by: actor?._id, byName: nameOf(actor), reason: `${why}${changed.length ? ` — ${changed.join(', ')}` : ''}` } },
  }, { upsert: true });
  cache = { at: 0, value: null };
  await recordAudit({ action: 'UPDATE', module: 'sales', entityType: 'AppSetting', entityNumber: 'Sales-to-dispatch automation', actor, message: `${changed.join(', ') || 'no change'} — ${why}` }).catch(() => {});
  return automationView();
}

/* -------------------------------------------------------------------------- *
 * Whose step it is (pure, tested)
 * -------------------------------------------------------------------------- */

const DESK_PERMISSION = {
  Sales: 'sales.update', Design: 'design.update', Costing: 'design.update', Management: 'approvals.approve',
  Production: 'production.update', Store: 'inventory.update', Purchase: 'purchase.update', Quality: 'quality.update',
  Dispatch: 'dispatch.update', Gate: 'gate.update', Accounts: 'accounts.post',
};
const MODULE_DESK = { sales: 'Sales', design: 'Design', costing: 'Design', approvals: 'Management', production: 'Production', inventory: 'Store', purchase: 'Purchase', quality: 'Quality', dispatch: 'Dispatch', gate: 'Gate', accounts: 'Accounts' };

/* What to do at the steps recorded on the order itself (the derivation links the document steps). */
const ACTION = {
  'O2C-105': 'Attach the customer PO on the sales order',
  'O2C-106': 'Review the customer PO — commercial terms, scope, delivery',
  'O2C-107': 'Decide whether the customer PO is clear and complete',
  'O2C-108': 'Get the clarification or revised PO from the customer',
  'O2C-109': 'Confirm the sales order',
  'O2C-110': 'Hand the order over to Design',
  'O2C-201': 'Review the PO and specifications (technical review)',
  'O2C-202': 'Mark the technical inputs complete — or raise a clarification',
  'O2C-203': 'Raise the technical clarification through Sales',
  'O2C-204': 'Get the customer\'s clarification or approval',
  'O2C-302': 'Calculate the order margin',
  'O2C-303': 'Submit the costing and margin to management',
  'O2C-304': 'Approve or return the order\'s costing and margin',
  'O2C-305': 'Optimise the cost / commercial review',
  'O2C-306': 'Decide whether the customer must revise the order',
  'O2C-307': 'Negotiate or amend the order with the customer',
  'O2C-308': 'Freeze the drawings and BOM',
  'O2C-309': 'Hand the order over to Production',
  'O2C-401': 'Plan and schedule the work orders',
  'O2C-505': 'Record the final inspection',
};

/** Steps another automation already chases: the shipment's own steps and payment follow-up. */
const SHIPMENT_STEPS = new Set(['O2C-602', 'O2C-603', 'O2C-604', 'O2C-605']);

/**
 * The desk that owns an order's current step and the permission that reaches it. `current` is
 * derive's current step (code, department, go); `order` carries dispatchDecision and whether it has
 * a live shipment. Returns null when this automation leaves the step alone.
 */
export function deskFor(current = {}, order = {}) {
  const code = current.code;
  const stage = STAGE[code];
  if (!stage) return null;
  /* Confirmed before the workflow went live: tracked, not gated — its early steps were never
     recorded, so a reminder would chase a step nobody can complete. */
  if (order.enforced === false) return null;
  if (stage.phase === 'FINANCE' || SHIPMENT_STEPS.has(code)) return null;
  if ((code === 'O2C-505' || code === 'O2C-601') && order.hasShipment) return null;
  if (code === 'O2C-601' && (order.dispatchDecision || 'PENDING') !== 'YES') {
    /* Held or declined by Sales is a decision taken, not a step waiting. */
    if (['HOLD', 'NO'].includes(order.dispatchDecision)) return null;
    return { desk: 'Sales', permission: 'sales.update', phase: 'DISPATCH', action: 'Release the order for dispatch', toOwner: true };
  }
  let desk = String(stage.department || '').split('/')[0].trim();
  /* The way to do the step names a different desk (no work order yet: Production opens it; inspected
     and nothing to pack yet: Sales releases, then Dispatch creates the shipment). */
  const perms = current.go?.perm || [];
  if (perms.length && DESK_PERMISSION[desk] && !perms.some((p) => p.split('.')[0] === DESK_PERMISSION[desk].split('.')[0])) {
    desk = MODULE_DESK[perms[0].split('.')[0]] || desk;
  }
  const permission = DESK_PERMISSION[desk];
  if (!permission) return null;
  const releaseStage = code === 'O2C-601' || (code === 'O2C-505' && ['Sales', 'Dispatch'].includes(desk));
  if (code === 'O2C-505' && desk === 'Sales' && ['HOLD', 'NO'].includes(order.dispatchDecision)) return null;
  return { desk, permission, phase: releaseStage ? 'DISPATCH' : stage.phase, action: current.go?.label || ACTION[code] || stage.name, toOwner: desk === 'Sales' };
}

/** Pure: whether an order is ready for a hand-off, and to whom. `pos` is soDispatch.positions()'s row. */
export function readinessOf(pos = {}) {
  const lines = pos.lines || [];
  const released = r3(lines.reduce((t, l) => t + (Number(l.releasedToFg) || 0), 0));
  const decision = pos.salesDecision || 'PENDING';
  if (decision === 'YES') {
    const qty = r3(pos.totals?.available || 0);
    return qty > 0 ? { kind: 'SHIP', desk: 'Dispatch', qty, released } : null;
  }
  if (decision !== 'PENDING') return null;
  /* Goods in FG made for the order and not yet on a shipment. */
  const waiting = r3(lines.reduce((t, l) => t + Math.max(0, Math.min((l.woOpen || []).reduce((a, w) => a + (Number(w.open) || 0), 0), (Number(l.remaining) || 0) - (Number(l.planned) || 0))), 0));
  return waiting > 0 ? { kind: 'RELEASE', desk: 'Sales', qty: waiting, released } : null;
}

/* -------------------------------------------------------------------------- *
 * The record
 * -------------------------------------------------------------------------- */

async function logOn(soId, entry) {
  await M('OrderLifecycle').collection.updateOne({ salesOrder: new mongoose.Types.ObjectId(S(soId)) }, { $push: { automationLog: { $each: [{ at: new Date(), ...entry }], $slice: -200 } } });
}

async function recipientsFor(permission, { owner = null, toOwner = false, escalate = false, people }) {
  const { usersWithPermission } = await import('./salesNotifications.js');
  const holders = async (perm) => { if (!people.has(perm)) people.set(perm, (await usersWithPermission(perm)).map((u) => S(u._id))); return people.get(perm); };
  let to = [];
  if (toOwner && owner) {
    const u = await M('User').findOne({ _id: owner, isActive: { $ne: false } }).select('_id').lean();
    if (u) to = [S(u._id)];
  }
  if (!to.length) to = await holders(permission);
  if (!to.length && permission === 'gate.update') to = await holders('dispatch.update');
  if (escalate) to = [...new Set([...to, ...await holders('admin.read')])];
  return to;
}

/* -------------------------------------------------------------------------- *
 * Ready for dispatch — Sales, then Dispatch
 * -------------------------------------------------------------------------- */

/**
 * Called when goods enter finished goods and when Sales releases an order. Tells the next desk,
 * once per change (claimed on the order, so two calls at once send one notice).
 */
export async function dispatchReadiness(soId, { cause = '', actor = null } = {}) {
  if (!soId || !mongoose.isValidObjectId(S(soId))) return null;
  const settings = await getAutomationSettings();
  if (!settings.readyForDispatchNotices) return null;
  const { positions } = await import('./soDispatch.js');
  const [pos] = await positions([soId]).catch(() => []);
  if (!pos) return null;
  const r = readinessOf(pos);
  if (!r) return null;
  const { ensureLifecycle } = await import('./o2c/lifecycle.js');
  await ensureLifecycle(soId).catch(() => null);
  const claim = await M('OrderLifecycle').collection.updateOne(
    { salesOrder: new mongoose.Types.ObjectId(S(soId)), $or: [{ readyNotice: { $exists: false } }, { readyNotice: null }, { 'readyNotice.kind': { $ne: r.kind } }, { 'readyNotice.released': { $lt: r.released } }] },
    { $set: { readyNotice: { kind: r.kind, released: r.released, qty: r.qty, at: new Date() } } },
  );
  if (claim.modifiedCount !== 1) return null;
  const so = await M('SalesOrder').findById(soId).select('number owner customerName').setOptions({ skipPlantScope: true, skipOwnerScope: true }).lean();
  const people = new Map();
  const ship = r.kind === 'SHIP';
  const to = await recipientsFor(ship ? 'dispatch.create' : 'sales.update', { owner: so?.owner, toOwner: !ship, people });
  const items = (pos.lines || []).filter((l) => (ship ? l.available > 0 : l.releasedToFg > 0)).map((l) => `${l.sku || l.name} × ${ship ? l.available : l.releasedToFg}`).join(', ');
  const title = ship ? `${pos.number}: ${r.qty} ready to ship — create the shipment` : `${pos.number}: ${r.qty} in finished goods — release it for dispatch`;
  const body = ship
    ? `Sales has released ${pos.number} for dispatch and ${r.qty} can go now (${items}). Create the shipment on the Dispatch desk; its sales invoice goes to Accounts with it.`
    : `${r.qty} unit(s) made for ${pos.number} have passed final inspection and are in the finished-goods store (${items}). Release the order for dispatch so Dispatch can ship them.`;
  try {
    const { notify } = await import('./salesNotifications.js');
    await notify({ recipients: to, type: ship ? 'ORDER_READY_TO_SHIP' : 'ORDER_READY_FOR_RELEASE', module: ship ? 'dispatch' : 'sales', severity: 'INFO', title, body,
      entityType: 'SalesOrder', entityId: pos._id, entityNumber: pos.number, link: ship ? '/dispatch/desk' : `/sales/orders/${pos._id}` });
  } catch { /* still recorded */ }
  const text = `${ship ? 'Dispatch told' : 'Sales told'}: ${title.replace(`${pos.number}: `, '')}${cause ? ` (${cause})` : ''}`;
  await logOn(soId, { kind: 'NOTICE', code: 'O2C-601', text, desk: r.desk, recipients: to.length, byName: 'Automatic' });
  await recordAudit({ action: 'UPDATE', module: ship ? 'dispatch' : 'sales', entityType: 'SalesOrder', entityId: pos._id, entityNumber: pos.number, actorName: 'System', message: `Automatic: ${text}; ${to.length} told` }).catch(() => {});
  return { ...r, recipients: to.length };
}

/** Fire-and-record: never fails the caller's own work. */
export async function dispatchReadinessSafe(soId, opts) {
  try { return await dispatchReadiness(soId, opts); } catch (err) { console.error('[order automation] readiness', err.message); return null; }
}

/* -------------------------------------------------------------------------- *
 * Production hand-over on freeze (called inside freezeEngineering's order lock)
 * -------------------------------------------------------------------------- */

/** Pure, tested: production is on plan while every work order not yet built has a planned end ahead. */
const BUILT_STAGES = ['COMPLETED', 'INSPECTION', 'QC_PASSED', 'INVOICING', 'CLOSED'];
export function productionOnPlan(wos = [], now = new Date()) {
  const open = wos.filter((w) => !BUILT_STAGES.includes(w.productionStage));
  return open.length > 0 && open.every((w) => w.plannedEnd && new Date(w.plannedEnd) > now);
}

/**
 * Pure, tested: since when the current step has been this desk's. `stepOwner` is what was seen last;
 * a new step starts its clock when the derivation saw it change (current.since), a new desk on the
 * same step when it is first seen.
 */
export function ownerSince({ key, code, current = {}, stepOwner = null, now = new Date() }) {
  if (stepOwner?.key === key && stepOwner.since) return { since: new Date(stepOwner.since), changed: false };
  const sameCodeAsBefore = stepOwner?.key && String(stepOwner.key).split('|')[0] === code;
  const since = !sameCodeAsBefore && current.code === code && current.since ? new Date(current.since) : now;
  return { since, changed: true };
}

async function seenOwner(lc, key, code, now) {
  const o = ownerSince({ key, code, current: lc.current || {}, stepOwner: lc.stepOwner, now });
  if (o.changed) {
    await M('OrderLifecycle').collection.updateOne(
      { _id: lc._id, $or: [{ stepOwner: { $exists: false } }, { stepOwner: null }, { 'stepOwner.key': { $ne: key } }] },
      { $set: { stepOwner: { key, since: o.since } } },
    );
  }
  return o.since;
}

/** Pure decision, tested: hand over now? */
export const handOverOnFreeze = (settings, lc) => Boolean(settings?.productionHandoverOnFreeze && lc?.freeze?.at && !lc?.productionHandover?.at);

/* -------------------------------------------------------------------------- *
 * Order step reminders
 * -------------------------------------------------------------------------- */

const OPEN_ORDER = { deletedAt: null, confirmedAt: { $ne: null }, status: { $nin: ['CANCELLED', 'CLOSED', 'SHORT_CLOSED', 'DRAFT'] } };

/**
 * Sends the order reminders due now. `soId` + `force` is "Remind now" on one order (once per
 * 15 minutes, recorded with the person's name).
 */
export async function sendOrderReminders({ now = new Date(), soId = null, force = false, actor = null } = {}) {
  const settings = await getAutomationSettings();
  const R = settings.reminders;
  if (!R.enabled && !force) return { checked: 0, sent: 0, disabled: true };
  const filter = soId ? { _id: new mongoose.Types.ObjectId(S(soId)), deletedAt: null } : OPEN_ORDER;
  const sos = await M('SalesOrder').find(filter).select('_id number owner dispatchDecision status').sort({ confirmedAt: 1 }).limit(soId ? 1 : 600)
    .setOptions({ skipPlantScope: true, skipOwnerScope: true, skipDivisionScope: true }).lean();
  if (!sos.length) {
    if (force) throw notFound('Sales order not found');
    return { checked: 0, sent: 0 };
  }
  await import('../models/salesCrm.js').catch(() => {});
  const { deriveMany } = await import('./o2c/derive.js');
  const { notify } = await import('./salesNotifications.js');
  const people = new Map();
  const sent = [];
  for (let i = 0; i < sos.length; i += 40) {
    const batch = sos.slice(i, i + 40);
    const derived = await deriveMany(batch.map((s) => s._id));
    const ids = batch.map((s) => s._id);
    const [lcs, ships, wos] = await Promise.all([
      M('OrderLifecycle').find({ salesOrder: { $in: ids } }).select('salesOrder current stepReminder stepOwner').lean(),
      M('Shipment').find({ salesOrder: { $in: ids }, status: { $ne: 'CANCELLED' } }).select('salesOrder').lean(),
      M('WorkOrder').find({ salesOrder: { $in: ids }, status: { $ne: 'CANCELLED' } }).select('salesOrder plannedEnd productionStage').lean(),
    ]);
    const lcOf = new Map(lcs.map((l) => [S(l.salesOrder), l]));
    const hasShip = new Set(ships.map((s) => S(s.salesOrder)));
    for (const d of derived) {
      const so = batch.find((s) => S(s._id) === S(d.order._id));
      const lc = lcOf.get(S(d.order._id));
      if (!so || !lc) continue;
      if (['CANCELLED', 'CLOSED'].includes(d.order.status)) continue;
      const owner = deskFor(d.current, { dispatchDecision: so.dispatchDecision, hasShipment: hasShip.has(S(so._id)), enforced: d.enforced });
      if (!owner) { if (force) throw conflict(`${so.number} is at ${d.current.code} ${d.current.name} — ${d.enforced === false ? 'it was confirmed before the workflow went live (tracked only)' : d.current.code >= 'O2C-602' ? 'its shipment\'s own reminders cover it' : 'nothing for a desk to do there'}.`); continue; }
      /* Production on plan: not late before the planned end. */
      if (!force && d.current.code === 'O2C-501' && productionOnPlan(wos.filter((w) => S(w.salesOrder) === S(so._id)), now)) continue;
      const key = `${d.current.code}|${owner.desk}`;
      const since = await seenOwner(lc, key, d.current.code, now);
      const waited = r1((now - since) / HOUR);
      if (!force && waited < (R.afterHours[owner.phase] ?? Infinity)) continue;
      if (!force && waited > R.ignoreOlderThanDays * 24) continue;
      const st = lc.stepReminder || {};
      const same = st.key === key;
      if (force && same && st.lastAt) {
        const ago = (now - new Date(st.lastAt)) / 60_000;
        if (ago >= 0 && ago < MANUAL_GAP_MIN) throw conflict(`${owner.desk} was reminded about ${so.number} ${Math.max(1, Math.round(ago))} min ago — remind again after ${MANUAL_GAP_MIN} minutes.`);
      }
      if (!force && same && st.nextAt && new Date(st.nextAt) > now) continue;
      const count = same ? (Number(st.count) || 0) + 1 : 1;
      if (!force && count > R.stopAfterReminders) continue;
      const escalated = count > R.escalateAfterReminders;
      const claim = await M('OrderLifecycle').collection.updateOne(
        { _id: lc._id, ...(same ? { 'stepReminder.key': key, 'stepReminder.count': st.count } : { $or: [{ stepReminder: { $exists: false } }, { stepReminder: null }, { 'stepReminder.key': { $ne: key } }] }) },
        { $set: { stepReminder: { code: d.current.code, key, count, lastAt: now, nextAt: new Date(now.getTime() + R.repeatEveryHours * HOUR) } } },
      );
      if (claim.modifiedCount !== 1) continue;
      const to = await recipientsFor(owner.permission, { owner: so.owner, toOwner: owner.toOwner, escalate: escalated, people });
      const what = owner.action;
      const title = `${so.number}: ${what}${escalated ? ' — escalated' : ''}`;
      const body = `${so.number} has been at ${d.current.code} ${d.current.name} for ${waited} h — ${owner.desk}: ${what}.${d.current.summary ? ` ${d.current.summary}.` : ''} Reminder ${count}${escalated ? ', management told as well' : ''}.`;
      try {
        await notify({ recipients: to, type: escalated ? 'ORDER_STEP_ESCALATED' : 'ORDER_STEP_REMINDER', module: 'sales', severity: escalated ? 'WARNING' : 'INFO', title, body,
          entityType: 'SalesOrder', entityId: so._id, entityNumber: so.number, link: d.current.go?.href || `/o2c/orders/${so._id}` });
      } catch { /* still recorded */ }
      const text = `Reminder ${count}${escalated ? ' (escalated)' : ''}${force ? ' sent by hand' : ''}: ${owner.desk} — ${what} — waiting ${waited} h at ${d.current.code}`;
      await logOn(so._id, { kind: 'REMINDER', code: d.current.code, text, desk: owner.desk, recipients: to.length, escalated, manual: force, byName: force ? nameOf(actor) : 'Automatic' });
      await recordAudit({ action: 'UPDATE', module: 'sales', entityType: 'SalesOrder', entityId: so._id, entityNumber: so.number, actor: force ? actor : undefined, actorName: force ? undefined : 'System', message: `${text}; ${to.length} told` }).catch(() => {});
      sent.push({ number: so.number, code: d.current.code, desk: owner.desk, count, escalated, recipients: to.length, waitedHours: waited });
    }
  }
  return { checked: sos.length, sent: sent.length, reminders: sent };
}

/** The order's automation: where it waits, whose step it is, and everything done automatically. */
export async function orderAutomationView(soId, { now = new Date() } = {}) {
  if (!mongoose.isValidObjectId(S(soId))) throw notFound('Sales order not found.');
  const { deriveOrder } = await import('./o2c/derive.js');
  const d = await deriveOrder(soId);
  if (!d) throw notFound('Sales order not found.');
  const so = await M('SalesOrder').findById(soId).select('number owner dispatchDecision').setOptions({ skipPlantScope: true, skipOwnerScope: true }).lean();
  const lc = await M('OrderLifecycle').findOne({ salesOrder: soId }).select('current stepReminder stepOwner automationLog readyNotice').lean();
  const hasShipment = Boolean(await M('Shipment').exists({ salesOrder: soId, status: { $ne: 'CANCELLED' } }));
  const owner = deskFor(d.current, { dispatchDecision: so?.dispatchDecision, hasShipment, enforced: d.enforced });
  const key = owner ? `${d.current.code}|${owner.desk}` : null;
  const since = owner && lc ? await seenOwner(lc, key, d.current.code, now) : null;
  const settings = await getAutomationSettings();
  const waited = since ? r1((now - new Date(since)) / HOUR) : 0;
  return {
    current: { code: d.current.code, name: d.current.name, status: d.current.status, summary: d.current.summary, go: d.current.go || null },
    owner: owner ? { desk: owner.desk, action: owner.action, phase: owner.phase } : null,
    coveredBy: !owner && d.enforced === false ? 'TRACKED_ONLY' : !owner && hasShipment && ['O2C-505', 'O2C-601', 'O2C-602', 'O2C-603', 'O2C-604', 'O2C-605'].includes(d.current.code) ? 'SHIPMENT' : !owner && STAGE[d.current.code]?.phase === 'FINANCE' ? 'PAYMENT_FOLLOW_UP' : null,
    since: since || null,
    waitedHours: waited,
    late: Boolean(owner && since && waited >= (settings.reminders.afterHours[owner.phase] ?? Infinity)),
    reminders: key && lc?.stepReminder?.key === key ? lc.stepReminder.count || 0 : 0,
    log: (lc?.automationLog || []).slice().reverse(),
    enabled: settings.reminders.enabled,
  };
}

// Only the scheduled scan is coalesced; explicit manual reminders remain unchanged.
let timer = null;
export function startOrderAutomationTimer({ everyMs = (Number(process.env.ORDER_REMINDER_EVERY_MIN) || 15) * 60_000 } = {}) {
  if (timer || String(process.env.ORDER_REMINDERS || '').toLowerCase() === 'off') return timer;
  const tick = singleFlight(() => sendOrderReminders(), err => console.error('[order reminders]', err.message));
  timer = setInterval(tick, everyMs);
  if (timer.unref) timer.unref();
  setTimeout(tick, 90_000).unref?.();
  return timer;
}

export default {
  DEFAULT_AUTOMATION, REMIND_PHASES, cleanAutomationSettings, getAutomationSettings, automationView, saveAutomationSettings,
  deskFor, readinessOf, productionOnPlan, ownerSince, dispatchReadiness, dispatchReadinessSafe, handOverOnFreeze, sendOrderReminders, orderAutomationView, startOrderAutomationTimer,
};
