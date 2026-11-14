import mongoose from 'mongoose';
import { PaymentFollowUp, FOLLOW_UP_KINDS, FOLLOW_UP_OUTCOMES } from '../../models/receivables.js';
import { OrderLifecycle } from '../../models/orderLifecycle.js';
import { ensureLifecycle, pushHistory, tell, withOrderLock } from './lifecycle.js';
import { getPolicy } from './policy.js';
import { nextNumber } from '../numberSeries.js';
import { recordAudit } from '../audit.js';
import { unappliedOf } from '../ageing.js';
import { badRequest, conflict, notFound } from '../../utils/errors.js';

/**
 * Payment follow-up, payment received?, outstanding reminder and ageing, close sales order —
 * O2C-703 … 707.
 *
 * Sales and GST accounting, receivables and receipts (701, 702, 706) are the invoicing and
 * receipt services as they are. This adds what the flow asks for after the invoice:
 *
 *   703  a follow-up log per invoice — who was contacted, what they said (promise to pay by a
 *        date, dispute, no answer) and when to chase next — and a queue of invoices to chase,
 *        with their ageing
 *   705  formal payment reminders on an overdue invoice: numbered (RMD series), three levels
 *        (reminder, second reminder, final notice), emailed to the customer through the mail
 *        centre when it has an address, announced to Accounts and Sales; the final notice is
 *        escalated to management
 *   707  closing the order once it is delivered, invoiced and paid, with nothing left open; or
 *        short-closing it (a sales approver, with a reason) when the rest will not be supplied
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const nameOf = (u) => u?.name || u?.email || null;
const txt = (v, max = 1000) => String(v ?? '').replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ').trim().slice(0, max);
const PAID_TOLERANCE = 0.5;
const IST = 5.5 * 3600e3;
const dayNo = (d) => Math.floor((new Date(d).getTime() + IST) / 86400000);
const istDate = (n) => new Date(n * 86400000 - IST);
const fmtDate = (d) => (d ? new Date(d).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' }) : '—');
const inr = (n) => `₹${r2(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/* -------------------------------------------------------------------------- *
 * Ageing
 * -------------------------------------------------------------------------- */

export const BUCKETS = [
  { key: 'NOT_DUE', label: 'Not due' },
  { key: 'D1_30', label: '1–30 days' },
  { key: 'D31_60', label: '31–60 days' },
  { key: 'D61_90', label: '61–90 days' },
  { key: 'D90_PLUS', label: 'Over 90 days' },
];

/** Pure: days past due (India time) and the ageing bucket. An invoice without a due date is due on its date. */
export function ageingOf(inv, today = new Date()) {
  const due = inv?.dueDate || inv?.date || null;
  const days = due ? dayNo(today) - dayNo(due) : 0;
  const bucket = days <= 0 ? 'NOT_DUE' : days <= 30 ? 'D1_30' : days <= 60 ? 'D31_60' : days <= 90 ? 'D61_90' : 'D90_PLUS';
  return { dueDate: due ? new Date(due) : null, daysOverdue: Math.max(0, days), bucket };
}

/** Pure: the letter for a reminder level. */
export function reminderLetter({ level, invoice, customer, ageing, company }) {
  const who = customer?.contactPerson ? `Dear ${customer.contactPerson},` : 'Dear Sir / Madam,';
  const facts = `invoice ${invoice.number} dated ${fmtDate(invoice.date)} for ${inr(invoice.grandTotal)}, due on ${fmtDate(ageing.dueDate)}, has ${inr(invoice.outstanding)} outstanding — ${ageing.daysOverdue} day(s) past due`;
  const body = level >= 3
    ? `This is our final notice. Despite our earlier reminders, ${facts}. Please arrange payment within 7 days of this notice. If we do not hear from you, we will have to put further supplies on hold and take the matter up formally.`
    : level === 2
      ? `This is our second reminder: ${facts}. We have not yet received payment or a date for it. Please arrange payment, or tell us when we can expect it, by return.`
      : `This is a friendly reminder that our ${facts}. If payment is already on its way, please share the remittance details so we can apply it; otherwise please arrange payment at the earliest.`;
  return [who, '', body, '', 'If there is any query on the invoice, please let us know so that we can resolve it.', '', 'Regards,', `Accounts — ${company || 'Accounts department'}`].join('\n');
}

