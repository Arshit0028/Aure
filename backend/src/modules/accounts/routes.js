import mongoose from 'mongoose';
import { Router } from 'express';
import dayjs from 'dayjs';
import { crudRouter } from '../crudFactory.js';
import { Account, CostCenter, JournalEntry, Expense, SalesInvoice, VendorBill, Customer, Supplier, CustomerReceipt, SupplierPayment } from '../../models/index.js';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { idempotent } from '../../middleware/idempotency.js';
import { asyncHandler, ok, created, parseQuery, paginate } from '../../utils/http.js';
import { badRequest, conflict, forbidden, notFound } from '../../utils/errors.js';
import { round2 } from '../../utils/totals.js';
import { withTransaction } from '../../config/db.js';
import { postJournal, reverseJournal, assertBalanced, trialBalance } from '../../services/ledgerService.js';
import { submitDocument, decideDocument } from '../../services/documentFlow.js';
import { nextNumber } from '../../services/numberSeries.js';
import { recordAudit } from '../../services/audit.js';
import { unappliedOf, tieOut } from '../../services/ageing.js';

const router = Router();

/* Standard chart of accounts: what is missing (read), and creating it (admin / accounts approver). Insert-only. */
router.get('/chart-setup', authenticate, requirePermission('accounts.read'), asyncHandler(async (req, res) => {
  ok(res, await (await import('../../services/chartSetup.js')).planChart());
}));
router.post('/chart-setup', authenticate, requirePermission('admin.update', 'accounts.approve'), asyncHandler(async (req, res) => {
  ok(res, await (await import('../../services/chartSetup.js')).applyChart({ actor: req.user, fixBanks: req.body?.fixBanks === true }));
}));

const chartGuard = async () => (await import('../../services/chartSetup.js')).assertAccountChange;
router.use('/accounts', crudRouter({
  model: Account, module: 'accounts', entityType: 'Account',
  searchable: ['code', 'name'], filters: ['type', 'isGroup', 'isBank', 'parent'],
  populate: [{ path: 'parent', select: 'code name' }],
  /* Bank / cash accounts sit on the balance sheet; an account with postings keeps its code and type, and is not deleted. */
  beforeCreate: async (payload) => (await chartGuard())({ after: payload }),
  beforeUpdate: async (doc, body) => (await chartGuard())({ before: doc.toObject(), after: body }),
  beforeDelete: async (doc) => {
    const used = await mongoose.models.JournalEntry.countDocuments({ 'lines.account': doc._id }).setOptions({ skipPlantScope: true });
    if (used) throw conflict(`${doc.code} ${doc.name} has ${used} journal posting(s) — it cannot be deleted.`);
  }
}));

router.use('/cost-centers', crudRouter({
  model: CostCenter, module: 'accounts', entityType: 'CostCenter', searchable: ['code', 'name']
}));

/*
 * An expense may be booked to a sales order or one of its work orders (a work order brings its
 * order); once posted it counts in that order's cost (services/orderCosting.js). The link is
 * fixed at posting — moving a posted expense would move cost between orders.
 */
const expenseLink = async (v) => {
  const { serviceTarget } = await import('../../services/purchaseOrders.js');
  const t = await serviceTarget({ salesOrder: v.salesOrder || undefined, workOrder: v.workOrder || undefined });
  return { salesOrder: t.salesOrder || null, workOrder: t.workOrder || null };
};
/* The open sales orders / work orders an expense can be booked to (the expense form's lists). */
router.get('/cost-targets/:kind(sales-orders|work-orders)', authenticate, requirePermission('accounts.read', 'accounts.create'), asyncHandler(async (req, res) => {
  ok(res, await (await import('../../services/orderCosting.js')).costTargets(req.params.kind, { q: req.query.q }));
}));

