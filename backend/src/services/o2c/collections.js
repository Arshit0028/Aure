import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { PaymentFollowUp, FOLLOW_UP_KINDS, FOLLOW_UP_OUTCOMES } from '../../models/receivables.js';
import { BUCKETS, followUpQueue, recordFollowUp, checkFollowUp } from './finance.js';
import { unappliedOf } from '../ageing.js';
import { badRequest, conflict, notFound } from '../../utils/errors.js';

/**
 * Payment follow-up for Sales — Sales › Payment follow-up.
 *
 * The invoices, the follow-up log, the ageing and every rule are Finance's receivables desk
 * (finance.js): nothing here books, settles or changes an invoice. What this adds is the way a
 * salesperson chases — by customer, not by invoice:
 *
 *   - the customers to ring today: a follow-up that has fallen due, a promise that was missed, an
 *     overdue invoice nobody has chased yet
 *   - one customer on one page: what they owe and how old it is, every invoice, what was said
 *     last time, money received and not yet applied
 *   - one conversation recorded once, against all the invoices it covered. A part payment the
 *     customer promises is spread over the oldest invoices first; each invoice's row then says
 *     exactly what was promised on it
 *   - the promises: what is due this week and what was missed
 *
 * A salesperson sees the invoices of the sales orders they may see (Setup › Record visibility);
 * Accounts sees them all. Formal reminders stay with Accounts.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const IST = 5.5 * 3600e3;
const dayNo = (d) => Math.floor((new Date(d).getTime() + IST) / 86400000);
const istDate = (n) => new Date(n * 86400000 - IST);
const isId = (v) => mongoose.isValidObjectId(S(v));
const BUCKET_RANK = Object.fromEntries(BUCKETS.map((b, i) => [b.key, i]));

/* -------------------------------------------------------------------------- *
 * Pure
 * -------------------------------------------------------------------------- */

/** Pure: the follow-up queue's invoice rows, one row per customer. `today` is an India-time day number. */
export function customerRollup(rows = [], today = dayNo(new Date())) {
  const by = new Map();
  for (const r of rows) {
    const id = S(r.customer);
    if (!by.has(id)) {
      by.set(id, {
        customer: r.customer, invoices: 0, outstanding: 0, overdue: 0, overdueInvoices: 0, oldestDays: 0, bucket: 'NOT_DUE',
        lastFollowUp: null, nextFollowUpOn: null, promise: null, missed: null, neverChased: 0, reminders: 0, due: false, owners: [],
      });
    }
    const c = by.get(id);
    c.invoices += 1;
    c.outstanding = r2(c.outstanding + r.outstanding);
    if (r.daysOverdue > 0) { c.overdue = r2(c.overdue + r.outstanding); c.overdueInvoices += 1; if (!r.followUps) c.neverChased += 1; }
    if (r.daysOverdue > c.oldestDays) c.oldestDays = r.daysOverdue;
    if (BUCKET_RANK[r.bucket] > BUCKET_RANK[c.bucket]) c.bucket = r.bucket;
    if (r.lastFollowUp && (!c.lastFollowUp || new Date(r.lastFollowUp.at) > new Date(c.lastFollowUp.at))) c.lastFollowUp = { ...r.lastFollowUp, invoice: r.number };
    if (r.nextFollowUpOn && (!c.nextFollowUpOn || new Date(r.nextFollowUpOn) < new Date(c.nextFollowUpOn))) c.nextFollowUpOn = r.nextFollowUpOn;
    if (r.promise?.date) {
      const slot = r.promise.broken ? 'missed' : 'promise';
      const cur = c[slot] || { amount: 0, count: 0, date: r.promise.date };
      cur.amount = r2(cur.amount + Number(r.promise.amount || 0)); cur.count += 1;
      if (new Date(r.promise.date) < new Date(cur.date)) cur.date = r.promise.date;
      c[slot] = cur;
    }
    c.reminders += r.reminders || 0;
    if (r.due) c.due = true;
    if (r.owner?.name && !c.owners.includes(r.owner.name)) c.owners.push(r.owner.name);
  }
  const out = [...by.values()];
  for (const c of out) c.daysToNext = c.nextFollowUpOn ? dayNo(c.nextFollowUpOn) - today : null;
  /* Who to ring first: the ones due today, then the oldest money, then the most money. */
  out.sort((a, b) => Number(b.due) - Number(a.due) || Number(Boolean(b.missed)) - Number(Boolean(a.missed)) || b.oldestDays - a.oldestDays || b.outstanding - a.outstanding);
  return out;
}

