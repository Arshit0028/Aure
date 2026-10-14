import mongoose from 'mongoose';
import { postJournal } from './ledgerService.js';
import { nextNumber } from './numberSeries.js';
import { recordAudit } from './audit.js';
import { withTransaction } from '../config/db.js';
import { moneyAccounts as listMoneyAccounts, resolveMoneyAccount } from './moneyAccounts.js';

/**
 * Customer receipts — money received against invoices.
 *
 * The CustomerReceipt model existed, but when sales moved to the new router
 * (/api/sales/*) nothing served /api/sales/receipts any more, so Finance ›
 * Receipts showed "No route". This is the full set:
 *
 *   draft     customer, date, mode, reference (required except cash), amount,
 *             bank / cash account, and how it settles posted invoices of that
 *             customer (oldest first by default); the unallocated rest is an
 *             advance on account
 *   post      Dr bank / cash · Cr accounts receivable (with the customer as party),
 *             invoices' paid / outstanding and the customer's outstanding move
 *             by exactly the amounts — each step idempotent, so a failed post
 *             retried never pays an invoice twice
 *   advance   Sales records money received against a sales order before it is
 *             invoiced (salesOrder set, purpose ADVANCE). Finance posts it like
 *             any receipt (Cr receivable with the customer as party), and the
 *             unallocated part is applied to that order's invoices as each one
 *             posts (applyAdvances) — no second journal, the money is already
 *             on the customer's account; only the link to the invoice is made.
 *   cancel    a draft is simply cancelled; a posted receipt is reversed by an
 *             equal and opposite journal and every invoice / customer movement
 *             is undone — nothing is deleted
 *
 * Money is never counted twice:
 *   - posting runs in one transaction (journal, invoices, customer, status):
 *     it lands completely or not at all;
 *   - "Save and post" creates and posts in that same transaction — if posting
 *     is refused (no bank account, an invoice already settled, …) nothing is
 *     saved, so there is no stray draft to post a second time;
 *   - a customer's UTR / cheque reference can be on one live receipt only —
 *     a second one is refused, not merely warned about;
 *   - the bank / cash account is named on every posting (moneyAccounts.js).
 */
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id || v || '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const E = (status, message, code, details) => Object.assign(new Error(message), { status, statusCode: status, expose: true, code, details });
const MODES = ['CASH', 'BANK', 'UPI', 'CHEQUE', 'NEFT', 'RTGS'];
const OPEN_INVOICE = ['POSTED', 'PARTIAL', 'APPROVED', 'COMPLETED'];
const audit = (actor, receipt, message, action = 'UPDATE') => recordAudit({ action, module: 'accounts', entityType: 'CustomerReceipt', entityId: receipt._id, entityNumber: receipt.number, actor, message }).catch(() => {});

/** Bank and cash accounts a receipt can go into (ticked "Cash or bank account" in the chart). */
export async function moneyAccounts() {
  return listMoneyAccounts();
}
async function receivableAccount(session = null) {
  const all = await M('Account').find({ isActive: { $ne: false } }).select('code name type').session(session).lean();
  const a = all.find((x) => String(x.code) === '1200') || all.find((x) => x.type === 'ASSET' && /receivable|debtor/i.test(x.name || ''));
  if (!a) throw E(400, 'The chart of accounts has no Trade receivables (1200). Add it with Finance › Chart of accounts › Standard accounts.', 'NO_RECEIVABLE');
  return a;
}

export async function openInvoices(customerId, session = null) {
  if (!mongoose.isValidObjectId(String(customerId || ''))) return [];
  return M('SalesInvoice').find({ customer: customerId, status: { $in: OPEN_INVOICE }, outstanding: { $gt: 0.004 } })
    .select('number date grandTotal amountPaid outstanding status salesOrder').sort({ date: 1, number: 1 }).session(session).lean();
}