async function loadInvoice(id) {
  if (!mongoose.isValidObjectId(S(id))) throw notFound('Invoice not found.');
  const inv = await M('SalesInvoice').findById(id).select('number date dueDate status customer salesOrder grandTotal amountPaid outstanding createdBy').populate('customer', 'name code email phone contactPerson').lean();
  if (!inv) throw notFound('Invoice not found.');
  const so = inv.salesOrder ? await M('SalesOrder').findById(inv.salesOrder).select('number owner salesOwner createdBy').lean() : null;
  return { inv, so };
}

const open = (inv) => inv.status === 'POSTED' && Number(inv.outstanding || 0) > 0.005;

/* -------------------------------------------------------------------------- *
 * O2C-703 the follow-up queue and log
 * -------------------------------------------------------------------------- */

export async function followUpQueue({ bucket, customer, search, due, limit = 300 } = {}) {
  const q = { status: 'POSTED', outstanding: { $gt: 0.005 } };
  if (customer && mongoose.isValidObjectId(S(customer))) q.customer = customer;
  if (search) {
    const rx = new RegExp(String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const custIds = (await M('Customer').find({ name: rx }).select('_id').limit(50).lean()).map((c) => c._id);
    q.$or = [{ number: rx }, ...(custIds.length ? [{ customer: { $in: custIds } }] : [])];
  }
  const invs = await M('SalesInvoice').find(q).select('number date dueDate customer salesOrder grandTotal amountPaid outstanding')
    .populate('customer', 'name code email phone contactPerson').sort({ dueDate: 1, date: 1 }).limit(Math.min(Number(limit) || 300, 1000)).lean();
  const ids = invs.map((i) => i._id);
  const fus = ids.length ? await PaymentFollowUp.find({ invoice: { $in: ids } }).sort({ at: -1 }).select('invoice kind outcome at byName remarks promisedDate promisedAmount nextFollowUpOn reminderLevel reminderNumber').lean() : [];
  const sos = new Map((await M('SalesOrder').find({ _id: { $in: invs.map((i) => i.salesOrder).filter(Boolean) } }).select('number').lean()).map((s) => [S(s._id), s.number]));
  const today = dayNo(new Date());
  const rows = invs.map((inv) => {
    const mine = fus.filter((f) => S(f.invoice) === S(inv._id));
    const last = mine[0] || null;
    const promise = mine.find((f) => f.promisedDate);
    const reminders = mine.filter((f) => f.kind === 'REMINDER');
    const a = ageingOf(inv);
    const next = last?.nextFollowUpOn || null;
    const brokenPromise = Boolean(promise && dayNo(promise.promisedDate) < today);
    return {
      _id: inv._id, number: inv.number, date: inv.date, dueDate: a.dueDate, customer: inv.customer, salesOrder: inv.salesOrder ? { _id: inv.salesOrder, number: sos.get(S(inv.salesOrder)) } : null,
      grandTotal: r2(inv.grandTotal), amountPaid: r2(inv.amountPaid), outstanding: r2(inv.outstanding), daysOverdue: a.daysOverdue, bucket: a.bucket,
      followUps: mine.length, lastFollowUp: last && { kind: last.kind, outcome: last.outcome, at: last.at, byName: last.byName, remarks: last.remarks },
      nextFollowUpOn: next, promise: promise && { date: promise.promisedDate, amount: promise.promisedAmount, broken: brokenPromise },
      reminders: reminders.length, lastReminder: reminders[0] ? { number: reminders[0].reminderNumber, level: reminders[0].reminderLevel, at: reminders[0].at } : null,
      due: next ? dayNo(next) <= today : a.bucket !== 'NOT_DUE' || brokenPromise,
    };
  });
  let out = rows;
  if (bucket && bucket !== 'ALL') out = out.filter((r) => r.bucket === bucket);
  if (due === true || due === 'true') out = out.filter((r) => r.due);
  out.sort((a, b) => Number(b.due) - Number(a.due) || b.daysOverdue - a.daysOverdue || String(a.number).localeCompare(String(b.number)));
  const totals = Object.fromEntries(BUCKETS.map((b) => [b.key, { count: 0, outstanding: 0 }]));
  for (const r of rows) { totals[r.bucket].count += 1; totals[r.bucket].outstanding = r2(totals[r.bucket].outstanding + r.outstanding); }
  return { rows: out, totals, buckets: BUCKETS, outstanding: r2(rows.reduce((t, r) => t + r.outstanding, 0)), dueToday: rows.filter((r) => r.due).length };
}

export async function invoiceFollowUps(invoiceId) {
  const { inv, so } = await loadInvoice(invoiceId);
  const history = await PaymentFollowUp.find({ invoice: inv._id }).sort({ at: -1 }).lean();
  return { invoice: { ...inv, salesOrderNumber: so?.number || null }, ageing: ageingOf(inv), history, kinds: FOLLOW_UP_KINDS.filter((k) => k !== 'REMINDER'), outcomes: FOLLOW_UP_OUTCOMES.filter((o) => o !== 'REMINDER_SENT') };
}

function stamp(inv, so) {
  const a = ageingOf(inv);
  return {
    invoice: inv._id, invoiceNumber: inv.number, salesOrder: inv.salesOrder || undefined, salesOrderNumber: so?.number,
    customer: inv.customer?._id || inv.customer, customerName: inv.customer?.name,
    outstanding: r2(inv.outstanding), dueDate: a.dueDate, daysOverdue: a.daysOverdue, bucket: a.bucket,
  };
}

function dateIn(value, label, { minDay, maxDay }) {
  if (value == null || value === '') return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw badRequest(`${label} is not a date.`);
  if (minDay != null && dayNo(d) < minDay) throw badRequest(`${label} cannot be in the past.`);
  if (maxDay != null && dayNo(d) > maxDay) throw badRequest(`${label} is more than a year away.`);
  return d;
}

/**
 * What a follow-up on this invoice says, read and checked — nothing written. The rules are the
 * ones recordFollowUp has always applied; they are here so a conversation that covers several
 * invoices can be checked in full before the first row is saved.
 */
function readFollowUp(inv, body = {}) {
  if (!open(inv)) throw conflict(`${inv.number} has nothing outstanding${inv.status !== 'POSTED' ? ` (it is ${String(inv.status).toLowerCase()})` : ''} — there is nothing to follow up.`);
  const kind = String(body.kind || '').toUpperCase();
  const outcome = String(body.outcome || '').toUpperCase();
  if (!FOLLOW_UP_KINDS.includes(kind) || kind === 'REMINDER') throw badRequest(`How was the customer contacted: ${FOLLOW_UP_KINDS.filter((k) => k !== 'REMINDER').join(', ').toLowerCase()}? (A formal reminder is sent with "Send reminder".)`);
  if (!FOLLOW_UP_OUTCOMES.includes(outcome) || outcome === 'REMINDER_SENT') throw badRequest(`What did the customer say: ${FOLLOW_UP_OUTCOMES.filter((o) => o !== 'REMINDER_SENT').join(', ').toLowerCase().replace(/_/g, ' ')}?`);
  const remarks = txt(body.remarks, 1000);
  if (remarks.length < 5) throw badRequest('Note what was said (at least 5 characters) — the next person to chase reads it.');
  const today = dayNo(new Date());
  const promisedDate = dateIn(body.promisedDate, 'The promised date', { minDay: today, maxDay: today + 366 });
  let promisedAmount = body.promisedAmount != null && body.promisedAmount !== '' ? r2(body.promisedAmount) : null;
  if (['PROMISED', 'PART_PAYMENT_PROMISED'].includes(outcome)) {
    if (!promisedDate) throw badRequest('A promise to pay needs the date the customer gave.');
    if (outcome === 'PROMISED' && promisedAmount == null) promisedAmount = r2(inv.outstanding);
    if (!(promisedAmount > 0)) throw badRequest('Enter the amount promised.');
  } else if (promisedDate || promisedAmount != null) {
    throw badRequest('A promised date or amount goes with the outcome "promised" or "part payment promised".');
  }
  if (promisedAmount != null && promisedAmount > r2(inv.outstanding) + PAID_TOLERANCE) throw badRequest(`${inr(promisedAmount)} is more than the ${inr(inv.outstanding)} outstanding on ${inv.number}.`);
  if (outcome === 'PART_PAYMENT_PROMISED' && promisedAmount >= r2(inv.outstanding)) throw badRequest('That is the full outstanding — record it as "promised".');
  let next = dateIn(body.nextFollowUpOn, 'The next follow-up date', { minDay: today, maxDay: today + 366 });
  if (!next && promisedDate) next = istDate(dayNo(promisedDate) + 1);
  if (!next && ['NO_RESPONSE', 'DISPUTE', 'OTHER'].includes(outcome)) next = istDate(today + 3);
  return { kind, outcome, remarks, promisedDate, promisedAmount, next };
}

/** The same checks as recordFollowUp, with nothing saved. */
export async function checkFollowUp({ invoiceId, body = {} }) {
  const { inv } = await loadInvoice(invoiceId);
  return readFollowUp(inv, body);
}

export async function recordFollowUp({ invoiceId, body = {}, actor, conversation = null }) {
  const { inv, so } = await loadInvoice(invoiceId);
  const { kind, outcome, remarks, promisedDate, promisedAmount, next } = readFollowUp(inv, body);
  const row = await PaymentFollowUp.create({
    ...stamp(inv, so), kind, outcome, at: new Date(), by: actor?._id, byName: nameOf(actor),
    contactPerson: txt(body.contactPerson, 120) || inv.customer?.contactPerson || undefined, remarks,
    promisedDate: promisedDate || undefined, promisedAmount: promisedAmount ?? undefined, nextFollowUpOn: next || undefined,
    ...(conversation ? { conversation: String(conversation).slice(0, 40) } : {}),
    createdBy: actor?._id,
  });
  await recordAudit({ action: 'UPDATE', module: 'accounts', entityType: 'SalesInvoice', entityId: inv._id, entityNumber: inv.number, actor,
    message: `Payment follow-up (${kind.toLowerCase()}): ${outcome.toLowerCase().replace(/_/g, ' ')}${promisedDate ? ` — ${inr(promisedAmount)} by ${fmtDate(promisedDate)}` : ''}. ${remarks.slice(0, 200)}` });
  if (outcome === 'DISPUTE') await tell('sales.update', { order: so, title: `${inv.number}: customer disputes the invoice`, body: `${inv.customer?.name || 'The customer'}: ${remarks.slice(0, 200)} — Sales to resolve it with them (O2C-703).`, severity: 'WARNING' });
  if (outcome === 'ESCALATED') await tell('approvals.approve', { order: so, title: `${inv.number}: payment escalated`, body: `${inr(inv.outstanding)} outstanding, ${ageingOf(inv).daysOverdue} day(s) past due — ${remarks.slice(0, 200)}`, severity: 'WARNING' });
  return row.toObject();
}

/* -------------------------------------------------------------------------- *
 * O2C-705 outstanding reminder
 * -------------------------------------------------------------------------- */

export async function sendReminder({ invoiceId, body = {}, actor }) {
  const { inv, so } = await loadInvoice(invoiceId);
  if (!open(inv)) throw conflict(`${inv.number} has nothing outstanding — no reminder to send.`);
  const a = ageingOf(inv);
  if (a.daysOverdue <= 0) throw conflict(`${inv.number} is due on ${fmtDate(a.dueDate)} — not overdue yet. Record a follow-up instead of a reminder.`);
  /* A reminder whose email failed did not reach the customer: it neither counts as a level nor blocks a retry. */
  const earlier = (await PaymentFollowUp.find({ invoice: inv._id, kind: 'REMINDER' }).sort({ at: -1 }).select('reminderNumber reminderLevel at emailStatus').lean())
    .filter((r) => r.emailStatus !== 'FAILED');
  if (earlier[0] && dayNo(earlier[0].at) === dayNo(new Date())) throw conflict(`${earlier[0].reminderNumber} was sent today — give the customer time to answer.`);
  if (earlier.length >= 3) throw conflict(`The final notice (${earlier[0].reminderNumber}) has already gone on ${fmtDate(earlier[0].at)}. Escalate it — record a follow-up with the outcome "escalated".`);
  const level = earlier.length + 1;
  const profile = await M('CompanyProfile')?.findOne({}).select('name legalName').lean().catch(() => null);
  const letter = txt(body.letter, 4000) || reminderLetter({ level, invoice: inv, customer: inv.customer, ageing: a, company: profile?.legalName || profile?.name });
  const number = await nextNumber('PaymentReminder');
  const title = level >= 3 ? 'Final notice' : level === 2 ? 'Second reminder' : 'Payment reminder';
  const subject = `${title}: invoice ${inv.number} — ${inr(inv.outstanding)} outstanding`;

  /* Emailed to the customer when it has an address (or one is given), through the mail centre. */
  const to = [].concat(body.to || inv.customer?.email || []).map((e) => String(e).trim()).filter(Boolean);
  const wantEmail = body.email !== false;
  if (body.email === true && !to.length) throw badRequest(`${inv.customer?.name || 'The customer'} has no email address — add one on the customer master, or send the reminder without email.`);
  let emailStatus = 'NOT_SENT'; let emailError; let emailLog;
  if (wantEmail && to.length) {
    try {
      const { sendDocumentEmail } = await import('../salesEmail.js');
      const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
      const log = await sendDocumentEmail({
        entityType: 'SalesInvoice', entity: { _id: inv._id, number: inv.number, customer: inv.customer?._id }, to, subject,
        bodyHtml: esc(letter).replace(/\n/g, '<br>'), bodyText: letter, templateCode: 'PAYMENT_REMINDER', actor,
      });
      emailStatus = 'SENT'; emailLog = log?._id;
    } catch (err) {
      emailStatus = 'FAILED'; emailError = String(err.message || err).slice(0, 300);
    }
  }
  const today = dayNo(new Date());
  const next = dateIn(body.nextFollowUpOn, 'The next follow-up date', { minDay: today, maxDay: today + 366 }) || istDate(today + (level >= 3 ? 7 : 5));
  const row = await PaymentFollowUp.create({
    ...stamp(inv, so), kind: 'REMINDER', outcome: 'REMINDER_SENT', at: new Date(), by: actor?._id, byName: nameOf(actor),
    contactPerson: inv.customer?.contactPerson || undefined, remarks: `${title} ${number}${emailStatus === 'SENT' ? ` emailed to ${to.join(', ')}` : emailStatus === 'FAILED' ? ` — email failed: ${emailError}` : ' — not emailed'}`,
    reminderNumber: number, reminderLevel: level, letter, emailTo: to, emailStatus, emailError, emailLog, nextFollowUpOn: next, createdBy: actor?._id,
  });
  await recordAudit({ action: 'SUBMIT', module: 'accounts', entityType: 'SalesInvoice', entityId: inv._id, entityNumber: inv.number, actor,
    message: `${title} ${number} (level ${level}): ${inr(inv.outstanding)} outstanding, ${a.daysOverdue} day(s) past due — ${emailStatus === 'SENT' ? `emailed to ${to.join(', ')}` : emailStatus === 'FAILED' ? `email failed: ${emailError}` : 'not emailed'}` });
  try {
    const { announceAsync } = await import('../notificationCentre.js');
    announceAsync('SalesInvoice.overdue', { _id: inv._id, number: inv.number, customer: inv.customer, dueDate: a.dueDate, balanceDue: inv.outstanding, owner: so?.owner || so?.salesOwner || so?.createdBy }, { actor });
  } catch { /* the queue shows it */ }
  if (level >= 3) await tell('approvals.approve', { order: so, title: `${inv.number}: final notice sent`, body: `${inv.customer?.name || 'Customer'} — ${inr(inv.outstanding)} outstanding, ${a.daysOverdue} day(s) past due (O2C-705).`, severity: 'WARNING' });
  return row.toObject();
}

/* -------------------------------------------------------------------------- *
 * O2C-707 close the sales order
 * -------------------------------------------------------------------------- */

const LIVE_WO_DONE = ['CLOSED', 'CANCELLED'];

/** Everything that must be true to close (or short-close) the order, as checks. */
export async function closureView(soId) {
  if (!mongoose.isValidObjectId(S(soId))) throw notFound('Sales order not found.');
  const so = await M('SalesOrder').findById(soId).select('number status confirmedAt cancelledAt closedAt lines customer').lean();
  if (!so) throw notFound('Sales order not found.');
  const lc = await OrderLifecycle.findOne({ salesOrder: so._id }).select('enforced closure').lean();
  const policy = await getPolicy();
  const controls = Boolean(lc?.enforced) && policy.dispatchControlsRequired;
  const { invoicedBySoLine } = await import('../workOrderBilling.js');
  const invoiced = await invoicedBySoLine(so);
  const shipments = await M('Shipment').find({ salesOrder: so._id, status: { $nin: ['CANCELLED', 'REJECTED'] } }).select('number status').lean();
  const invoices = await M('SalesInvoice').find({ salesOrder: so._id, status: { $nin: ['CANCELLED', 'VOID'] } }).select('number status outstanding grandTotal').lean();
  const wos = await M('WorkOrder').find({ salesOrder: so._id, status: { $ne: 'CANCELLED' } }).select('number status productionStage').lean();
  const receipts = await M('CustomerReceipt').find({ salesOrder: so._id, status: 'POSTED' }).select('number amount allocations').lean();

  const lines = (so.lines || []).map((l) => {
    const ordered = r2(l.quantity); const delivered = r2(l.deliveredQty || 0); const billed = r2(invoiced.get(S(l._id)) || 0);
    return { _id: l._id, item: l.productCode || l.productName || l.description || 'Line', ordered, delivered, invoiced: billed, shortfall: r2(Math.max(0, ordered - delivered)), unbilled: r2(Math.max(0, delivered - billed)) };
  });
  const short = lines.filter((l) => l.shortfall > 0);
  const unbilled = lines.filter((l) => l.unbilled > 0);
  const drafts = invoices.filter((i) => i.status !== 'POSTED');
  const owing = invoices.filter((i) => i.status === 'POSTED' && Number(i.outstanding || 0) > PAID_TOLERANCE);
  const planned = shipments.filter((s) => ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'].includes(s.status));
  const noPod = shipments.filter((s) => s.status === 'POSTED');
  const openWos = wos.filter((w) => !LIVE_WO_DONE.includes(w.status) && w.productionStage !== 'CLOSED');
  const held = receipts.map((r) => ({ number: r.number, unapplied: unappliedOf(r) })).filter((r) => r.unapplied > 0.005);
  const c = (key, label, ok, detail, { warn = false, shortOk = false } = {}) => ({ key, label, result: ok ? 'OK' : warn ? 'WARN' : 'NOT_OK', detail: ok ? null : detail, shortOk });
  const checks = [
    c('DELIVERED', 'Every line delivered in full', !short.length, short.map((l) => `${l.item}: ${l.delivered} of ${l.ordered} delivered`).join('; '), { shortOk: true }),
    c('INVOICED', 'Everything delivered is invoiced', !unbilled.length && !drafts.length, [...unbilled.map((l) => `${l.item}: ${l.unbilled} delivered, not invoiced`), ...drafts.map((i) => `${i.number} is ${String(i.status).toLowerCase()}`)].join('; ')),
    c('PAID', 'Invoices paid in full', !owing.length, owing.map((i) => `${i.number}: ${inr(i.outstanding)} outstanding`).join('; ')),
    c('POD', 'Every shipment acknowledged by the customer (POD)', !noPod.length, noPod.map((s) => `${s.number} has no delivery acknowledgement`).join('; '), { warn: !controls }),
    c('NO_OPEN_SHIPMENT', 'No dispatch still planned', !planned.length, planned.map((s) => `${s.number} is ${String(s.status).toLowerCase().replace(/_/g, ' ')} — cancel it or dispatch it`).join('; ')),
    c('WORK_ORDERS', 'Work orders closed', !openWos.length, openWos.map((w) => `${w.number} is ${String(w.productionStage || w.status).toLowerCase().replace(/_/g, ' ')}`).join('; ')),
    c('ADVANCES', 'No customer money left unapplied on the order', !held.length, held.map((r) => `${r.number}: ${inr(r.unapplied)} unapplied — apply or refund it`).join('; '), { warn: true }),
  ];
  const blocking = (mode) => checks.filter((x) => x.result === 'NOT_OK' && !(mode === 'SHORT_CLOSE' && x.shortOk));
  const state = so.status === 'CLOSED' || ['CLOSED', 'SHORT_CLOSED'].includes(lc?.closure?.status) ? (lc?.closure?.status || 'CLOSED') : so.status === 'CANCELLED' ? 'CANCELLED' : 'OPEN';
  return {
    order: { _id: so._id, number: so.number, status: so.status, confirmedAt: so.confirmedAt },
    state, closure: lc?.closure?.at ? lc.closure : null, controls, lines, checks,
    canClose: state === 'OPEN' && Boolean(so.confirmedAt) && !blocking('CLOSE').length,
    canShortClose: state === 'OPEN' && Boolean(so.confirmedAt) && short.length > 0 && !blocking('SHORT_CLOSE').length,
    warnings: checks.filter((x) => x.result === 'WARN').map((x) => `${x.label}: ${x.detail}`),
  };
}

export async function closeOrder({ soId, mode = 'CLOSE', reason, actor, can = () => false }) {
  const m = mode === 'SHORT_CLOSE' ? 'SHORT_CLOSE' : 'CLOSE';
  if (m === 'SHORT_CLOSE' && !can('sales.approve')) throw Object.assign(new Error('Short-closing an order needs a sales approver (sales.approve).'), { status: 403, statusCode: 403, expose: true, code: 'FORBIDDEN' });
  const why = txt(reason, 500);
  if (m === 'SHORT_CLOSE' && why.length < 10) throw badRequest('Say why the rest of the order will not be supplied (at least 10 characters) — it stays on the order for audit.');
  return withOrderLock(soId, async () => {
    const v = await closureView(soId);
    if (v.state !== 'OPEN') throw conflict(`${v.order.number} is already ${v.state.toLowerCase().replace(/_/g, '-')}.`);
    if (!v.order.confirmedAt) throw conflict(`${v.order.number} was never confirmed — cancel it instead of closing it.`);
    const shortLines = v.lines.filter((l) => l.shortfall > 0);
    if (m === 'CLOSE' && shortLines.length) throw conflict(`${v.order.number} is not fully delivered (${shortLines.map((l) => `${l.item}: ${l.delivered} of ${l.ordered}`).join('; ')}). Deliver the rest, or short-close it with a reason.`);
    if (m === 'SHORT_CLOSE' && !shortLines.length) throw conflict(`${v.order.number} is delivered in full — close it rather than short-closing it.`);
    const blocking = v.checks.filter((x) => x.result === 'NOT_OK' && !(m === 'SHORT_CLOSE' && x.shortOk));
    if (blocking.length) throw Object.assign(conflict(`${v.order.number} cannot be closed yet: ${blocking.map((x) => `${x.label} — ${x.detail}`).join(' | ')}`, { checks: blocking }), { code: 'O2C_NOT_CLOSABLE' });
    const now = new Date();
    const status = m === 'SHORT_CLOSE' ? 'SHORT_CLOSED' : 'CLOSED';
    const note = why || (v.warnings.length ? `Closed with: ${v.warnings.join('; ')}` : 'Delivered, invoiced and paid');
    const upd = await M('SalesOrder').collection.updateOne({ _id: v.order._id, status: { $nin: ['CLOSED', 'CANCELLED'] } }, { $set: {
      status: 'CLOSED', closedAt: now, closedBy: actor?._id || null, closeReason: note, shortClosed: m === 'SHORT_CLOSE',
      ...(m === 'SHORT_CLOSE' ? { shortClosedLines: shortLines.map((l) => ({ line: l._id, quantity: l.shortfall })) } : {}),
      updatedAt: now, updatedBy: actor?._id || null,
    } });
    if (upd.modifiedCount !== 1) throw conflict(`${v.order.number} changed a moment ago — reload it.`);
    const lc = await ensureLifecycle(v.order._id);
    lc.closure = { status, reason: note, checks: { checks: v.checks, lines: v.lines }, by: actor?._id, byName: nameOf(actor), at: now };
    pushHistory(lc, 'CLOSE_SALES_ORDER', m === 'SHORT_CLOSE' ? 'Order short-closed' : 'Order closed', actor, note);
    await lc.save();
    await recordAudit({ action: m === 'SHORT_CLOSE' ? 'OVERRIDE' : 'UPDATE', module: 'sales', entityType: 'SalesOrder', entityId: v.order._id, entityNumber: v.order.number, actor,
      before: { status: v.order.status }, after: { status: 'CLOSED', closure: status },
      message: m === 'SHORT_CLOSE' ? `Short-closed: ${shortLines.map((l) => `${l.item} ${l.shortfall} not supplied`).join('; ')} — ${note}` : `Closed — ${note}` });
    return closureView(v.order._id);
  });
}

export default { BUCKETS, ageingOf, reminderLetter, followUpQueue, invoiceFollowUps, recordFollowUp, checkFollowUp, sendReminder, closureView, closeOrder };