router.use('/expenses', crudRouter({
  model: Expense, module: 'accounts', entityType: 'Expense',
  searchable: ['number', 'description', 'category'], filters: ['status', 'account', 'costCenter', 'salesOrder', 'workOrder'],
  populate: [{ path: 'salesOrder', select: 'number' }, { path: 'workOrder', select: 'number' }],
  numberField: 'number',
  beforeCreate: async (payload) => {
    if (payload.salesOrder || payload.workOrder) Object.assign(payload, await expenseLink(payload));
    else { delete payload.salesOrder; delete payload.workOrder; }
  },
  beforeUpdate: async (existing, body) => {
    if (!('salesOrder' in body) && !('workOrder' in body)) return;
    const next = { salesOrder: 'salesOrder' in body ? body.salesOrder : existing.salesOrder, workOrder: 'workOrder' in body ? body.workOrder : existing.workOrder };
    const same = String(next.salesOrder || '') === String(existing.salesOrder || '') && String(next.workOrder || '') === String(existing.workOrder || '');
    if (same) { delete body.salesOrder; delete body.workOrder; return; }
    if (existing.status === 'POSTED') throw conflict(`${existing.number} is posted — its order link is part of that order's cost. Reverse it and book a new expense instead.`);
    Object.assign(body, await expenseLink(next));
  },
  extend: (r) => {
    r.post('/:id/submit', requirePermission('accounts.create'), asyncHandler(async (req, res) => {
      const doc = await Expense.findById(req.params.id);
      if (!doc) throw notFound('Expense not found');
      const out = await submitDocument({ doc, module: 'accounts', entityType: 'Expense', amountField: 'amount', user: req.user });
      ok(res, out.doc, { approvalRequired: out.required });
    }));

    r.post('/:id/decision', requirePermission('accounts.approve', 'approvals.approve'), asyncHandler(async (req, res) => {
      const doc = await Expense.findById(req.params.id);
      if (!doc) throw notFound('Expense not found');
      const out = await decideDocument({ doc, module: 'accounts', entityType: 'Expense', action: req.body.action, comment: req.body.comment, user: req.user });
      ok(res, out.doc, { approvalStatus: out.request.status });
    }));

    r.post('/:id/post', requirePermission('accounts.post'), idempotent, asyncHandler(async (req, res) => {
      const out = await withTransaction(async (session) => {
        const exp = await Expense.findById(req.params.id).session(session);
        if (!exp) throw notFound('Expense not found');
        if (exp.status === 'POSTED') throw conflict('This expense is already posted');
        if (exp.status === 'PENDING_APPROVAL') throw conflict('This expense is still awaiting approval');
        const paidThrough = exp.paidThrough ? await Account.findById(exp.paidThrough).session(session).lean() : await Account.findOne({ code: '1000' }).session(session).lean();
        if (!paidThrough) throw badRequest('No cash/bank account configured');

        const je = await postJournal({
          date: exp.date, type: 'PAYMENT',
          lines: [
            { account: exp.account, debit: round2(exp.amount + exp.taxAmount), credit: 0, costCenter: exp.costCenter, narration: exp.description },
            { account: paidThrough._id, debit: 0, credit: round2(exp.amount + exp.taxAmount), narration: `Expense ${exp.number}` }
          ],
          narration: `Expense ${exp.number} — ${exp.category || ''}`,
          referenceType: 'Expense', referenceId: exp._id, referenceNumber: exp.number,
          user: req.user, idempotencyKey: req.idempotencyKey
        }, session);

        exp.journalEntry = je._id;
        exp.status = 'POSTED';
        await exp.save({ session });
        return { expense: exp, journalEntry: je };
      });
      ok(res, out);
    }));
  }
}));

/* ------------------------------- Journal entries -------------------------------- */

router.get('/journals', authenticate, requirePermission('accounts.read'), asyncHandler(async (req, res) => {
  const q = parseQuery(req, { searchable: ['number', 'narration', 'referenceNumber'], allowed: ['type', 'status', 'referenceType', 'referenceId'] });
  if (req.query.from || req.query.to) {
    q.filter.date = {};
    if (req.query.from) q.filter.date.$gte = new Date(req.query.from);
    if (req.query.to) q.filter.date.$lte = new Date(req.query.to);
    delete q.filter.createdAt;
  }
  const result = await paginate(JournalEntry, q, [{ path: 'lines.account', select: 'code name type' }, { path: 'postedBy', select: 'name' }]);
  ok(res, result.data, result.meta);
}));

router.get('/journals/:id', authenticate, requirePermission('accounts.read'), asyncHandler(async (req, res) => {
  const je = await JournalEntry.findById(req.params.id).populate('lines.account', 'code name type').populate('postedBy', 'name').lean();
  if (!je) throw notFound('Journal entry not found');
  ok(res, je);
}));