/** Pure: the tiles above the desk. */
export function summarise(rows = [], customers = customerRollup(rows), today = dayNo(new Date())) {
  const sum = (list, f) => r2(list.reduce((t, x) => t + f(x), 0));
  const promised = rows.filter((r) => r.promise?.date && !r.promise.broken && dayNo(r.promise.date) - today <= 6);
  const missed = rows.filter((r) => r.promise?.broken);
  const never = rows.filter((r) => r.daysOverdue > 0 && !r.followUps);
  const due = customers.filter((c) => c.due);
  return {
    outstanding: sum(rows, (r) => r.outstanding), invoices: rows.length, customers: customers.length,
    overdue: sum(rows.filter((r) => r.daysOverdue > 0), (r) => r.outstanding), overdueInvoices: rows.filter((r) => r.daysOverdue > 0).length,
    chaseToday: { customers: due.length, amount: sum(due, (c) => c.outstanding) },
    promisedThisWeek: { count: promised.length, amount: sum(promised, (r) => Number(r.promise.amount || 0)) },
    missedPromises: { count: missed.length, amount: sum(missed, (r) => Number(r.promise.amount || 0)) },
    neverChased: { count: never.length, amount: sum(never, (r) => r.outstanding) },
  };
}

/** Pure: every promise on the open invoices, soonest first — missed ones lead. */
export function promiseList(rows = [], today = dayNo(new Date())) {
  return rows.filter((r) => r.promise?.date).map((r) => ({
    invoice: { _id: r._id, number: r.number }, customer: r.customer, amount: r2(r.promise.amount), date: r.promise.date,
    outstanding: r.outstanding, broken: Boolean(r.promise.broken), daysToGo: dayNo(r.promise.date) - today, owner: r.owner || null,
  })).sort((a, b) => a.daysToGo - b.daysToGo);
}

/**
 * Pure: what one conversation says about each invoice it covered.
 *
 *   promised                every invoice chosen, in full
 *   part payment promised   the amount goes to the oldest-due invoices first: an invoice it covers
 *                           is promised in full, the one it runs out on is a part payment, and an
 *                           invoice it does not reach carries the note with nothing promised on it
 *   anything else           the same outcome on every invoice chosen
 *
 * invoices: the customer's open invoices [{ _id, number, outstanding, dueDate }]; picks: their ids.
 */
export function planConversation({ invoices = [], picks = [], outcome, promisedAmount }) {
  const want = [...new Set((picks || []).map(S))];
  if (!want.length) throw badRequest('Choose the invoice(s) the conversation was about.');
  const chosen = want.map((id) => invoices.find((i) => S(i._id) === id));
  if (chosen.some((i) => !i)) throw badRequest('One of the invoices chosen is not an open invoice of this customer.');
  chosen.sort((a, b) => new Date(a.dueDate || 0) - new Date(b.dueDate || 0) || String(a.number).localeCompare(String(b.number)));
  const kind = String(outcome || '').toUpperCase();
  if (kind === 'PROMISED') return chosen.map((i) => ({ invoice: i._id, number: i.number, outcome: 'PROMISED', promisedAmount: r2(i.outstanding), cover: 'FULL' }));
  if (kind !== 'PART_PAYMENT_PROMISED') return chosen.map((i) => ({ invoice: i._id, number: i.number, outcome: kind, promisedAmount: null, cover: null }));
  const amount = r2(promisedAmount);
  const total = r2(chosen.reduce((t, i) => t + Number(i.outstanding || 0), 0));
  if (!(amount > 0)) throw badRequest('Enter the amount promised.');
  if (amount >= total - 0.005) throw badRequest(`₹${amount.toLocaleString('en-IN')} is the whole ₹${total.toLocaleString('en-IN')} outstanding on the invoice(s) chosen — record it as "promised".`);
  let left = amount;
  return chosen.map((i) => {
    const owed = r2(i.outstanding);
    if (left >= owed - 0.005) { left = r2(left - owed); return { invoice: i._id, number: i.number, outcome: 'PROMISED', promisedAmount: owed, cover: 'FULL' }; }
    if (left > 0.005) { const part = left; left = 0; return { invoice: i._id, number: i.number, outcome: 'PART_PAYMENT_PROMISED', promisedAmount: part, cover: 'PART' }; }
    return { invoice: i._id, number: i.number, outcome: 'OTHER', promisedAmount: null, cover: 'NONE' };
  });
}

/* -------------------------------------------------------------------------- *
 * What this user may see
 * -------------------------------------------------------------------------- */

/**
 * The invoice rows this user may see, each with who owns it for Sales. An invoice follows its
 * sales order: the order is read through the record-visibility rule, so a salesperson limited to
 * their own (or their team's) orders gets only those invoices. An invoice with no sales order is
 * not owned data and is shown as the receivables desk shows it.
 */