/** One live receipt per customer reference: a UTR or cheque is money received once. */
async function assertNewReference({ customer, referenceNo, exceptId }) {
  const ref = String(referenceNo || '').trim();
  if (!ref) return;
  const rx = new RegExp(`^\\s*${ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i');
  const dup = await M('CustomerReceipt').findOne({ customer: customer._id || customer, referenceNo: rx, status: { $ne: 'CANCELLED' }, ...(exceptId ? { _id: { $ne: exceptId } } : {}) })
    .select('number status amount').lean();
  if (!dup) return;
  const how = dup.status === 'DRAFT'
    ? `Open ${dup.number} and post it — a second receipt would count the same money twice.`
    : 'The same payment cannot be received twice. Cancel the old receipt first if it was wrong.';
  throw E(409, `${dup.number} (${String(dup.status).toLowerCase()}, ₹${r2(dup.amount).toLocaleString('en-IN')}) already records reference ${ref}${customer.name ? ` from ${customer.name}` : ''}. ${how}`, 'DUPLICATE_RECEIPT', { receipt: dup.number, status: dup.status });
}

/** Pure: checks and settles a receipt against invoices. Tested. */
export function settle({ amount, allocations = [], invoices, autoAllocate = false }) {
  const amt = r2(amount);
  if (!(amt > 0)) throw E(400, 'The amount must be more than zero.', 'AMOUNT');
  const byId = new Map(invoices.map((i) => [S(i._id), i]));
  let list = (allocations || []).filter((a) => Number(a.amount) > 0).map((a) => ({ invoice: S(a.invoice), amount: r2(a.amount) }));
  if (autoAllocate && !list.length) {
    let left = amt;
    list = [];
    for (const inv of invoices) {
      if (left <= 0) break;
      const take = r2(Math.min(left, inv.outstanding));
      if (take > 0) { list.push({ invoice: S(inv._id), amount: take }); left = r2(left - take); }
    }
  }
  const seen = new Set();
  for (const a of list) {
    const inv = byId.get(a.invoice);
    if (!inv) throw E(400, 'An allocation names an invoice that is not an open, posted invoice of this customer.', 'BAD_INVOICE');
    if (seen.has(a.invoice)) throw E(400, `${inv.number} is allocated twice.`, 'DUP_INVOICE');
    seen.add(a.invoice);
    if (a.amount > r2(inv.outstanding) + 0.004) throw E(400, `${inv.number} has only ₹${r2(inv.outstanding).toLocaleString('en-IN')} outstanding; ₹${a.amount.toLocaleString('en-IN')} was allocated.`, 'OVER_ALLOCATED');
  }
  const allocated = r2(list.reduce((s, a) => s + a.amount, 0));
  if (allocated > amt + 0.004) throw E(400, `Allocations (₹${allocated.toLocaleString('en-IN')}) are more than the amount received (₹${amt.toLocaleString('en-IN')}).`, 'OVER_RECEIPT');
  return { amount: amt, allocations: list, allocated, onAccount: r2(amt - allocated) };
}

function cleanHeader(body) {
  const mode = MODES.includes(body.mode) ? body.mode : 'BANK';
  const referenceNo = String(body.referenceNo || '').trim().slice(0, 60);
  if (mode !== 'CASH' && !referenceNo) throw E(400, `A ${mode} receipt needs its reference (UTR / cheque / transaction number).`, 'REFERENCE');
  const date = body.date ? new Date(body.date) : new Date();
  if (Number.isNaN(date.getTime())) throw E(400, 'The date is not a date.', 'DATE');
  if (date > new Date(Date.now() + 864e5)) throw E(400, 'A receipt cannot be dated in the future.', 'DATE');
  return { mode, referenceNo, date, remarks: String(body.remarks || '').trim().slice(0, 500) };
}

/** The sales order an advance is against: must be this customer's, and live. */
async function orderFor(soId, customerId) {
  if (!soId) return null;
  if (!mongoose.isValidObjectId(String(soId))) throw E(400, 'That sales order is not valid.', 'ORDER');
  const so = await M('SalesOrder').findById(soId).select('number customer status grandTotal').lean();
  if (!so) throw E(404, 'Sales order not found.', 'ORDER');
  if (customerId && S(so.customer) !== S(customerId)) throw E(400, `${so.number} belongs to a different customer.`, 'ORDER');
  if (['CANCELLED', 'REJECTED'].includes(so.status)) throw E(409, `${so.number} is ${String(so.status).toLowerCase()} — no advance can be taken against it.`, 'ORDER');
  return so;
}

export async function createReceipt({ body = {}, actor, post = false }) {
  let so = null;
  if (body.salesOrder && !body.customer) {
    so = await orderFor(body.salesOrder);
    body = { ...body, customer: so.customer };
  }
  if (!mongoose.isValidObjectId(String(body.customer || ''))) throw E(400, 'Choose the customer.', 'CUSTOMER');
  const customer = await M('Customer').findById(body.customer).select('name').lean();
  if (!customer) throw E(404, 'Customer not found.', 'CUSTOMER');
  so = so || await orderFor(body.salesOrder, customer._id);
  const head = cleanHeader(body);
  /* Everything that would stop the posting is checked before anything is written. */
  const bankAccount = body.bankAccount || post ? await resolveMoneyAccount(body.bankAccount, { purpose: 'the money came into' }) : null;
  if (post) await receivableAccount();
  /* Against an order: settle only that order's open invoices; the rest waits as its advance. */
  const open = await openInvoices(customer._id);
  const candidates = so ? open.filter((i) => S(i.salesOrder) === S(so._id)) : open;
  const s = settle({ amount: body.amount, allocations: body.allocations, invoices: candidates, autoAllocate: body.autoAllocate !== false });
  await assertNewReference({ customer, referenceNo: head.referenceNo });
  const data = {
    number: await nextNumber('CustomerReceipt', { date: head.date }), customer: customer._id, ...head,
    amount: s.amount, allocations: s.allocations, bankAccount: bankAccount?._id, status: 'DRAFT', createdBy: actor?._id,
    ...(so ? { salesOrder: so._id, salesOrderNumber: so.number } : {}),
    purpose: so ? (s.onAccount > 0 ? 'ADVANCE' : 'AGAINST_INVOICE') : (s.allocated > 0 ? 'AGAINST_INVOICE' : 'ON_ACCOUNT'),
  };
  const what = `₹${s.amount} from ${customer.name}${so ? ` against ${so.number}` : ''} (${head.mode}${head.referenceNo ? ` ${head.referenceNo}` : ''}) · allocated ₹${s.allocated}, ${so ? 'advance' : 'on account'} ₹${s.onAccount}`;
  if (!post) {
    const doc = await M('CustomerReceipt').create(data);
    await audit(actor, doc, `Draft ${what}`, 'CREATE');
    return getReceipt(doc._id);
  }
  /* Save and post: one transaction. If the posting is refused, the receipt is not saved either. */
  let created = null;
  let posted;
  try {
    posted = await withTransaction(async (session) => {
      const [doc] = await M('CustomerReceipt').create([data], { session });
      created = doc._id;
      return postCore(doc.toObject(), actor, session);
    });
  } catch (e) {
    /* Without transaction support the draft was written on its own: take it back if nothing posted. */
    if (created) await M('CustomerReceipt').collection.deleteOne({ _id: created, status: 'DRAFT', journalEntry: { $exists: false } }).catch(() => {});
    throw e;
  }
  await audit(actor, { _id: created, number: data.number }, `Received and posted ${what}`, 'CREATE');
  await afterPost(posted, actor);
  return getReceipt(created);
}

export async function updateReceipt({ id, body = {}, actor }) {
  const r = await M('CustomerReceipt').findById(id);
  if (!r) throw E(404, 'Receipt not found.', 'NOT_FOUND');
  if (r.status !== 'DRAFT') throw E(409, `${r.number} is ${String(r.status).toLowerCase()} — only a draft can be changed. Cancel it to reverse it.`, 'NOT_DRAFT');
  const head = cleanHeader({ ...r.toObject(), ...body });
  const openNow = await openInvoices(r.customer);
  const s = settle({ amount: body.amount ?? r.amount, allocations: body.allocations ?? r.allocations, invoices: r.salesOrder ? openNow.filter((i) => S(i.salesOrder) === S(r.salesOrder)) : openNow, autoAllocate: false });
  if (head.referenceNo !== r.referenceNo) await assertNewReference({ customer: r.customer, referenceNo: head.referenceNo, exceptId: r._id });
  Object.assign(r, head, { amount: s.amount, allocations: s.allocations, updatedBy: actor?._id });
  if (body.bankAccount !== undefined) {
    r.bankAccount = body.bankAccount ? (await resolveMoneyAccount(body.bankAccount))._id : undefined;
  }
  await r.save();
  await audit(actor, r, `Draft changed: ₹${s.amount}, allocated ₹${s.allocated}`);
  return getReceipt(r._id);
}

export async function getReceipt(id) {
  if (!mongoose.isValidObjectId(String(id || ''))) throw E(404, 'Receipt not found.', 'NOT_FOUND');
  const r = await M('CustomerReceipt').findById(id).populate('customer', 'name code gstin').populate('salesOrder', 'number grandTotal').populate('bankAccount', 'code name').populate('allocations.invoice', 'number date grandTotal outstanding')
    .populate('journalEntry', 'number date').lean();
  if (!r) throw E(404, 'Receipt not found.', 'NOT_FOUND');
  return { ...r, allocated: r2((r.allocations || []).reduce((s, a) => s + Number(a.amount || 0), 0)), onAccount: r2(Number(r.amount || 0) - (r.allocations || []).reduce((s, a) => s + Number(a.amount || 0), 0)) };
}

export async function postReceipt({ id, actor }) {
  const r = await M('CustomerReceipt').findById(id).lean();
  if (!r) throw E(404, 'Receipt not found.', 'NOT_FOUND');
  if (r.status === 'POSTED') return getReceipt(r._id);
  if (r.status !== 'DRAFT') throw E(409, `${r.number} is ${String(r.status).toLowerCase()}.`, 'NOT_DRAFT');
  let posted;
  try {
    posted = await withTransaction((session) => postCore(r, actor, session));
  } catch (e) {
    await M('CustomerReceipt').collection.updateOne({ _id: r._id }, { $set: { postingError: e.message } }).catch(() => {});
    e.message = `${r.number} was not posted: ${e.message} Nothing was counted — post it again once fixed.`;
    throw e;
  }
  await afterPost(posted, actor);
  return getReceipt(r._id);
}

/**
 * The posting itself, inside the caller's transaction: Dr bank / cash · Cr
 * receivable, the invoices settled, the customer's balance, the status. The
 * per-step markers (appliedAt, customerApplied) stay, so a run without
 * transaction support is still safe to repeat.
 */
async function postCore(r, actor, session) {
  const opt = session ? { session } : {};
  const pending = (r.allocations || []).filter((a) => !a.appliedAt);
  /* Re-check against the invoices as they stand now (another receipt may have settled them). */
  settle({ amount: r.amount, allocations: pending, invoices: await openInvoices(r.customer, session) });
  const bank = await resolveMoneyAccount(r.bankAccount, { session, purpose: 'the money came into' });
  const receivable = await receivableAccount(session);
  const customer = await M('Customer').findById(r.customer).select('name').session(session).lean();
  const je = await postJournal({
    date: new Date(r.date), type: 'RECEIPT',
    lines: [
      { account: bank._id, debit: r2(r.amount), credit: 0, narration: `Receipt ${r.number} — ${customer?.name || ''} ${r.mode}${r.referenceNo ? ` ${r.referenceNo}` : ''}` },
      { account: receivable._id, debit: 0, credit: r2(r.amount), party: r.customer, partyType: 'Customer', narration: `Receipt ${r.number}` },
    ],
    narration: `Customer receipt ${r.number} — ${customer?.name || ''}`, referenceType: 'CustomerReceipt', referenceId: r._id, referenceNumber: r.number,
    user: actor, idempotencyKey: `receipt:${r._id}`,
  }, session);
  await M('CustomerReceipt').collection.updateOne({ _id: r._id }, { $set: { journalEntry: je._id, bankAccount: bank._id } }, opt);
  /* Each invoice once: the allocation is marked applied as it lands, so a retry skips it. */
  for (const a of pending) {
    const res = await M('SalesInvoice').collection.updateOne({ _id: new mongoose.Types.ObjectId(S(a.invoice)), outstanding: { $gte: r2(a.amount) - 0.004 } }, { $inc: { amountPaid: r2(a.amount), outstanding: -r2(a.amount) } }, opt);
    if (!res.modifiedCount) throw E(409, 'An invoice no longer has that much outstanding.', 'OUTSTANDING_CHANGED');
    await M('CustomerReceipt').collection.updateOne({ _id: r._id, 'allocations.invoice': new mongoose.Types.ObjectId(S(a.invoice)) }, { $set: { 'allocations.$.appliedAt': new Date() } }, opt);
  }
  if (!r.customerApplied) {
    await M('Customer').collection.updateOne({ _id: r.customer }, { $inc: { outstanding: -r2(r.amount) } }, opt);
    await M('CustomerReceipt').collection.updateOne({ _id: r._id }, { $set: { customerApplied: true } }, opt);
  }
  const done = await M('CustomerReceipt').collection.updateOne({ _id: r._id, status: 'DRAFT' }, { $set: { status: 'POSTED', postedAt: new Date(), postedBy: actor?._id || null }, $unset: { postingError: '' } }, opt);
  if (!done.modifiedCount) throw E(409, `${r.number} was posted or cancelled by someone else a moment ago.`, 'NOT_DRAFT');
  return { receipt: r, bank, receivable, settled: r2(pending.reduce((t, a) => t + Number(a.amount), 0)) };
}

/** After the transaction: audit, and an advance posted after the order's invoices exist settles them now. */
async function afterPost({ receipt: r, bank, receivable, settled }, actor) {
  await audit(actor, r, `Posted: Dr ${bank.code} ${bank.name} · Cr ${receivable.code} receivable ₹${r2(r.amount)}; invoices settled ₹${settled}`, 'POST');
  if (r.salesOrder) {
    const invs = await M('SalesInvoice').find({ salesOrder: r.salesOrder, status: { $in: OPEN_INVOICE }, outstanding: { $gt: 0.004 } }).select('_id').sort({ date: 1 }).lean();
    for (const inv of invs) await applyAdvances({ invoiceId: inv._id, actor });
  }
}

export async function cancelReceipt({ id, reason, actor }) {
  const why = String(reason || '').trim();
  if (why.length < 5) throw E(400, 'Give the reason for cancelling (at least 5 characters).', 'REASON');
  const r = await M('CustomerReceipt').findById(id).lean();
  if (!r) throw E(404, 'Receipt not found.', 'NOT_FOUND');
  if (r.status === 'CANCELLED') throw E(409, `${r.number} is already cancelled.`, 'CANCELLED');
  if (r.status === 'POSTED') {
    const je = r.journalEntry ? await M('JournalEntry').findById(r.journalEntry).lean() : null;
    if (je) {
      await postJournal({
        date: new Date(), type: 'RECEIPT', narration: `Reversal of receipt ${r.number} — ${why}`, referenceType: 'CustomerReceipt', referenceId: r._id, referenceNumber: `${r.number}-REV`,
        lines: je.lines.map((l) => ({ account: l.account, debit: l.credit || 0, credit: l.debit || 0, party: l.party, partyType: l.partyType, narration: `Reversal — ${l.narration || ''}` })),
        user: actor, idempotencyKey: `receipt-reversal:${r._id}`,
      });
    }
    for (const a of (r.allocations || []).filter((x) => x.appliedAt && !x.reversedAt)) {
      await M('SalesInvoice').collection.updateOne({ _id: new mongoose.Types.ObjectId(S(a.invoice)) }, { $inc: { amountPaid: -r2(a.amount), outstanding: r2(a.amount) } });
      await M('CustomerReceipt').collection.updateOne({ _id: r._id, 'allocations.invoice': new mongoose.Types.ObjectId(S(a.invoice)) }, { $set: { 'allocations.$.reversedAt': new Date() } });
    }
    if (r.customerApplied && !r.customerReversed) {
      await M('Customer').collection.updateOne({ _id: r.customer }, { $inc: { outstanding: r2(r.amount) } });
      await M('CustomerReceipt').collection.updateOne({ _id: r._id }, { $set: { customerReversed: true } });
    }
  }
  await M('CustomerReceipt').collection.updateOne({ _id: r._id }, { $set: { status: 'CANCELLED', cancelReason: why, cancelledAt: new Date(), cancelledBy: actor?._id || null } });
  await audit(actor, r, `${r.status === 'POSTED' ? 'Reversed and cancelled' : 'Cancelled draft'} — ${why}`);
  return getReceipt(r._id);
}

/**
 * Applies posted advances of the invoice's sales order to the invoice, oldest
 * first, up to what the invoice still owes. Each step is conditional (the
 * invoice must still owe the amount; the receipt must still have it free), so
 * running it twice — or two at once — never pays anything twice.
 */
export async function applyAdvances({ invoiceId, actor }) {
  const inv = await M('SalesInvoice').findById(invoiceId).select('number customer salesOrder outstanding status').lean();
  if (!inv?.salesOrder || !OPEN_INVOICE.includes(inv.status) || !(inv.outstanding > 0.004)) return { applied: 0 };
  const receipts = await M('CustomerReceipt').find({ salesOrder: inv.salesOrder, customer: inv.customer, status: 'POSTED' }).sort({ date: 1, number: 1 }).lean();
  let applied = 0;
  let owed = r2(inv.outstanding);
  for (const rc of receipts) {
    if (!(owed > 0.004)) break;
    const used = r2((rc.allocations || []).filter((a) => !a.reversedAt).reduce((t, a) => t + Number(a.amount || 0), 0));
    const free = r2(Number(rc.amount || 0) - used);
    const take = r2(Math.min(free, owed));
    if (!(take > 0.004)) continue;
    if ((rc.allocations || []).some((a) => S(a.invoice) === S(inv._id) && !a.reversedAt)) continue;
    /* Claim on the receipt first (only if its allocations are unchanged), then the invoice. */
    const claim = await M('CustomerReceipt').collection.updateOne(
      { _id: rc._id, status: 'POSTED', allocations: { $size: (rc.allocations || []).length } },
      { $push: { allocations: { _id: new mongoose.Types.ObjectId(), invoice: inv._id, amount: take, auto: true } } },
    );
    if (!claim.modifiedCount) continue;
    const pay = await M('SalesInvoice').collection.updateOne({ _id: inv._id, outstanding: { $gte: take - 0.004 } }, { $inc: { amountPaid: take, outstanding: -take } });
    if (!pay.modifiedCount) {
      await M('CustomerReceipt').collection.updateOne({ _id: rc._id }, { $pull: { allocations: { invoice: inv._id, appliedAt: { $exists: false } } } });
      break;
    }
    await M('CustomerReceipt').collection.updateOne({ _id: rc._id, 'allocations.invoice': inv._id }, { $set: { 'allocations.$.appliedAt': new Date() } });
    applied = r2(applied + take);
    owed = r2(owed - take);
    await audit(actor, rc, `Advance ₹${take} applied to invoice ${inv.number}`);
  }
  return { applied };
}

/** Money on one sales order: value, invoiced, received, advances not yet applied, and what is left to collect. */
export async function orderPayments(soId) {
  if (!mongoose.isValidObjectId(String(soId || ''))) throw E(404, 'Sales order not found.', 'NOT_FOUND');
  const so = await M('SalesOrder').findById(soId).select('number customer grandTotal status').populate('customer', 'name gstin').lean();
  if (!so) throw E(404, 'Sales order not found.', 'NOT_FOUND');
  const invoices = await M('SalesInvoice').find({ salesOrder: so._id, status: { $nin: ['CANCELLED', 'VOID'] } })
    .select('number date dueDate status grandTotal amountPaid outstanding soBilling.shipmentNumber').sort({ date: 1 }).lean();
  const receipts = await M('CustomerReceipt').find({ $or: [{ salesOrder: so._id }, { 'allocations.invoice': { $in: invoices.map((i) => i._id) } }], status: { $ne: 'CANCELLED' } })
    .select('number date mode referenceNo amount status salesOrder allocations purpose').sort({ date: 1 }).lean();
  const invIds = new Set(invoices.map((i) => S(i._id)));
  const rows = receipts.map((rc) => {
    const live = (rc.allocations || []).filter((a) => !a.reversedAt);
    const toThisOrder = r2(live.filter((a) => invIds.has(S(a.invoice))).reduce((t, a) => t + Number(a.amount || 0), 0));
    const unapplied = S(rc.salesOrder) === S(so._id) ? r2(Number(rc.amount || 0) - live.reduce((t, a) => t + Number(a.amount || 0), 0)) : 0;
    return { _id: rc._id, number: rc.number, date: rc.date, mode: rc.mode, referenceNo: rc.referenceNo, status: rc.status, amount: r2(rc.amount), advance: S(rc.salesOrder) === S(so._id), toThisOrder, unapplied };
  });
  const posted = rows.filter((x) => x.status === 'POSTED');
  const invoiced = r2(invoices.reduce((t, i) => t + Number(i.grandTotal || 0), 0));
  const receivedOnInvoices = r2(invoices.reduce((t, i) => t + Number(i.amountPaid || 0), 0));
  const advanceUnapplied = r2(posted.reduce((t, x) => t + x.unapplied, 0));
  const orderValue = r2(so.grandTotal || 0);
  return {
    salesOrder: { _id: so._id, number: so.number, customer: so.customer, status: so.status },
    orderValue, invoiced, receivedOnInvoices, advanceUnapplied,
    received: r2(receivedOnInvoices + advanceUnapplied),
    invoiceBalance: r2(invoices.reduce((t, i) => t + Number(i.outstanding || 0), 0)),
    toCollectOnOrder: r2(Math.max(0, orderValue - receivedOnInvoices - advanceUnapplied)),
    awaitingFinance: r2(rows.filter((x) => x.status === 'DRAFT').reduce((t, x) => t + x.amount, 0)),
    invoices: invoices.map((i) => ({ _id: i._id, number: i.number, date: i.date, dueDate: i.dueDate, total: r2(i.grandTotal), received: r2(i.amountPaid || 0), balance: r2(i.outstanding ?? i.grandTotal), shipmentNumber: i.soBilling?.shipmentNumber || null })),
    receipts: rows,
  };
}

/** Confirmed orders of a customer (or all), for the advance picker. */
export async function ordersForReceipt({ customer, q } = {}) {
  const filter = { status: { $nin: ['CANCELLED', 'REJECTED', 'DRAFT'] } };
  if (customer && mongoose.isValidObjectId(String(customer))) filter.customer = customer;
  if (q) filter.number = new RegExp(String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  return M('SalesOrder').find(filter).select('number customer grandTotal status date').populate('customer', 'name').sort({ createdAt: -1 }).limit(50).lean();
}

export default { applyAdvances, orderPayments, ordersForReceipt, moneyAccounts, openInvoices, settle, createReceipt, updateReceipt, getReceipt, postReceipt, cancelReceipt };