/** Draft journal. Balance is validated here as well as at posting time. */
router.post('/journals', authenticate, requirePermission('accounts.create'), asyncHandler(async (req, res) => {
  const { lines = [] } = req.body;
  const { debit, credit } = assertBalanced(lines);
  const je = await JournalEntry.create({
    ...req.body,
    number: req.body.number || await nextNumber('JournalEntry'),
    totalDebit: debit, totalCredit: credit,
    status: 'DRAFT',
    createdBy: req.user._id
  });
  await recordAudit({ action: 'CREATE', module: 'accounts', entityType: 'JournalEntry', entityId: je._id, entityNumber: je.number, actor: req.user });
  created(res, je);
}));

router.post('/journals/:id/submit', authenticate, requirePermission('accounts.create'), asyncHandler(async (req, res) => {
  const je = await JournalEntry.findById(req.params.id);
  if (!je) throw notFound('Journal entry not found');
  const out = await submitDocument({ doc: je, module: 'accounts', entityType: 'JournalEntry', amountField: 'totalDebit', user: req.user });
  ok(res, out.doc, { approvalRequired: out.required });
}));

router.post('/journals/:id/decision', authenticate, requirePermission('accounts.approve', 'approvals.approve'), asyncHandler(async (req, res) => {
  const je = await JournalEntry.findById(req.params.id);
  if (!je) throw notFound('Journal entry not found');
  const out = await decideDocument({ doc: je, module: 'accounts', entityType: 'JournalEntry', action: req.body.action, comment: req.body.comment, user: req.user });
  ok(res, out.doc, { approvalStatus: out.request.status });
}));

router.post('/journals/:id/post', authenticate, requirePermission('accounts.post'), idempotent, asyncHandler(async (req, res) => {
  const out = await withTransaction(async (session) => {
    const draft = await JournalEntry.findById(req.params.id).session(session);
    if (!draft) throw notFound('Journal entry not found');
    if (draft.status === 'POSTED') throw conflict('This entry is already posted');
    if (draft.status === 'PENDING_APPROVAL') throw conflict('This entry is still awaiting approval');
    // Project cash handoffs are accounting drafts, not an authorization to post.
    // Keep legacy journal behavior intact for all other existing documents.
    if (draft.referenceType === 'NationalProjectEvent' && draft.status !== 'APPROVED') throw conflict('Submit this National project journal through Accounts approval before posting.');
    assertBalanced(draft.lines);

    /*
     * The draft gives way to the posted entry — same number, same identity.
     *
     * This used to post first and drop the draft afterwards. The posted entry is created under the
     * draft's own number, the number is unique, and the draft was still holding it: every manual
     * journal was refused with "number already exists", so none could ever be posted — no bank
     * charges, no depreciation, no period-end entry. The draft now steps aside first, inside the same
     * transaction (a refused posting puts it back), and the posted entry takes its place under the
     * same id, so the approval and the audit trail still point at it.
     */
    const keep = { approval: draft.approval, attachments: draft.attachments, createdBy: draft.createdBy };
    const lines = draft.lines.map((l) => (typeof l.toObject === 'function' ? l.toObject() : l));
    await JournalEntry.deleteOne({ _id: draft._id }, { session });
    const posted = await postJournal({
      date: draft.date, type: draft.type, lines,
      narration: draft.narration, referenceType: draft.referenceType,
      referenceId: draft.referenceId, referenceNumber: draft.referenceNumber,
      user: req.user, idempotencyKey: req.idempotencyKey, number: draft.number, id: draft._id
    }, session);
    if (keep.approval) posted.approval = keep.approval;
    if (keep.attachments?.length) posted.attachments = keep.attachments;
    if (keep.createdBy) posted.createdBy = keep.createdBy;
    await posted.save({ session });
    return posted;
  });
  ok(res, out);
}));

router.post('/journals/:id/reverse', authenticate, requirePermission('accounts.post'), asyncHandler(async (req, res) => {
  const out = await withTransaction(async (session) =>
    reverseJournal({ journalId: req.params.id, user: req.user, date: req.body.date ? new Date(req.body.date) : new Date(), reason: req.body.reason }, session));
  ok(res, out);
}));

/* ---------------------------------- Reports ------------------------------------ */

router.get('/reports/trial-balance', authenticate, requirePermission('accounts.read', 'reports.read'), asyncHandler(async (req, res) =>
  ok(res, await trialBalance({ from: req.query.from, to: req.query.to }))));