async function visibleRows(rows, { actor, mine = false } = {}) {
  const soIds = [...new Set(rows.map((r) => S(r.salesOrder?._id)).filter(Boolean))];
  const custIds = [...new Set(rows.map((r) => S(r.customer)).filter(Boolean))];
  const [orders, custs] = await Promise.all([
    soIds.length ? M('SalesOrder').find({ _id: { $in: soIds } }).select('owner createdBy').populate('owner', 'name').populate('createdBy', 'name').lean() : [],
    custIds.length ? M('Customer').find({ _id: { $in: custIds } }).select('salesOwner paymentTermDays creditHold').populate('salesOwner', 'name').lean() : [],
  ]);
  const so = new Map(orders.map((o) => [S(o._id), o]));
  const cu = new Map(custs.map((c) => [S(c._id), c]));
  const me = S(actor?._id);
  const out = [];
  for (const r of rows) {
    const order = r.salesOrder?._id ? so.get(S(r.salesOrder._id)) : null;
    if (r.salesOrder?._id && !order) continue;
    const c = cu.get(S(r.customer));
    const who = order?.owner || c?.salesOwner || order?.createdBy || null;
    const owner = who ? { _id: who._id || who, name: who.name || null } : null;
    if (mine && S(owner?._id) !== me) continue;
    out.push({ ...r, owner, creditHold: Boolean(c?.creditHold) });
  }
  return out;
}

/* -------------------------------------------------------------------------- *
 * The desk
 * -------------------------------------------------------------------------- */

/**
 * On the invoice list, a row names its customer so the table can show it. The rollup above already
 * carries that customer in full, once, so the row needs no more than who it is.
 *
 * It matters because the invoices of a plant's few big customers run into the hundreds: repeating
 * the name, code, e-mail, contact and phone on every one of them was a fifth of this screen's
 * payload, saying the same three things over and over.
 */
const listRow = (r) => ({
  ...r,
  customer: r.customer ? { _id: r.customer._id || r.customer, name: r.customer.name || null } : null,
});

/**
 * The desk.
 *
 * The tiles, the customers to chase and the promises are worked out from EVERY open invoice the
 * person may see — that is what makes the figures the figures, and it has not changed. What has
 * changed is how many invoice rows travel with them: the invoice list is the only view that reads
 * them, it shows a page at a time, and a plant with five thousand open invoices was sending all of
 * them to draw the first fifty. `meta.rowCount` says how many there are in total.
 */
export async function salesCollections({ search, mine, actor, limit = 50, skip = 0 } = {}) {
  const q = await followUpQueue({ search, limit: 1000 });
  const rows = await visibleRows(q.rows, { actor, mine: mine === true || mine === 'true' });
  const today = dayNo(new Date());
  const customers = customerRollup(rows, today);
  const totals = Object.fromEntries(BUCKETS.map((b) => [b.key, { count: 0, outstanding: 0 }]));
  for (const r of rows) { totals[r.bucket].count += 1; totals[r.bucket].outstanding = r2(totals[r.bucket].outstanding + r.outstanding); }
  const take = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const from = Math.max(Number(skip) || 0, 0);
  return {
    summary: summarise(rows, customers, today),
    customers,
    rows: rows.slice(from, from + take).map(listRow),
    rowCount: rows.length,
    page: { limit: take, skip: from },
    promises: promiseList(rows, today),
    buckets: BUCKETS,
    totals,
  };
}

async function loadCustomer(id) {
  if (!isId(id)) throw notFound('Customer not found.');
  const c = await M('Customer').findById(id).select('name code contactPerson phone email city state gstin paymentTermDays creditLimit creditHold outstanding salesOwner').populate('salesOwner', 'name').lean();
  if (!c) throw notFound('Customer not found.');
  return c;
}

