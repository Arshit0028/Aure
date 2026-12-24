import { customerFilter, adjustCustomerBalance } from './customerPlant.js';
import mongoose from 'mongoose';
import { postJournal } from './ledgerService.js';
import { nextNumber } from './numberSeries.js';
import { recordAudit } from './audit.js';
import { withTransaction } from '../config/db.js';
import { moneyAccounts as listMoneyAccounts, resolveMoneyAccount } from './moneyAccounts.js';
import { timeline } from './leadTimeline.js';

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
 * Quotation first (the way money is recorded now):
 *   record    Finance records what the customer paid against the lead's ACCEPTED
 *             quotation — several partial receipts are fine. Whatever revision is
 *             opened, the receipt goes against the chain's accepted revision, and
 *             never for more than is left to receive on it (the order's value once
 *             an order exists, else the quotation's).
 *   post      Dr bank / cash · Cr 2600 Advances from customers for the part not set
 *             against an invoice (a liability until the goods are invoiced) ·
 *             Cr 1200 receivable for any part that settles an invoice already posted.
 *   order     punching the order from the quotation stamps the order on every
 *             receipt of the quotation (linkQuotationReceipts); a receipt recorded
 *             after that is stamped at once. Cancelling the order un-stamps them,
 *             so the next order punched from the quotation inherits them.
 *   invoice   when the order's invoice posts, the advance is set against it:
 *             Dr 2600 · Cr 1200 (party: the customer), once per receipt and
 *             invoice — the invoice shows the advance adjusted and the net payable.
 *   trail     every receipt keeps its quotation, lead and order; each step is
 *             audited and written to the lead's timeline.
 * A sales order punched from a quotation takes its receipts through that quotation:
 * a receipt "against the order" is recorded against its quotation instead.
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

/** 2600 Advances from customers: where money received against a quotation waits for its invoice. */
async function customerAdvanceAccount(session = null) {
  const all = await M('Account').find({ isActive: { $ne: false } }).select('code name type').session(session).lean();
  const a = all.find((x) => String(x.code) === '2600') || all.find((x) => x.type === 'LIABILITY' && /advance/i.test(x.name || '') && /customer/i.test(x.name || ''));
  if (!a) throw E(400, 'The chart of accounts has no Advances from customers (2600). Add it with Finance › Chart of accounts › Standard accounts, then post again.', 'NO_ADVANCE_ACCOUNT');
  return a;
}

const liveAllocated = (rc) => r2((rc.allocations || []).filter((a) => !a.reversedAt).reduce((t, a) => t + Number(a.amount || 0), 0));

/**
 * Pure: the journal of a receipt. Tested.
 * With an advance account (a quotation receipt): the part settling posted invoices
 * credits the receivable, the rest credits Advances from customers. Without one
 * (older receipts): everything credits the receivable, as before.
 */
export function receiptJournalLines({ number, amount, settledNow = 0, customer, customerName = '', mode, referenceNo, bank, receivable, advance }) {
  const amt = r2(amount);
  const settled = r2(settledNow);
  const held = r2(amt - settled);
  const lines = [{ account: bank, debit: amt, credit: 0, narration: `Receipt ${number} — ${customerName} ${mode}${referenceNo ? ` ${referenceNo}` : ''}` }];
  if (advance && held > 0.004) {
    if (settled > 0.004) lines.push({ account: receivable, debit: 0, credit: settled, party: customer, partyType: 'Customer', narration: `Receipt ${number} — against invoices` });
    lines.push({ account: advance, debit: 0, credit: held, party: customer, partyType: 'Customer', narration: `Receipt ${number} — advance` });
  } else {
    lines.push({ account: receivable, debit: 0, credit: amt, party: customer, partyType: 'Customer', narration: `Receipt ${number}` });
  }
  return lines;
}

/**
 * Pure: money on an accepted quotation (or its order). Tested.
 * The value to receive is the order's once an order exists (it may have been amended),
 * else the quotation's. Drafts count against what may still be recorded, not as received.
 */
export function quotationMoney({ quotationValue, orderValue = null, receipts = [], invoices = [] }) {
  const contractValue = r2(orderValue ?? quotationValue);
  const live = receipts.filter((x) => x.status !== 'CANCELLED');
  const posted = live.filter((x) => x.status === 'POSTED');
  const received = r2(posted.reduce((t, x) => t + Number(x.amount || 0), 0));
  const awaitingFinance = r2(live.filter((x) => x.status === 'DRAFT').reduce((t, x) => t + Number(x.amount || 0), 0));
  const adjusted = r2(posted.reduce((t, x) => t + liveAllocated(x), 0));
  return {
    quotationValue: r2(quotationValue),
    orderValue: orderValue == null ? null : r2(orderValue),
    contractValue,
    received,
    awaitingFinance,
    adjusted,
    advanceHeld: r2(received - adjusted),
    invoiced: r2(invoices.reduce((t, i) => t + Number(i.grandTotal || 0), 0)),
    invoiceBalance: r2(invoices.reduce((t, i) => t + Number(i.outstanding ?? i.grandTotal ?? 0), 0)),
    balanceReceivable: r2(Math.max(0, contractValue - received)),
    recordable: r2(Math.max(0, contractValue - received - awaitingFinance)),
    paymentStatus: received <= 0.004 ? 'NOT_RECEIVED' : received >= contractValue - 0.5 ? 'FULLY_RECEIVED' : 'PARTLY_RECEIVED',
  };
}

const QUOTE_FIELDS = 'number revisionNo rootQuotation customer lead status customerDecision grandTotal salesOrder proformaInvoice decisionAt deletedAt';

/**
 * The accepted quotation money is recorded against, and the live order punched from it.
 * Whichever revision is named, the chain's accepted revision is used: a customer pays
 * for what they accepted.
 */
export async function acceptedQuotation(quotationId, session = null, { allowPending = false } = {}) {
  if (!mongoose.isValidObjectId(String(quotationId || ''))) throw E(404, 'Quotation not found.', 'QUOTATION');
  const Q = M('Quotation');
  const named = await Q.findById(quotationId).select(QUOTE_FIELDS).session(session).lean();
  if (!named) throw E(404, 'Quotation not found.', 'QUOTATION');
  const root = named.rootQuotation || named._id;
  const chain = await Q.find({ $or: [{ rootQuotation: root }, { _id: root }] }).select(QUOTE_FIELDS).session(session).lean();
  const live = (q) => q.status !== 'CANCELLED' && !q.deletedAt;
  const newest = (a, b) => (Number(b.revisionNo) || 0) - (Number(a.revisionNo) || 0);
  let quote = chain.filter((q) => q.customerDecision === 'ACCEPTED' && live(q)).sort(newest)[0];
  /* Paid against a PI before the customer's acceptance is recorded (a PI no longer accepts or
     locks the quotation): the money is the quotation's all the same — the PI's revision, else
     the newest live one — and the order placed from it takes it. */
  if (!quote && allowPending) quote = (live(named) && named.customerDecision !== 'REJECTED' ? named : null) || chain.filter((q) => live(q) && q.customerDecision !== 'REJECTED').sort(newest)[0];
  if (!quote) throw E(409, `${named.number} has not been accepted by the customer. Receipts and advances are recorded against the accepted quotation.`, 'NOT_ACCEPTED');
  const chainIds = chain.map((q) => q._id);
  /* A quotation can be ordered in parts: every live order from the chain, newest first. */
  const orders = await M('SalesOrder').find({ $or: [{ rootQuotation: root }, { quotation: { $in: chainIds } }], status: { $nin: ['CANCELLED', 'REJECTED'] } })
    .select('number status grandTotal customer quotation rootQuotation lead createdAt').sort({ createdAt: -1 }).session(session).lean();
  const order = orders[0] || null;
  const lead = quote.lead ? await M('Lead').findById(quote.lead).select('number title companyName').session(session).lean() : null;
  return { quote, named, root, chainIds, order, orders, lead };
}

/**
 * The value money is received against: the quotation's until it is ordered; the orders' once
 * it is (they may have been amended) — every part order together, and while the balance is
 * still open, the quotation's unless the orders already come to more.
 */
export function contractOrderValue({ quote, orders = [] }) {
  if (!orders.length) return null;
  const sum = r2(orders.reduce((t, o) => t + Number(o.grandTotal || 0), 0));
  if (quote?.status === 'PARTIALLY_ORDERED') return sum > Number(quote.grandTotal || 0) ? sum : null;
  return sum;
}

/** Receipts that belong to a quotation chain (and, once punched, to its orders). */
const chainFilter = ({ root, chainIds, order, orders }) => {
  const ids = (orders || (order ? [order] : [])).map((o) => o._id);
  return { $or: [{ rootQuotation: root }, { quotation: { $in: chainIds } }, ...(ids.length ? [{ salesOrder: { $in: ids } }] : [])] };
};
const chainLabel = ({ quote, order }) => (order ? `${order.number} (from ${quote.number})` : quote.number);
const inr = (n) => `₹${r2(n).toLocaleString('en-IN')}`;

/** Never more than is left to receive on the quotation / order, drafts included. */
async function assertRecordable({ chain, amount, exceptId = null, session = null }) {
  const receipts = await M('CustomerReceipt').find({ ...chainFilter(chain), status: { $ne: 'CANCELLED' }, ...(exceptId ? { _id: { $ne: exceptId } } : {}) })
    .select('amount status allocations').session(session).lean();
  const m = quotationMoney({ quotationValue: chain.quote.grandTotal, orderValue: contractOrderValue(chain), receipts });
  if (r2(amount) > m.recordable + 0.5) {
    throw E(409, `${chainLabel(chain)} is worth ${inr(m.contractValue)}. ${inr(m.received)} is received${m.awaitingFinance > 0 ? ` and ${inr(m.awaitingFinance)} is waiting for Finance to post` : ''}, so at most ${inr(m.recordable)} more can be recorded against it.`, 'OVER_QUOTATION', { recordable: m.recordable, contractValue: m.contractValue });
  }
  return m;
}

/**
 * Stamps a newly punched order on the receipts of its quotation, so the order and its
 * invoices inherit them. Idempotent: only receipts with no live order are stamped.
 */
export async function linkQuotationReceipts({ order, actor = null, session = null }) {
  const root = order.rootQuotation || order.quotation;
  if (!root) return 0;
  const opt = session ? { session } : {};
  const filter = {
    $and: [
      { $or: [{ rootQuotation: new mongoose.Types.ObjectId(S(root)) }, ...(order.quotation ? [{ quotation: new mongoose.Types.ObjectId(S(order.quotation)) }] : [])] },
      { $or: [{ salesOrder: { $exists: false } }, { salesOrder: null }] },
      { status: { $ne: 'CANCELLED' } },
    ],
  };
  const rows = await M('CustomerReceipt').collection.find(filter, opt).project({ number: 1 }).toArray();
  if (!rows.length) return 0;
  await M('CustomerReceipt').collection.updateMany({ _id: { $in: rows.map((x) => x._id) } }, { $set: { salesOrder: order._id, salesOrderNumber: order.number } }, opt);
  for (const x of rows) await audit(actor, x, `Carried to sales order ${order.number}, punched from its quotation`);
  return rows.length;
}

/** A cancelled order gives its quotation's receipts back to the quotation, for the next order punched from it. */
export async function unlinkOrderReceipts({ order, actor = null, session = null }) {
  const opt = session ? { session } : {};
  const rows = await M('CustomerReceipt').collection.find({ salesOrder: order._id, rootQuotation: { $exists: true, $ne: null } }, opt).project({ number: 1 }).toArray();
  if (!rows.length) return 0;
  await M('CustomerReceipt').collection.updateMany({ _id: { $in: rows.map((x) => x._id) } }, { $unset: { salesOrder: '', salesOrderNumber: '' } }, opt);
  for (const x of rows) await audit(actor, x, `Order ${order.number} cancelled — the receipt stays with its quotation`);
  return rows.length;
}

/** The PI a receipt belongs to: the one named, else the live PI of the quotation's accepted revision. */
async function proformaLink(pi, chain) {
  let doc = pi;
  if (!doc && chain) {
    doc = await M('ProformaInvoice').findOne({ $or: [{ quotation: chain.quote._id }, { rootQuotation: chain.root }], status: { $ne: 'CANCELLED' }, deletedAt: null })
      .select('number').sort({ createdAt: -1 }).lean();
  }
  return doc ? { proformaInvoice: doc._id, proformaNumber: doc.number } : {};
}

/**
 * The PIs of a quotation (or one PI raised without a quotation) show what is in the books
 * against them — advanceBooked — and move between sent / partly paid / paid with it, until
 * the order is punched (CONVERTED keeps its status; the money still shows).
 */
async function syncProformaAdvance(root, proformaId = null) {
  if (!root && !proformaId) return;
  const receipts = await M('CustomerReceipt').find(root ? { rootQuotation: root, status: 'POSTED' } : { proformaInvoice: proformaId, status: 'POSTED' }).select('amount').lean();
  const total = r2(receipts.reduce((t, x) => t + Number(x.amount || 0), 0));
  const pis = await M('ProformaInvoice').find(root ? { $or: [{ rootQuotation: root }, { quotation: root }], status: { $ne: 'CANCELLED' } } : { _id: proformaId })
    .select('status grandTotal sentAt').lean();
  for (const pi of pis) {
    let status = pi.status;
    if (!['CONVERTED', 'CANCELLED', 'EXPIRED'].includes(pi.status)) {
      if (total >= Number(pi.grandTotal || 0) - 0.5 && total > 0) status = 'PAID';
      else if (total > 0.004) status = 'PARTIALLY_PAID';
      else if (['PAID', 'PARTIALLY_PAID'].includes(pi.status)) status = pi.sentAt ? 'SENT' : 'DRAFT';
    }
    const set = { advanceBooked: total, ...(status !== pi.status ? { status } : {}) };
    const push = status !== pi.status ? { $push: { statusHistory: { from: pi.status, to: status, at: new Date(), reason: `Received ₹${total.toLocaleString('en-IN')} (posted receipts)` } } } : {};
    await M('ProformaInvoice').updateOne({ _id: pi._id }, { $set: set, ...push }).catch(() => {});
  }
}

async function receiptTimeline({ r, action, title, amount, actor }) {
  if (!r.lead) return;
  await timeline.payment({
    lead: r.lead, customer: r.customer, action, title,
    body: [r.quotationNumber && `Quotation ${r.quotationNumber}`, r.salesOrderNumber && `order ${r.salesOrderNumber}`, `${r.mode}${r.referenceNo ? ` ${r.referenceNo}` : ''}`].filter(Boolean).join(' · '),
    entityType: 'CustomerReceipt', entityId: r._id, entityNumber: r.number, badge: action, amount, actor,
  }).catch(() => {});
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
  let chain = null;
  /* Paid against a proforma invoice: its quotation (or, for a PI raised without one, its customer). */
  let pi = null;
  if (body.proformaInvoice) {
    if (!mongoose.isValidObjectId(String(body.proformaInvoice))) throw E(400, 'That proforma invoice is not valid.', 'PROFORMA');
    pi = await M('ProformaInvoice').findById(body.proformaInvoice).select('number status customer quotation rootQuotation salesOrder').lean();
    if (!pi) throw E(404, 'Proforma invoice not found.', 'PROFORMA');
    if (pi.status === 'CANCELLED') throw E(409, `${pi.number} is cancelled — no payment can be recorded against it.`, 'PROFORMA');
    if (pi.quotation) body = { ...body, quotation: pi.quotation };
    else body = { ...body, customer: pi.customer, salesOrder: body.salesOrder || pi.salesOrder || undefined };
  }
  /* An order punched from a quotation takes its money through that quotation. */
  if (!body.quotation && body.salesOrder && mongoose.isValidObjectId(String(body.salesOrder))) {
    const o = await M('SalesOrder').findById(body.salesOrder).select('quotation rootQuotation').lean();
    if (o?.quotation || o?.rootQuotation) body = { ...body, quotation: o.quotation || o.rootQuotation };
  }
  if (body.quotation) {
    chain = await acceptedQuotation(body.quotation, null, { allowPending: Boolean(pi) });
    if (body.customer && S(body.customer) !== S(chain.quote.customer)) throw E(400, `${chain.quote.number} belongs to a different customer.`, 'CUSTOMER');
    /* Recorded on one part order's page: it stays that order's money. Otherwise the newest order. */
    const named = body.salesOrder && (chain.orders || []).find((o) => S(o._id) === S(body.salesOrder));
    body = { ...body, customer: chain.quote.customer, salesOrder: named?._id || chain.order?._id || undefined };
  }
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
  if (post) {
    await receivableAccount();
    if (chain) await customerAdvanceAccount();
  }
  /* Against an order: settle only that order's open invoices; the rest waits as its advance. */
  const open = await openInvoices(customer._id);
  const candidates = so ? open.filter((i) => S(i.salesOrder) === S(so._id)) : chain ? [] : open;
  const s = settle({ amount: body.amount, allocations: body.allocations, invoices: candidates, autoAllocate: body.autoAllocate !== false });
  if (chain) await assertRecordable({ chain, amount: s.amount });
  await assertNewReference({ customer, referenceNo: head.referenceNo });
  const data = {
    number: await nextNumber('CustomerReceipt', { date: head.date }), customer: customer._id, ...head,
    amount: s.amount, allocations: s.allocations, bankAccount: bankAccount?._id, status: 'DRAFT', createdBy: actor?._id,
    ...(so ? { salesOrder: so._id, salesOrderNumber: so.number } : {}),
    ...(chain ? {
      quotation: chain.quote._id, quotationNumber: chain.quote.number, rootQuotation: chain.root,
      ...(chain.quote.lead ? { lead: chain.quote.lead, leadNumber: chain.lead?.number } : {}),
    } : {}),
    /* Every receipt of a quotation that has a PI is that PI's money too. */
    ...(await proformaLink(pi, chain)),
    purpose: so || chain ? (s.onAccount > 0 ? 'ADVANCE' : 'AGAINST_INVOICE') : (s.allocated > 0 ? 'AGAINST_INVOICE' : 'ON_ACCOUNT'),
  };
  const against = chain ? ` against ${chainLabel(chain)}` : so ? ` against ${so.number}` : '';
  const what = `₹${s.amount} from ${customer.name}${against} (${head.mode}${head.referenceNo ? ` ${head.referenceNo}` : ''}) · allocated ₹${s.allocated}, ${so || chain ? 'advance' : 'on account'} ₹${s.onAccount}`;
  if (!post) {
    const doc = await M('CustomerReceipt').create(data);
    await audit(actor, doc, `Draft ${what}`, 'CREATE');
    if (chain) await receiptTimeline({ r: doc, action: 'RECEIPT_RECORDED', title: `${inr(s.amount)} recorded against ${chain.quote.number} — waiting for Finance to post`, amount: s.amount, actor });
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
  const s = settle({ amount: body.amount ?? r.amount, allocations: body.allocations ?? r.allocations, invoices: r.salesOrder ? openNow.filter((i) => S(i.salesOrder) === S(r.salesOrder)) : r.rootQuotation ? [] : openNow, autoAllocate: false });
  if (r.rootQuotation) await assertRecordable({ chain: await acceptedQuotation(r.quotation || r.rootQuotation, null, { allowPending: Boolean(r.proformaInvoice) }), amount: s.amount, exceptId: r._id });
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
    .populate('journalEntry', 'number date').populate('allocations.adjustmentJournal', 'number date').populate('advanceAccount', 'code name').lean();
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
  /* Against a quotation: still accepted, and still not more than is left to receive on it. */
  if (r.rootQuotation) await assertRecordable({ chain: await acceptedQuotation(r.quotation || r.rootQuotation, session, { allowPending: Boolean(r.proformaInvoice) }), amount: r.amount, exceptId: r._id, session });
  const bank = await resolveMoneyAccount(r.bankAccount, { session, purpose: 'the money came into' });
  const receivable = await receivableAccount(session);
  const advance = r.rootQuotation ? await customerAdvanceAccount(session) : null;
  const customer = await M('Customer').findOne(customerFilter(r.customer, r.plant)).select('name').session(session).lean();
  const settledNow = r2((r.allocations || []).reduce((t, a) => t + Number(a.amount || 0), 0));
  const je = await postJournal({
    date: new Date(r.date), type: 'RECEIPT',
    lines: receiptJournalLines({
      number: r.number, amount: r.amount, settledNow, customer: r.customer, customerName: customer?.name || '',
      mode: r.mode, referenceNo: r.referenceNo, bank: bank._id, receivable: receivable._id, advance: advance?._id,
    }),
    narration: `Customer receipt ${r.number} — ${customer?.name || ''}${r.quotationNumber ? ` against ${r.quotationNumber}` : ''}`, referenceType: 'CustomerReceipt', referenceId: r._id, referenceNumber: r.number,
    user: actor, idempotencyKey: `receipt:${r._id}`,
  }, session);
  await M('CustomerReceipt').collection.updateOne({ _id: r._id }, {
    $set: { journalEntry: je._id, bankAccount: bank._id, ...(advance ? { advanceAccount: advance._id, advanceBooked: r2(r.amount - settledNow) } : {}) },
  }, opt);
  /* Each invoice once: the allocation is marked applied as it lands, so a retry skips it. */
  for (const a of pending) {
    const res = await M('SalesInvoice').collection.updateOne({ _id: new mongoose.Types.ObjectId(S(a.invoice)), outstanding: { $gte: r2(a.amount) - 0.004 } }, { $inc: { amountPaid: r2(a.amount), outstanding: -r2(a.amount) } }, opt);
    if (!res.modifiedCount) throw E(409, 'An invoice no longer has that much outstanding.', 'OUTSTANDING_CHANGED');
    await M('CustomerReceipt').collection.updateOne({ _id: r._id, 'allocations.invoice': new mongoose.Types.ObjectId(S(a.invoice)) }, { $set: { 'allocations.$.appliedAt': new Date() } }, opt);
  }
  if (!r.customerApplied) {
    await adjustCustomerBalance(r.customer, r.plant, -r2(r.amount), opt);
    await M('CustomerReceipt').collection.updateOne({ _id: r._id }, { $set: { customerApplied: true } }, opt);
  }
  const done = await M('CustomerReceipt').collection.updateOne({ _id: r._id, status: 'DRAFT' }, { $set: { status: 'POSTED', postedAt: new Date(), postedBy: actor?._id || null }, $unset: { postingError: '' } }, opt);
  if (!done.modifiedCount) throw E(409, `${r.number} was posted or cancelled by someone else a moment ago.`, 'NOT_DRAFT');
  return { receipt: r, bank, receivable, advance, settled: r2(pending.reduce((t, a) => t + Number(a.amount), 0)) };
}

/** After the transaction: audit, and an advance posted after the order's invoices exist settles them now. */
async function afterPost({ receipt: r, bank, receivable, advance, settled }, actor) {
  const held = r2(r.amount - settled);
  await audit(actor, r, advance && held > 0.004
    ? `Posted: Dr ${bank.code} ${bank.name} ₹${r2(r.amount)} · Cr ${advance.code} ${advance.name} ₹${held}${settled > 0 ? ` · Cr ${receivable.code} receivable ₹${settled} (invoices settled)` : ''}`
    : `Posted: Dr ${bank.code} ${bank.name} · Cr ${receivable.code} receivable ₹${r2(r.amount)}; invoices settled ₹${settled}`, 'POST');
  /* The stamped order may have changed since the draft (punched or cancelled meanwhile). */
  const fresh = await M('CustomerReceipt').findById(r._id).select('salesOrder salesOrderNumber').lean();
  if (fresh?.salesOrder) {
    const invs = await M('SalesInvoice').find({ salesOrder: fresh.salesOrder, status: { $in: OPEN_INVOICE }, outstanding: { $gt: 0.004 } }).select('_id').sort({ date: 1 }).lean();
    for (const inv of invs) await applyAdvances({ invoiceId: inv._id, actor });
  }
  if (r.rootQuotation) {
    await receiptTimeline({ r: { ...r, ...fresh }, action: 'RECEIPT_POSTED', title: `${inr(r.amount)} received against ${r.proformaNumber ? `${r.proformaNumber} (${r.quotationNumber})` : r.quotationNumber}`, amount: r.amount, actor });
    await syncProformaAdvance(r.rootQuotation);
  } else if (r.proformaInvoice) {
    await syncProformaAdvance(null, r.proformaInvoice);
  }
}

export async function cancelReceipt({ id, reason, actor }) {
  const why = String(reason || '').trim();
  if (why.length < 5) throw E(400, 'Give the reason for cancelling (at least 5 characters).', 'REASON');
  const r = await M('CustomerReceipt').findById(id).lean();
  if (!r) throw E(404, 'Receipt not found.', 'NOT_FOUND');
  if (r.status === 'CANCELLED') throw E(409, `${r.number} is already cancelled.`, 'CANCELLED');
  /* A posted receipt is reversed in one transaction: its journal, every advance adjustment
     it made on an invoice, the invoices it settled, the customer's balance and its status. */
  await withTransaction(async (session) => {
    const opt = session ? { session } : {};
    if (r.status === 'POSTED') {
      const je = r.journalEntry ? await M('JournalEntry').findById(r.journalEntry).session(session).lean() : null;
      if (je) {
        await postJournal({
          date: new Date(), type: 'RECEIPT', narration: `Reversal of receipt ${r.number} — ${why}`, referenceType: 'CustomerReceipt', referenceId: r._id, referenceNumber: `${r.number}-REV`,
          lines: je.lines.map((l) => ({ account: l.account, debit: l.credit || 0, credit: l.debit || 0, party: l.party, partyType: l.partyType, narration: `Reversal — ${l.narration || ''}` })),
          user: actor, idempotencyKey: `receipt-reversal:${r._id}`,
        }, session);
      }
      for (const a of (r.allocations || []).filter((x) => x.appliedAt && !x.reversedAt)) {
        const at = a._id ? { 'allocations._id': a._id } : { 'allocations.invoice': new mongoose.Types.ObjectId(S(a.invoice)) };
        const set = { 'allocations.$.reversedAt': new Date() };
        if (a.adjustmentJournal) {
          const adj = await M('JournalEntry').findById(a.adjustmentJournal).session(session).lean();
          if (adj) {
            const rev = await postJournal({
              date: new Date(), type: 'JOURNAL', narration: `Reversal of advance adjustment ${adj.number} — receipt ${r.number} cancelled: ${why}`,
              referenceType: 'CustomerReceipt', referenceId: r._id, referenceNumber: `${r.number}-ADJ-REV`,
              lines: adj.lines.map((l) => ({ account: l.account, debit: l.credit || 0, credit: l.debit || 0, party: l.party, partyType: l.partyType, narration: `Reversal — ${l.narration || ''}` })),
              user: actor, idempotencyKey: `advance-adjust-reversal:${a._id || adj._id}`,
            }, session);
            set['allocations.$.reversalJournal'] = rev._id;
          }
        }
        await M('SalesInvoice').collection.updateOne({ _id: new mongoose.Types.ObjectId(S(a.invoice)) }, { $inc: { amountPaid: -r2(a.amount), outstanding: r2(a.amount) } }, opt);
        await M('CustomerReceipt').collection.updateOne({ _id: r._id, ...at }, { $set: set }, opt);
      }
      if (r.customerApplied && !r.customerReversed) {
        await adjustCustomerBalance(r.customer, r.plant, r2(r.amount), opt);
        await M('CustomerReceipt').collection.updateOne({ _id: r._id }, { $set: { customerReversed: true } }, opt);
      }
    }
    const done = await M('CustomerReceipt').collection.updateOne({ _id: r._id, status: r.status }, { $set: { status: 'CANCELLED', cancelReason: why, cancelledAt: new Date(), cancelledBy: actor?._id || null } }, opt);
    if (!done.modifiedCount) throw E(409, `${r.number} was changed by someone else a moment ago. Reload.`, 'CHANGED');
  });
  await audit(actor, r, `${r.status === 'POSTED' ? 'Reversed and cancelled' : 'Cancelled draft'} — ${why}`);
  if (r.rootQuotation) {
    await receiptTimeline({ r, action: r.status === 'POSTED' ? 'RECEIPT_REVERSED' : 'RECEIPT_CANCELLED', title: `${r.number} (${inr(r.amount)}) ${r.status === 'POSTED' ? 'reversed' : 'cancelled'}: ${why}`, amount: r.amount, actor });
    await syncProformaAdvance(r.rootQuotation);
  } else if (r.proformaInvoice) {
    await syncProformaAdvance(null, r.proformaInvoice);
  }
  return getReceipt(r._id);
}

/**
 * Sets one advance of a quotation receipt against an invoice: the allocation, the
 * invoice's paid / outstanding, and the Dr Advances from customers · Cr receivable
 * entry — together (one transaction), or not at all.
 */
async function adjustAdvance({ rc, inv, take, actor }) {
  const allocId = new mongoose.Types.ObjectId();
  const CR = M('CustomerReceipt').collection;
  const SI = M('SalesInvoice').collection;
  const run = async (session) => {
    const opt = session ? { session } : {};
    const claim = await CR.updateOne(
      { _id: rc._id, status: 'POSTED', allocations: { $size: (rc.allocations || []).length } },
      { $push: { allocations: { _id: allocId, invoice: inv._id, amount: take, auto: true } } }, opt,
    );
    if (!claim.modifiedCount) return null;
    let paid = false;
    try {
      const pay = await SI.updateOne({ _id: inv._id, outstanding: { $gte: take - 0.004 } }, { $inc: { amountPaid: take, outstanding: -take } }, opt);
      if (!pay.modifiedCount) throw E(409, `${inv.number} no longer owes that much.`, 'OUTSTANDING_CHANGED');
      paid = true;
      const receivable = await receivableAccount(session);
      const je = await postJournal({
        date: new Date(), type: 'JOURNAL',
        lines: [
          { account: rc.advanceAccount, debit: take, credit: 0, party: rc.customer, partyType: 'Customer', narration: `Advance ${rc.number} adjusted against invoice ${inv.number}` },
          { account: receivable._id, debit: 0, credit: take, party: rc.customer, partyType: 'Customer', narration: `Invoice ${inv.number} — advance ${rc.number}${rc.quotationNumber ? ` (${rc.quotationNumber})` : ''}` },
        ],
        narration: `Advance ${rc.number} adjusted against invoice ${inv.number}`, referenceType: 'CustomerReceipt', referenceId: rc._id, referenceNumber: rc.number,
        user: actor, idempotencyKey: `advance-adjust:${allocId}`,
      }, session);
      await CR.updateOne({ _id: rc._id, 'allocations._id': allocId }, { $set: { 'allocations.$.appliedAt': new Date(), 'allocations.$.adjustmentJournal': je._id } }, opt);
      return je;
    } catch (e) {
      /* Without transaction support the steps landed one by one: take back what did. */
      if (!session) {
        if (paid) await SI.updateOne({ _id: inv._id }, { $inc: { amountPaid: -take, outstanding: take } }).catch(() => {});
        await CR.updateOne({ _id: rc._id }, { $pull: { allocations: { _id: allocId } } }).catch(() => {});
      }
      throw e;
    }
  };
  return withTransaction(run);
}

/**
 * Applies posted advances of the invoice's sales order to the invoice, oldest
 * first, up to what the invoice still owes. Each step is conditional (the
 * invoice must still owe the amount; the receipt must still have it free), so
 * running it twice — or two at once — never pays anything twice. Receipts of the
 * order's quotation are linked to the order first, in case one was recorded
 * while the order was being punched.
 */
export async function applyAdvances({ invoiceId, actor }) {
  const inv = await M('SalesInvoice').findById(invoiceId).select('number customer salesOrder outstanding status').lean();
  if (!inv?.salesOrder || !OPEN_INVOICE.includes(inv.status) || !(inv.outstanding > 0.004)) return { applied: 0 };
  const so = await M('SalesOrder').findById(inv.salesOrder).select('number quotation rootQuotation lead status').lean();
  if (so && (so.rootQuotation || so.quotation) && !['CANCELLED', 'REJECTED'].includes(so.status)) await linkQuotationReceipts({ order: so, actor });
  const receipts = await M('CustomerReceipt').find({ salesOrder: inv.salesOrder, customer: inv.customer, status: 'POSTED' }).sort({ date: 1, number: 1 }).lean();
  let applied = 0;
  let owed = r2(inv.outstanding);
  for (const rc of receipts) {
    if (!(owed > 0.004)) break;
    const free = r2(Number(rc.amount || 0) - liveAllocated(rc));
    const take = r2(Math.min(free, owed));
    if (!(take > 0.004)) continue;
    if ((rc.allocations || []).some((a) => S(a.invoice) === S(inv._id) && !a.reversedAt)) continue;
    if (rc.advanceAccount) {
      /* Quotation receipt: the advance waits in Advances from customers — move it to the invoice. */
      let je;
      try { je = await adjustAdvance({ rc, inv, take, actor }); } catch (e) { if (e.code === 'OUTSTANDING_CHANGED') break; throw e; }
      if (!je) continue;
      applied = r2(applied + take);
      owed = r2(owed - take);
      await audit(actor, rc, `Advance ₹${take} adjusted against invoice ${inv.number} (journal ${je.number}: Dr Advances from customers · Cr receivable)`);
      await receiptTimeline({ r: rc, action: 'ADVANCE_ADJUSTED', title: `${inr(take)} of ${rc.number} adjusted against invoice ${inv.number}`, amount: take, actor });
      continue;
    }
    /* Older receipt (credited to the receivable when posted): only the link to the invoice is made. */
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
  const so = await M('SalesOrder').findById(soId).select('number customer grandTotal status quotation rootQuotation').populate('customer', 'name gstin').lean();
  if (!so) throw E(404, 'Sales order not found.', 'NOT_FOUND');
  const invoices = await M('SalesInvoice').find({ salesOrder: so._id, status: { $nin: ['CANCELLED', 'VOID'] } })
    .select('number date dueDate status grandTotal amountPaid outstanding soBilling.shipmentNumber').sort({ date: 1 }).lean();
  const root = so.rootQuotation || so.quotation;
  const receipts = await M('CustomerReceipt').find({ $or: [{ salesOrder: so._id }, { 'allocations.invoice': { $in: invoices.map((i) => i._id) } }, ...(root ? [{ rootQuotation: root }] : [])], status: { $ne: 'CANCELLED' } })
    .select('number date mode referenceNo amount status salesOrder allocations purpose quotationNumber').sort({ date: 1 }).lean();
  const invIds = new Set(invoices.map((i) => S(i._id)));
  const rows = receipts.map((rc) => {
    const live = (rc.allocations || []).filter((a) => !a.reversedAt);
    const toThisOrder = r2(live.filter((a) => invIds.has(S(a.invoice))).reduce((t, a) => t + Number(a.amount || 0), 0));
    const ours = S(rc.salesOrder) === S(so._id) || (root && !rc.salesOrder);
    const unapplied = ours ? r2(Number(rc.amount || 0) - live.reduce((t, a) => t + Number(a.amount || 0), 0)) : 0;
    return { _id: rc._id, number: rc.number, date: rc.date, mode: rc.mode, referenceNo: rc.referenceNo, status: rc.status, amount: r2(rc.amount), advance: ours, toThisOrder, unapplied, quotationNumber: rc.quotationNumber || null };
  });
  const posted = rows.filter((x) => x.status === 'POSTED');
  const invoiced = r2(invoices.reduce((t, i) => t + Number(i.grandTotal || 0), 0));
  const receivedOnInvoices = r2(invoices.reduce((t, i) => t + Number(i.amountPaid || 0), 0));
  const advanceUnapplied = r2(posted.reduce((t, x) => t + x.unapplied, 0));
  const orderValue = r2(so.grandTotal || 0);
  /* Quotation first: what the customer accepted, received against it, and what is left. */
  let quotation = null;
  if (root) {
    const q = await M('Quotation').findById(so.quotation || root).select('number revisionNo grandTotal lead').lean();
    if (q) quotation = { _id: q._id, number: q.number, revisionNo: q.revisionNo || 0, value: r2(q.grandTotal || 0), lead: q.lead || null };
  }
  const received = r2(receivedOnInvoices + advanceUnapplied);
  const awaitingFinance = r2(rows.filter((x) => x.status === 'DRAFT').reduce((t, x) => t + x.amount, 0));
  /* Advance adjusted on each invoice when it posted, and what the customer pays net of it. */
  const adjustedOn = (invId) => r2(receipts.filter((rc) => rc.status === 'POSTED').flatMap((rc) => rc.allocations || [])
    .filter((a) => a.auto && a.appliedAt && !a.reversedAt && S(a.invoice) === S(invId)).reduce((t, a) => t + Number(a.amount || 0), 0));
  return {
    salesOrder: { _id: so._id, number: so.number, customer: so.customer, status: so.status },
    quotation,
    quotationValue: quotation ? quotation.value : null,
    advanceReceived: received,
    balanceReceivable: r2(Math.max(0, orderValue - received)),
    paymentStatus: received <= 0.004 ? 'NOT_RECEIVED' : received >= orderValue - 0.5 ? 'FULLY_RECEIVED' : 'PARTLY_RECEIVED',
    recordable: r2(Math.max(0, orderValue - received - awaitingFinance)),
    orderValue, invoiced, receivedOnInvoices, advanceUnapplied,
    received,
    invoiceBalance: r2(invoices.reduce((t, i) => t + Number(i.outstanding || 0), 0)),
    toCollectOnOrder: r2(Math.max(0, orderValue - receivedOnInvoices - advanceUnapplied)),
    awaitingFinance,
    invoices: invoices.map((i) => {
      const advanceAdjusted = adjustedOn(i._id);
      return { _id: i._id, number: i.number, date: i.date, dueDate: i.dueDate, total: r2(i.grandTotal), received: r2(i.amountPaid || 0), advanceAdjusted, netPayable: r2(Number(i.grandTotal || 0) - advanceAdjusted), balance: r2(i.outstanding ?? i.grandTotal), shipmentNumber: i.soBilling?.shipmentNumber || null };
    }),
    receipts: rows,
  };
}

/**
 * Everything on one accepted quotation, for its Payments panel: the lead, the quotation,
 * the order punched from it, every receipt (cancelled ones too — the trail), the order's
 * invoices with the advance adjusted on each and the net the customer pays, and the totals.
 */
export async function quotationPosition(quotationId, { allowPending = false } = {}) {
  const chain = await acceptedQuotation(quotationId, null, { allowPending });
  const { quote, order, orders = [], lead } = chain;
  const receipts = await M('CustomerReceipt').find(chainFilter(chain))
    .select('number date mode referenceNo amount status allocations purpose salesOrderNumber quotationNumber proformaNumber journalEntry cancelReason postedAt createdAt')
    .populate('journalEntry', 'number').populate('allocations.adjustmentJournal', 'number').sort({ date: 1, number: 1 }).lean();
  const invoices = orders.length
    ? await M('SalesInvoice').find({ salesOrder: { $in: orders.map((o) => o._id) }, status: { $nin: ['CANCELLED', 'VOID', 'DRAFT'] } }).select('number date dueDate status grandTotal amountPaid outstanding').sort({ date: 1 }).lean()
    : [];
  const [customer, proforma] = await Promise.all([
    M('Customer').findById(quote.customer).select('name gstin').lean(),
    M('ProformaInvoice').findOne({ $or: [{ quotation: quote._id }, ...(quote.proformaInvoice ? [{ _id: quote.proformaInvoice }] : [])], status: { $ne: 'CANCELLED' } }).select('number status advanceAmount advancePercent grandTotal').sort({ createdAt: -1 }).lean(),
  ]);
  const money = quotationMoney({ quotationValue: quote.grandTotal, orderValue: contractOrderValue(chain), receipts, invoices });
  const invNo = new Map(invoices.map((i) => [S(i._id), i.number]));
  const onInvoice = (id) => receipts.filter((rc) => rc.status === 'POSTED').flatMap((rc) => (rc.allocations || [])
    .filter((a) => S(a.invoice) === S(id) && a.appliedAt && !a.reversedAt).map((a) => ({ ...a, receipt: rc.number })));
  return {
    lead: lead ? { _id: lead._id, number: lead.number, name: lead.companyName || lead.title || '' } : null,
    customer: customer ? { _id: customer._id, name: customer.name, gstin: customer.gstin || null } : null,
    quotation: { _id: quote._id, number: quote.number, revisionNo: quote.revisionNo || 0, status: quote.status, decisionAt: quote.decisionAt || null, value: r2(quote.grandTotal || 0) },
    salesOrder: order ? { _id: order._id, number: order.number, status: order.status, value: r2(order.grandTotal || 0) } : null,
    salesOrders: orders.map((o) => ({ _id: o._id, number: o.number, status: o.status, value: r2(o.grandTotal || 0) })),
    proforma: proforma ? { _id: proforma._id, number: proforma.number, status: proforma.status, total: r2(proforma.grandTotal || 0), advanceAmount: r2(proforma.advanceAmount || 0), advancePercent: proforma.advancePercent || 0 } : null,
    ...money,
    advanceDue: proforma && proforma.advanceAmount > 0 ? r2(Math.max(0, proforma.advanceAmount - money.received)) : null,
    receipts: receipts.map((rc) => ({
      _id: rc._id, number: rc.number, date: rc.date, mode: rc.mode, referenceNo: rc.referenceNo || null, amount: r2(rc.amount), status: rc.status,
      purpose: rc.purpose, salesOrderNumber: rc.salesOrderNumber || null, proformaNumber: rc.proformaNumber || null, journal: rc.journalEntry?.number || null, cancelReason: rc.cancelReason || null,
      unadjusted: rc.status === 'POSTED' ? r2(Number(rc.amount || 0) - liveAllocated(rc)) : 0,
      adjustments: (rc.allocations || []).filter((a) => a.appliedAt).map((a) => ({
        invoice: invNo.get(S(a.invoice)) || null, amount: r2(a.amount), auto: Boolean(a.auto), at: a.appliedAt, reversed: Boolean(a.reversedAt), journal: a.adjustmentJournal?.number || null,
      })),
    })),
    invoices: invoices.map((i) => {
      const allocs = onInvoice(i._id);
      const advanceAdjusted = r2(allocs.filter((a) => a.auto).reduce((t, a) => t + Number(a.amount || 0), 0));
      return {
        _id: i._id, number: i.number, date: i.date, dueDate: i.dueDate || null, total: r2(i.grandTotal),
        advanceAdjusted, receivedAgainst: r2(allocs.filter((a) => !a.auto).reduce((t, a) => t + Number(a.amount || 0), 0)),
        netPayable: r2(Number(i.grandTotal || 0) - advanceAdjusted), balance: r2(i.outstanding ?? i.grandTotal),
      };
    }),
  };
}

/**
 * Money on one proforma invoice: what it asks for (total, advance), what is received against
 * it, what is waiting for Finance, and what is left to collect. A PI raised from a quotation
 * carries the quotation's whole money position (all its receipts, the order, the invoices) —
 * the same money, seen from the PI; a PI raised without a quotation counts the receipts made
 * against it.
 */
export async function proformaPosition(proformaId) {
  if (!mongoose.isValidObjectId(String(proformaId || ''))) throw E(404, 'Proforma invoice not found.', 'NOT_FOUND');
  const pi = await M('ProformaInvoice').findById(proformaId).select('number status grandTotal advanceAmount advancePercent customer quotation salesOrder').lean();
  if (!pi) throw E(404, 'Proforma invoice not found.', 'NOT_FOUND');
  const head = { _id: pi._id, number: pi.number, status: pi.status, total: r2(pi.grandTotal || 0), advanceAmount: r2(pi.advanceAmount || 0), advancePercent: pi.advancePercent || 0 };
  let money;
  if (pi.quotation) {
    try {
      money = await quotationPosition(pi.quotation, { allowPending: true });
    } catch (e) {
      if (e.code !== 'NOT_ACCEPTED') throw e;
      money = null;
    }
  }
  if (!money) {
    const receipts = await M('CustomerReceipt').find({ proformaInvoice: pi._id })
      .select('number date mode referenceNo amount status allocations purpose salesOrderNumber quotationNumber proformaNumber journalEntry cancelReason').populate('journalEntry', 'number').sort({ date: 1 }).lean();
    const m = quotationMoney({ quotationValue: pi.grandTotal, receipts });
    money = {
      ...m, quotation: null, salesOrder: null, invoices: [], lead: null,
      receipts: receipts.map((rc) => ({ _id: rc._id, number: rc.number, date: rc.date, mode: rc.mode, referenceNo: rc.referenceNo || null, amount: r2(rc.amount), status: rc.status, proformaNumber: rc.proformaNumber || null, journal: rc.journalEntry?.number || null, cancelReason: rc.cancelReason || null, unadjusted: rc.status === 'POSTED' ? r2(Number(rc.amount || 0) - liveAllocated(rc)) : 0, adjustments: [] })),
    };
  }
  return {
    ...money,
    proforma: head,
    toCollect: r2(Math.max(0, head.total - money.received)),
    advanceDue: head.advanceAmount > 0 ? r2(Math.max(0, head.advanceAmount - money.received)) : null,
    recordable: money.recordable ?? r2(Math.max(0, head.total - money.received - (money.awaitingFinance || 0))),
  };
}

/** Proforma invoices still waiting for money — Finance's queue on Receipts & advances. */
export async function proformasDue({ q } = {}) {
  const filter = { status: { $nin: ['CANCELLED', 'EXPIRED', 'PAID'] }, deletedAt: null };
  if (q) {
    const rx = new RegExp(String(q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const named = await M('Customer').find({ name: rx }).select('_id').limit(50).lean();
    filter.$or = [{ number: rx }, { customer: { $in: named.map((c) => c._id) } }];
  }
  const pis = await M('ProformaInvoice').find(filter).select('number date status grandTotal advanceAmount advancePercent customer quotation rootQuotation salesOrder sentAt')
    .populate('customer', 'name').populate('quotation', 'number').sort({ date: -1 }).limit(60).lean();
  const roots = pis.map((p) => p.rootQuotation || p.quotation?._id).filter(Boolean);
  const rows = await M('CustomerReceipt').find({ $or: [{ rootQuotation: { $in: roots } }, { proformaInvoice: { $in: pis.map((p) => p._id) } }], status: { $in: ['DRAFT', 'POSTED'] } })
    .select('amount status rootQuotation proformaInvoice').lean();
  const out = [];
  for (const p of pis) {
    const root = S(p.rootQuotation || p.quotation?._id || '');
    const mine = rows.filter((x) => (root && S(x.rootQuotation) === root) || (!root && S(x.proformaInvoice) === S(p._id)));
    const received = r2(mine.filter((x) => x.status === 'POSTED').reduce((t, x) => t + Number(x.amount || 0), 0));
    const awaiting = r2(mine.filter((x) => x.status === 'DRAFT').reduce((t, x) => t + Number(x.amount || 0), 0));
    const toCollect = r2(Math.max(0, Number(p.grandTotal || 0) - received));
    if (toCollect <= 0.5) continue;
    out.push({
      _id: p._id, number: p.number, date: p.date, status: p.status, sent: Boolean(p.sentAt), customer: p.customer,
      quotation: p.quotation ? { _id: p.quotation._id, number: p.quotation.number } : null, hasOrder: Boolean(p.salesOrder),
      total: r2(p.grandTotal || 0), advanceAmount: r2(p.advanceAmount || 0), advancePercent: p.advancePercent || 0,
      received, awaitingFinance: awaiting, toCollect, advanceDue: p.advanceAmount > 0 ? r2(Math.max(0, p.advanceAmount - received)) : null,
    });
  }
  return out;
}

/** Accepted quotations Finance can record money against (latest accepted revision per chain), with what is left on each. */
export async function quotationsForReceipt({ q, customer } = {}) {
  const filter = { customerDecision: 'ACCEPTED', status: { $ne: 'CANCELLED' }, deletedAt: null };
  if (customer && mongoose.isValidObjectId(String(customer))) filter.customer = customer;
  if (q) {
    const rx = new RegExp(String(q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const named = await M('Customer').find({ name: rx }).select('_id').limit(50).lean();
    filter.$or = [{ number: rx }, { customer: { $in: named.map((c) => c._id) } }];
  }
  const rows = await M('Quotation').find(filter).select('number revisionNo rootQuotation customer grandTotal decisionAt salesOrder lead')
    .populate('customer', 'name').sort({ decisionAt: -1, createdAt: -1 }).limit(100).lean();
  const latest = new Map();
  for (const x of rows) {
    const root = S(x.rootQuotation || x._id);
    if (!latest.has(root) || (Number(x.revisionNo) || 0) > (Number(latest.get(root).revisionNo) || 0)) latest.set(root, x);
  }
  const roots = [...latest.keys()].map((id) => new mongoose.Types.ObjectId(id));
  const sums = roots.length ? await M('CustomerReceipt').aggregate([
    { $match: { rootQuotation: { $in: roots }, status: { $in: ['DRAFT', 'POSTED'] } } },
    { $group: { _id: { root: '$rootQuotation', status: '$status' }, total: { $sum: '$amount' } } },
  ]) : [];
  const sumOf = (root, status) => r2(sums.find((x) => S(x._id.root) === root && x._id.status === status)?.total || 0);
  return [...latest.entries()].slice(0, 50).map(([root, x]) => {
    const received = sumOf(root, 'POSTED');
    const awaiting = sumOf(root, 'DRAFT');
    return {
      _id: x._id, number: x.number, revisionNo: x.revisionNo || 0, customer: x.customer, value: r2(x.grandTotal || 0), hasOrder: Boolean(x.salesOrder),
      received, awaitingFinance: awaiting, balance: r2(Math.max(0, Number(x.grandTotal || 0) - received)),
    };
  });
}

/** Confirmed orders of a customer (or all), for the advance picker. */
export async function ordersForReceipt({ customer, q } = {}) {
  const filter = { status: { $nin: ['CANCELLED', 'REJECTED', 'DRAFT'] } };
  if (customer && mongoose.isValidObjectId(String(customer))) filter.customer = customer;
  if (q) filter.number = new RegExp(String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  return M('SalesOrder').find(filter).select('number customer grandTotal status date quotation rootQuotation').populate('customer', 'name').sort({ createdAt: -1 }).limit(50).lean();
}

export default {
  applyAdvances, orderPayments, ordersForReceipt, moneyAccounts, openInvoices, settle, createReceipt, updateReceipt, getReceipt, postReceipt, cancelReceipt,
  quotationPosition, quotationsForReceipt, acceptedQuotation, linkQuotationReceipts, unlinkOrderReceipts, quotationMoney, receiptJournalLines,
  proformaPosition, proformasDue,
};