router.get('/reports/profit-and-loss', authenticate, requirePermission('accounts.read', 'reports.read'), asyncHandler(async (req, res) => {
  const tb = await trialBalance({ from: req.query.from, to: req.query.to });
  const income = tb.rows.filter((r) => r.type === 'INCOME').map((r) => ({ ...r, amount: round2(r.credit - r.debit) }));
  const expense = tb.rows.filter((r) => r.type === 'EXPENSE').map((r) => ({ ...r, amount: round2(r.debit - r.credit) }));
  const totalIncome = round2(income.reduce((s, r) => s + r.amount, 0));
  const totalExpense = round2(expense.reduce((s, r) => s + r.amount, 0));
  ok(res, { income, expense, totalIncome, totalExpense, netProfit: round2(totalIncome - totalExpense) });
}));

router.get('/reports/balance-sheet', authenticate, requirePermission('accounts.read', 'reports.read'), asyncHandler(async (req, res) => {
  const tb = await trialBalance({ to: req.query.to });
  const assets = tb.rows.filter((r) => r.type === 'ASSET').map((r) => ({ ...r, amount: round2(r.debit - r.credit) }));
  const liabilities = tb.rows.filter((r) => r.type === 'LIABILITY').map((r) => ({ ...r, amount: round2(r.credit - r.debit) }));
  const equity = tb.rows.filter((r) => r.type === 'EQUITY').map((r) => ({ ...r, amount: round2(r.credit - r.debit) }));
  const income = round2(tb.rows.filter((r) => r.type === 'INCOME').reduce((s, r) => s + (r.credit - r.debit), 0));
  const expense = round2(tb.rows.filter((r) => r.type === 'EXPENSE').reduce((s, r) => s + (r.debit - r.credit), 0));
  const retained = round2(income - expense);
  const totalAssets = round2(assets.reduce((s, r) => s + r.amount, 0));
  const totalLiabEq = round2(liabilities.reduce((s, r) => s + r.amount, 0) + equity.reduce((s, r) => s + r.amount, 0) + retained);
  ok(res, { asOn: req.query.to || null, assets, liabilities, equity, retainedEarnings: retained, totalAssets, totalLiabilitiesAndEquity: totalLiabEq, balanced: totalAssets === totalLiabEq });
}));

const agingBuckets = (docs, dateField) => {
  const buckets = { current: 0, d30: 0, d60: 0, d90: 0, d90plus: 0 };
  const rows = docs.map((d) => {
    const days = dayjs().diff(dayjs(d.dueDate || d[dateField]), 'day');
    const bucket = days <= 0 ? 'current' : days <= 30 ? 'd30' : days <= 60 ? 'd60' : days <= 90 ? 'd90' : 'd90plus';
    buckets[bucket] = round2(buckets[bucket] + d.outstanding);
    return { number: d.number, party: d.party, date: d[dateField], dueDate: d.dueDate, outstanding: d.outstanding, daysOverdue: Math.max(0, days), bucket };
  });
  return { rows, buckets, total: round2(Object.values(buckets).reduce((s, v) => s + v, 0)) };
};

/* The control account's balance in the ledger (debit − credit), so an ageing report can be tied to it. */
async function controlBalance(code) {
  const account = await Account.findOne({ code }).select('_id code name').lean();
  if (!account) return null;
  const [r] = await JournalEntry.aggregate([
    { $match: { status: 'POSTED', 'lines.account': account._id } },
    { $unwind: '$lines' },
    { $match: { 'lines.account': account._id } },
    { $group: { _id: null, debit: { $sum: '$lines.debit' }, credit: { $sum: '$lines.credit' } } }
  ]);
  return { code: account.code, name: account.name, debitLessCredit: round2((r?.debit || 0) - (r?.credit || 0)) };
}

/*
 * Ageing = open invoices / bills by due date, plus money not yet applied, tied to the
 * control account (1200 receivables / 2000 payables). `difference` is what the ledger
 * holds that these documents do not explain (opening balances, manual journals) — 0
 * when the books and the documents agree.
 */