/** One customer: what they owe, every open invoice, what was said, and money not yet applied. */
export async function customerCollections({ customerId, actor }) {
  const customer = await loadCustomer(customerId);
  const rows = await visibleRows((await followUpQueue({ customer: customer._id, limit: 500 })).rows, { actor });
  const today = dayNo(new Date());
  /* The log follows the same rule as the invoices: an order this user cannot see keeps its history to itself. */
  const orderIds = (await M('SalesOrder').find({ customer: customer._id }).select('_id').lean()).map((o) => o._id);
  const [history, receipts] = await Promise.all([
    PaymentFollowUp.find({ customer: customer._id, $or: [{ salesOrder: { $in: orderIds } }, { salesOrder: null }, { salesOrder: { $exists: false } }] })
      .sort({ at: -1 }).limit(150).select('-letter').lean(),
    M('CustomerReceipt').find({ customer: customer._id, status: 'POSTED' }).sort({ date: -1 }).limit(200).select('number date amount mode referenceNo allocations purpose').lean(),
  ]);
  const unapplied = receipts.map((r) => ({ _id: r._id, number: r.number, date: r.date, amount: r2(r.amount), unapplied: unappliedOf(r), mode: r.mode, referenceNo: r.referenceNo })).filter((r) => r.unapplied > 0.005);
  const [rollup] = customerRollup(rows, today);
  return {
    customer: { ...customer, salesOwner: customer.salesOwner ? { _id: customer.salesOwner._id, name: customer.salesOwner.name } : null },
    position: rollup || { invoices: 0, outstanding: 0, overdue: 0, overdueInvoices: 0, oldestDays: 0, bucket: 'NOT_DUE', due: false },
    invoices: rows,
    history,
    unapplied, unappliedTotal: r2(unapplied.reduce((t, r) => t + r.unapplied, 0)),
    lastReceipts: receipts.slice(0, 5).map((r) => ({ _id: r._id, number: r.number, date: r.date, amount: r2(r.amount), mode: r.mode })),
    kinds: FOLLOW_UP_KINDS.filter((k) => k !== 'REMINDER'), outcomes: FOLLOW_UP_OUTCOMES.filter((o) => o !== 'REMINDER_SENT'),
  };
}

/**
 * One conversation with a customer, recorded against every invoice it covered.
 * body: { invoices: [ids] | 'ALL', kind, outcome, remarks, contactPerson, promisedDate,
 *         promisedAmount, nextFollowUpOn }
 *
 * Each invoice gets its own row in the follow-up log — the log is per invoice, and stays so — and
 * the rows share a conversation key. Every row is checked with the receivables desk's own rules
 * before the first one is saved, so a conversation is recorded whole or not at all.
 */
export async function recordConversation({ customerId, body = {}, actor }) {
  const customer = await loadCustomer(customerId);
  const open = await visibleRows((await followUpQueue({ customer: customer._id, limit: 500 })).rows, { actor });
  if (!open.length) throw conflict(`${customer.name} has nothing outstanding — there is nothing to follow up.`);
  const picks = body.invoices === 'ALL' || body.invoices == null ? open.map((r) => r._id) : [].concat(body.invoices);
  const outcome = String(body.outcome || '').toUpperCase();
  const plan = planConversation({ invoices: open, picks, outcome, promisedAmount: body.promisedAmount });
  const promiseDay = body.promisedDate ? new Date(body.promisedDate) : null;
  const dayAfter = promiseDay && !Number.isNaN(promiseDay.getTime()) ? istDate(dayNo(promiseDay) + 1) : null;
  const left = plan.filter((p) => p.cover === 'NONE');
  const bodies = plan.map((p) => {
    const promise = ['PROMISED', 'PART_PAYMENT_PROMISED'].includes(p.outcome);
    return {
      invoiceId: p.invoice,
      body: {
        kind: body.kind, outcome: p.outcome, contactPerson: body.contactPerson,
        remarks: p.cover === 'NONE' ? `${String(body.remarks || '').trim()} — a part payment was promised on older invoices; nothing was promised on this one.` : body.remarks,
        /* A promise carries its date and its share of the amount. Any other outcome is passed what was
           sent, so the desk's own rule refuses a date or an amount that has no promise to go with —
           except the invoice a part payment did not reach, which by construction has neither. */
        promisedDate: promise ? body.promisedDate : p.cover === 'NONE' ? undefined : body.promisedDate,
        promisedAmount: promise ? p.promisedAmount : p.cover === 'NONE' ? undefined : body.promisedAmount,
        /* An invoice the part payment did not reach comes back with the rest, the day after the promise. */
        nextFollowUpOn: body.nextFollowUpOn || (p.cover === 'NONE' && dayAfter ? dayAfter : undefined),
      },
    };
  });
  /* Whole or not at all: every row passes the desk's checks before the first is written. */
  if (left.length && String(body.remarks || '').trim().length < 5) throw badRequest('Note what was said (at least 5 characters) — the next person to chase reads it.');
  for (const b of bodies) await checkFollowUp(b);
  const conversation = plan.length > 1 ? crypto.randomUUID() : null;
  const saved = [];
  for (const b of bodies) saved.push(await recordFollowUp({ ...b, actor, conversation }));
  return {
    conversation, customer: { _id: customer._id, name: customer.name },
    recorded: saved.map((row, i) => ({ _id: row._id, invoice: row.invoice, invoiceNumber: row.invoiceNumber, outcome: row.outcome, promisedAmount: row.promisedAmount ?? null, promisedDate: row.promisedDate ?? null, nextFollowUpOn: row.nextFollowUpOn ?? null, cover: plan[i].cover })),
  };
}

export default { customerRollup, summarise, promiseList, planConversation, salesCollections, customerCollections, recordConversation };