router.get('/reports/receivable-aging', authenticate, requirePermission('accounts.read', 'reports.read'), asyncHandler(async (req, res) => {
  const invoices = await SalesInvoice.find({ status: { $in: ['POSTED', 'PARTIAL'] }, outstanding: { $gt: 0 } }).populate('customer', 'code name').lean();
  const aging = agingBuckets(invoices.map((i) => ({ ...i, party: i.customer })), 'date');
  const receipts = await CustomerReceipt.find({ status: 'POSTED' }).populate('customer', 'code name').sort({ date: 1 }).lean();
  const unapplied = receipts.map((r) => ({ number: r.number, party: r.customer, date: r.date, purpose: r.purpose, salesOrderNumber: r.salesOrderNumber || null, quotationNumber: r.quotationNumber || null, held: r.advanceAccount ? 'ADVANCES' : 'RECEIVABLE', unapplied: unappliedOf(r) })).filter((r) => r.unapplied > 0.005);
  /* Older receipts left their unapplied part in receivables (1200): it nets against the invoices. */
  const advances = unapplied.filter((r) => r.held === 'RECEIVABLE');
  const advancesTotal = round2(advances.reduce((t, r) => t + r.unapplied, 0));
  const ledger = await controlBalance('1200');
  const { net, difference } = tieOut({ openTotal: aging.total, unapplied: advancesTotal, ledgerBalance: ledger ? ledger.debitLessCredit : null });
  /* Receipts against quotations wait in 2600 Advances from customers — a liability, shown beside
     the receivables (not deducted from them) and tied to its own account. */
  const held = unapplied.filter((r) => r.held === 'ADVANCES');
  const heldTotal = round2(held.reduce((t, r) => t + r.unapplied, 0));
  const advLedger = await controlBalance('2600');
  const advBalance = advLedger ? round2(-advLedger.debitLessCredit) : null;
  ok(res, {
    ...aging, advances: { rows: advances, total: advancesTotal }, net, ledger: ledger && { code: ledger.code, name: ledger.name, balance: ledger.debitLessCredit }, difference,
    customerAdvances: { rows: held, total: heldTotal, ledger: advLedger && { code: advLedger.code, name: advLedger.name, balance: advBalance }, difference: advBalance == null ? null : round2(advBalance - heldTotal) },
  });
}));

router.get('/reports/payable-aging', authenticate, requirePermission('accounts.read', 'reports.read'), asyncHandler(async (req, res) => {
  const bills = await VendorBill.find({ status: { $in: ['POSTED', 'PARTIAL'] }, outstanding: { $gt: 0 } }).populate('supplier', 'code name').lean();
  const aging = agingBuckets(bills.map((b) => ({ ...b, party: b.supplier })), 'date');
  const payments = await SupplierPayment.find({ status: 'POSTED' }).populate('supplier', 'code name').sort({ date: 1 }).lean();
  const advances = payments.map((p) => ({ number: p.number, party: p.supplier, date: p.date, unapplied: unappliedOf(p) })).filter((p) => p.unapplied > 0.005);
  const advancesTotal = round2(advances.reduce((t, p) => t + p.unapplied, 0));
  const ledger = await controlBalance('2000');
  const owed = ledger ? round2(-ledger.debitLessCredit) : null;
  const { net, difference } = tieOut({ openTotal: aging.total, unapplied: advancesTotal, ledgerBalance: owed });
  ok(res, { ...aging, advances: { rows: advances, total: advancesTotal }, net, ledger: ledger && { code: ledger.code, name: ledger.name, balance: owed }, difference });
}));

router.get('/reports/day-book', authenticate, requirePermission('accounts.read', 'reports.read'), asyncHandler(async (req, res) => {
  const date = req.query.date ? dayjs(req.query.date) : dayjs();
  const rows = await JournalEntry.find({
    status: 'POSTED',
    date: { $gte: date.startOf('day').toDate(), $lte: date.endOf('day').toDate() }
  }).populate('lines.account', 'code name').lean();
  ok(res, rows, { date: date.format('YYYY-MM-DD'), count: rows.length });
}));

router.get('/reports/ledger/:accountId', authenticate, requirePermission('accounts.read', 'reports.read'), asyncHandler(async (req, res) => {
  const account = await Account.findById(req.params.accountId).lean();
  if (!account) throw notFound('Account not found');
  const entries = await JournalEntry.find({ status: 'POSTED', 'lines.account': account._id }).sort({ date: 1 }).lean();
  let running = account.openingBalance || 0;
  const rows = [];
  for (const je of entries) {
    for (const l of je.lines.filter((x) => String(x.account) === String(account._id))) {
      const natural = ['ASSET', 'EXPENSE'].includes(account.type) ? 1 : -1;
      running = round2(running + natural * ((l.debit || 0) - (l.credit || 0)));
      rows.push({ date: je.date, number: je.number, type: je.type, narration: l.narration || je.narration, debit: l.debit, credit: l.credit, balance: running });
    }
  }
  ok(res, { account: { id: account._id, code: account.code, name: account.name, type: account.type }, rows, closingBalance: running });
}));

/*
 * One party's account, with a running balance — the statement an accountant sends a customer for
 * confirmation. Read only (services/partyLedger.js).
 *   GET /party-balances/:partyType            ?search=   every customer / supplier with a balance
 *   GET /party-ledger/:partyType/:partyId     ?from=&to=  that party's entries, and the tie-out
 */
const partyKind = (req) => {
  const t = String(req.params.partyType || '').toLowerCase();
  if (t === 'customer' || t === 'customers') return 'Customer';
  if (t === 'supplier' || t === 'suppliers') return 'Supplier';
  throw notFound('Ask for customers or suppliers.');
};
/*
 * Who may read whose account. What a party owes is Accounts' business, and the desk that deals
 * with that party: Sales for a customer, Purchase for a supplier.
 *
 * It asks for a desk, not for read access. `sales.read` and `purchase.read` are deliberately held
 * across the plant — the store, the floor and dispatch read the orders they work on — so reading
 * an order must not carry with it the right to read what the customer owes. The test is the same
 * one the payment follow-up desk uses: someone who raises, changes or approves that party's
 * documents works there.
 */
const DESK = {
  Customer: { keys: ['sales.create', 'sales.update', 'sales.approve'], who: 'Sales' },
  Supplier: { keys: ['purchase.create', 'purchase.update', 'purchase.approve'], who: 'Purchase' },
};
const partySide = (req, res, next) => {
  const kind = partyKind(req);
  const p = req.user?.permissionSet;
  if (['accounts.read', ...DESK[kind].keys].some((k) => p?.has?.(k))) return next();
  return next(forbidden(`A ${kind.toLowerCase()}'s ledger is for Accounts and ${DESK[kind].who}.`));
};
router.get('/party-balances/:partyType', authenticate, partySide, asyncHandler(async (req, res) => {
  const { partyBalances } = await import('../../services/partyLedger.js');
  ok(res, await partyBalances({ partyType: partyKind(req), search: req.query.search, limit: req.query.limit, page: req.query.page }));
}));
router.get('/party-ledger/:partyType/:partyId', authenticate, partySide, asyncHandler(async (req, res) => {
  const { partyLedger } = await import('../../services/partyLedger.js');
  ok(res, await partyLedger({ partyType: partyKind(req), partyId: req.params.partyId, from: req.query.from, to: req.query.to }));
}));

// Same authenticated desk and scope as the ledger; server recomputes all rows at export time.
router.get('/party-ledger/:partyType/:partyId/pdf', authenticate, partySide, asyncHandler(async(req,res)=>{
  if(!req.user?.permissionSet?.has?.('accounts.read'))throw forbidden('Accounts access is required to export statements.');
  const {partyLedger}=await import('../../services/partyLedger.js');
  const L=await partyLedger({partyType:partyKind(req),partyId:req.params.partyId,from:req.query.from,to:req.query.to});
  const draft=req.query.draft==='1';
  if(!draft&&!L.scope.exportReady)throw conflict('Statement requires reconciliation. Download an internal draft or ask Accounts to review.');
  const {renderPartyStatement}=await import('../../services/pdf/partyStatement.js');
  const {buffer,filename}=await renderPartyStatement(L,{draft});
  res.set('Cache-Control','private, no-store').set('Content-Type','application/pdf').set('Content-Disposition',`attachment; filename="${filename}"`).send(buffer);
}));

router.get('/outstanding/customers', authenticate, requirePermission('accounts.read', 'sales.read'), asyncHandler(async (req, res) =>
  ok(res, await Customer.find({ outstanding: { $ne: 0 } }).select('code name outstanding creditLimit creditHold').sort({ outstanding: -1 }).lean())));

router.get('/outstanding/suppliers', authenticate, requirePermission('accounts.read', 'purchase.read'), asyncHandler(async (req, res) =>
  ok(res, await Supplier.find({ outstanding: { $ne: 0 } }).select('code name outstanding').sort({ outstanding: -1 }).lean())));

export default router;
