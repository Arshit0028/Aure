import { r2, pct, kpi, drill, notice, previous, delta, fold, find, agg, series, S } from './kit.js';
import { invoices, receipts, vendorBills, supplierPayments, journals, accounts, expenses, AGE_BUCKETS } from './drills.js';
import { countOf, sumOf, sample, approvalsFor, pendingApprovals } from './common.js';
import { ageing } from './sales.js';

/**
 * Finance and Expenses, read from the posted ledger (journal entries) and the documents behind it.
 * Income and expense are the net of posted journal lines on INCOME / EXPENSE accounts; cash is the
 * balance of the bank and cash accounts (Finance › Chart of accounts › "Cash or bank account").
 */

const FIN = ['accounts.read'];
const step = (key, label, count, d, { value = null, hint = null } = {}) => ({ key, label, count, value, tone: count || value ? null : 'muted', hint, drill: d });
const TZ = 'Asia/Kolkata';

const accountsOf = async (q) => find('Account', { isGroup: { $ne: true }, ...q }, { select: 'code name type', sort: { code: 1 }, limit: 500 });
async function moneyIds() { const { moneyAccounts } = await import('../moneyAccounts.js'); return (await moneyAccounts()).map((a) => a._id); }

/** Net of posted journal lines on these accounts in [from, to): debit − credit. */
async function ledgerNet(ids, from, to) {
  if (!ids.length) return { dr: 0, cr: 0, net: 0 };
  const date = { ...(from ? { $gte: from } : {}), ...(to ? { $lt: to } : {}) };
  const [r] = await agg('JournalEntry', [{ $match: { status: 'POSTED', 'lines.account': { $in: ids }, ...(from || to ? { date } : {}) } }, { $unwind: '$lines' }, { $match: { 'lines.account': { $in: ids } } },
    { $group: { _id: null, dr: { $sum: { $ifNull: ['$lines.debit', 0] } }, cr: { $sum: { $ifNull: ['$lines.credit', 0] } } } }]);
  return { dr: r2(r?.dr), cr: r2(r?.cr), net: r2((r?.dr || 0) - (r?.cr || 0)) };
}
/** Per account in [from, to): [{ id, dr, cr }]. */
async function ledgerByAccount(ids, from, to) {
  if (!ids.length) return [];
  return agg('JournalEntry', [{ $match: { status: 'POSTED', 'lines.account': { $in: ids }, date: { $gte: from, $lt: to } } }, { $unwind: '$lines' }, { $match: { 'lines.account': { $in: ids } } },
    { $group: { _id: '$lines.account', dr: { $sum: { $ifNull: ['$lines.debit', 0] } }, cr: { $sum: { $ifNull: ['$lines.credit', 0] } } } }]);
}
/** Monthly net (IST) on these accounts: sign 1 = debit − credit, −1 = credit − debit. */
async function ledgerMonthly(ctx, ids, sign = 1) {
  if (!ids.length) return new Map();
  const rows = await agg('JournalEntry', [{ $match: { status: 'POSTED', 'lines.account': { $in: ids }, date: { $gte: ctx.period.trendFrom, $lt: ctx.period.to } } }, { $unwind: '$lines' }, { $match: { 'lines.account': { $in: ids } } },
    { $group: { _id: { $dateToString: { date: '$date', format: '%Y-%m', timezone: TZ } }, dr: { $sum: { $ifNull: ['$lines.debit', 0] } }, cr: { $sum: { $ifNull: ['$lines.credit', 0] } } } }]);
  return new Map(rows.map((r) => [r._id, r2(sign * ((r.dr || 0) - (r.cr || 0)))]));
}

async function payableAgeing(ctx) {
  const items = await Promise.all(AGE_BUCKETS.map(async (b) => {
    const s = await sumOf(ctx, vendorBills, { view: 'outstanding', bucket: b.key }, '$outstanding');
    return { key: b.key, label: b.label, value: s.value, count: s.count, drill: drill('bills', { view: 'outstanding', bucket: b.key }) };
  }));
  return { key: 'payAgeing', title: 'Payables ageing', hint: 'Outstanding on posted vendor bills by days past the due date.', format: 'money', kind: 'bars', items };
}

/** Cost-centre budgets against the expense booked to them in the period. */
async function budgets(ctx) {
  const centres = await find('CostCenter', { isActive: { $ne: false } }, { select: 'code name budget', sort: { code: 1 }, limit: 100 });
  if (!centres.some((c) => Number(c.budget) > 0)) return null;
  const exp = (await accountsOf({ type: 'EXPENSE' })).map((a) => a._id);
  const rows = await agg('JournalEntry', [{ $match: { status: 'POSTED', date: { $gte: ctx.period.from, $lt: ctx.period.to } } }, { $unwind: '$lines' }, { $match: { 'lines.account': { $in: exp }, 'lines.costCenter': { $ne: null } } },
    { $group: { _id: '$lines.costCenter', v: { $sum: { $subtract: [{ $ifNull: ['$lines.debit', 0] }, { $ifNull: ['$lines.credit', 0] }] } } } }]);
  const by = new Map(rows.map((r) => [S(r._id), r2(r.v)]));
  return { title: 'Cost-centre budget vs actual', hint: 'Budget as set on each cost centre; actual = expense booked to it in the period.', format: 'money', planLabel: 'Budget', actualLabel: 'Actual',
    rows: centres.map((c) => ({ key: S(c._id), label: c.name || c.code, plan: r2(c.budget || 0), actual: by.get(S(c._id)) || 0, drill: drill('journals', { view: 'all', kind: 'EXPENSE' }) })) };
}

/* ======================================================================= Finance */

const finance = {
  id: 'finance', title: 'Finance', subtitle: 'Revenue, profit, cash, receivables, payables and GST', group: 'Finance', icon: 'Landmark',
  perms: FIN, filters: [],
  drills: { invoices, receipts, bills: vendorBills, payments: supplierPayments, journals, accounts, approvals: approvalsFor(['VendorBill', 'SupplierPayment', 'Expense', 'JournalEntry', 'SalesInvoice', 'CustomerReceipt'], FIN) },
  async build(ctx) {
    const prev = previous(ctx);
    const [inc, exp, money, gstOut, gstIn] = await Promise.all([
      accountsOf({ type: 'INCOME' }).then((a) => a.map((x) => x._id)), accountsOf({ type: 'EXPENSE' }).then((a) => a.map((x) => x._id)), moneyIds(),
      accountsOf({ taxTag: 'GST_OUTPUT' }).then((a) => a.map((x) => x._id)), accountsOf({ taxTag: 'GST_INPUT' }).then((a) => a.map((x) => x._id)),
    ]);
    const P = ctx.period;
    /* The sections are independent, so they are started together and read as they
       arrive: the screen waits for the slowest, not for the sum of all of them. */
    const p_kpis = ctx.safe('kpis', async () => {
      const [i, iP, e, eP, cashNow, cashMove, rec, recOver, pay, payOver, out, inp] = await Promise.all([
        ledgerNet(inc, P.from, P.to), ledgerNet(inc, prev.period.from, prev.period.to), ledgerNet(exp, P.from, P.to), ledgerNet(exp, prev.period.from, prev.period.to),
        ledgerNet(money), ledgerNet(money, P.from, P.to),
        sumOf(ctx, invoices, { view: 'outstanding' }, '$outstanding'), sumOf(ctx, invoices, { view: 'overdue' }, '$outstanding'),
        sumOf(ctx, vendorBills, { view: 'outstanding' }, '$outstanding'), sumOf(ctx, vendorBills, { view: 'overdue' }, '$outstanding'),
        ledgerNet(gstOut, P.from, P.to), ledgerNet(gstIn, P.from, P.to),
      ]);
      const income = -i.net; const incomeP = -iP.net; const expense = e.net; const profit = r2(income - expense); const profitP = r2(incomeP - eP.net);
      const gst = r2(-out.net - inp.net);
      return [
        kpi('income', 'Income', r2(income), { format: 'money', sub: 'income accounts, posted', delta: delta(ctx, income, incomeP), drill: drill('accounts', { view: 'all', type: 'INCOME' }), hint: 'Net credit on income accounts (sales, scrap, other income) in the period.' }),
        kpi('expense', 'Expenses', r2(expense), { format: 'money', sub: 'expense accounts, posted', delta: delta(ctx, expense, eP.net, 'down'), drill: drill('accounts', { view: 'all', type: 'EXPENSE' }) }),
        kpi('profit', 'Net profit', profit, { format: 'money', sub: income ? `${pct(profit, income)}% of income` : 'no income in the period', tone: profit >= 0 ? 'good' : 'alert', delta: delta(ctx, profit, profitP), drill: drill('journals', { view: 'all', kind: 'EXPENSE' }), hint: 'Income less expenses booked in the ledger. Inventory not yet consumed is not an expense.' }),
        kpi('cash', 'Cash and bank', cashNow.net, { format: 'money', sub: `${cashMove.net >= 0 ? '+' : '−'}${fmt(Math.abs(cashMove.net))} in the period`, drill: drill('accounts', { view: 'bank' }) }),
        kpi('receivable', 'Receivables', rec.value, { format: 'money', sub: `${fmt(recOver.value)} overdue`, tone: recOver.value ? 'warn' : 'good', drill: drill('invoices', { view: 'outstanding' }) }),
        kpi('payable', 'Payables', pay.value, { format: 'money', sub: `${fmt(payOver.value)} overdue`, tone: payOver.value ? 'warn' : 'good', drill: drill('bills', { view: 'outstanding' }) }),
        kpi('cashflow', 'Net cash flow', cashMove.net, { format: 'money', sub: `in ${fmt(cashMove.dr)} · out ${fmt(cashMove.cr)}`, tone: cashMove.net >= 0 ? 'good' : 'warn', drill: drill('accounts', { view: 'bank' }), hint: 'Money in less money out through the bank and cash accounts in the period.' }),
        kpi('gst', 'Net GST payable', gst, { format: 'money', sub: `output ${fmt(-out.net)} · input ${fmt(inp.net)}`, drill: drill('accounts', { view: 'all', code: '2200' }), hint: 'Output tax charged less input tax credit booked in the period.' }),
      ];
    });
    const p_flow = ctx.safe('flow', async () => {
      const [inv, coll, paid, billed, rec, pay] = await Promise.all([
        sumOf(ctx, invoices, { view: 'all' }, '$grandTotal'), sumOf(ctx, receipts, { view: 'all' }, '$amount'), sumOf(ctx, supplierPayments, { view: 'all' }, '$amount'),
        sumOf(ctx, vendorBills, { view: 'all' }, '$grandTotal'), sumOf(ctx, invoices, { view: 'outstanding' }, '$outstanding'), sumOf(ctx, vendorBills, { view: 'outstanding' }, '$outstanding'),
      ]);
      return { title: 'Money flow', hint: 'Invoiced, collected, billed and paid in the period; owed both ways now.', valueFormat: 'money', steps: [
        step('invoiced', 'Invoiced', inv.count, drill('invoices', { view: 'all' }), { value: inv.value }),
        step('receivable', 'Receivable', rec.count, drill('invoices', { view: 'outstanding' }), { value: rec.value }),
        step('collected', 'Collected', coll.count, drill('receipts', { view: 'all' }), { value: coll.value }),
        step('billed', 'Vendor bills', billed.count, drill('bills', { view: 'all' }), { value: billed.value }),
        step('payable', 'Payable', pay.count, drill('bills', { view: 'outstanding' }), { value: pay.value }),
        step('paid', 'Paid', paid.count, drill('payments', { view: 'all' }), { value: paid.value }),
      ] };
    });
    const p_trend = ctx.safe('trend', async () => {
      const [mi, me, mIn, mOut] = await Promise.all([ledgerMonthly(ctx, inc, -1), ledgerMonthly(ctx, exp, 1),
        (async () => { const rows = await agg('JournalEntry', [{ $match: { status: 'POSTED', 'lines.account': { $in: money }, date: { $gte: P.trendFrom, $lt: P.to } } }, { $unwind: '$lines' }, { $match: { 'lines.account': { $in: money } } }, { $group: { _id: { $dateToString: { date: '$date', format: '%Y-%m', timezone: TZ } }, v: { $sum: '$lines.debit' } } }]); return new Map(rows.map((r) => [r._id, r2(r.v)])); })(),
        (async () => { const rows = await agg('JournalEntry', [{ $match: { status: 'POSTED', 'lines.account': { $in: money }, date: { $gte: P.trendFrom, $lt: P.to } } }, { $unwind: '$lines' }, { $match: { 'lines.account': { $in: money } } }, { $group: { _id: { $dateToString: { date: '$date', format: '%Y-%m', timezone: TZ } }, v: { $sum: '$lines.credit' } } }]); return new Map(rows.map((r) => [r._id, r2(r.v)])); })(),
      ]);
      return { title: 'Income, expenses and cash each month', format: 'money', hint: 'From posted journal entries.',
        series: [
          { key: 'income', label: 'Income', drill: drill('journals', { view: 'all', kind: 'INCOME' }) }, { key: 'expense', label: 'Expenses', drill: drill('journals', { view: 'all', kind: 'EXPENSE' }) },
          { key: 'cashIn', label: 'Cash in', drill: drill('receipts', { view: 'all' }) }, { key: 'cashOut', label: 'Cash out', drill: drill('payments', { view: 'all' }) },
        ],
        points: series(P.months, { income: mi, expense: me, cashIn: mIn, cashOut: mOut }) };
    });
    const p_planActual = ctx.safe('budgets', () => budgets(ctx));
    const p_breakdowns = Promise.all([
      ctx.safe('recAgeing', () => ageing(ctx)),
      ctx.safe('payAgeing', () => payableAgeing(ctx)),
      ctx.safe('expense', () => expenseByAccount(ctx, exp)),
      ctx.safe('gst', async () => {
        const [o, i] = await Promise.all([
          agg('SalesInvoice', [{ $match: { status: 'POSTED', date: { $gte: P.from, $lt: P.to } } }, { $group: { _id: null, c: { $sum: '$cgstTotal' }, s: { $sum: '$sgstTotal' }, g: { $sum: '$igstTotal' } } }]),
          agg('VendorBill', [{ $match: { status: { $in: ['POSTED', 'PARTIAL', 'CLOSED'] }, date: { $gte: P.from, $lt: P.to } } }, { $group: { _id: null, c: { $sum: '$cgstTotal' }, s: { $sum: '$sgstTotal' }, g: { $sum: '$igstTotal' } } }]),
        ]);
        const O = o[0] || {}; const I = i[0] || {};
        return { key: 'gst', title: 'GST: output on invoices vs input on bills', hint: 'Tax on posted invoices and vendor bills dated in the period.', format: 'money', kind: 'bars', items: [
          { key: 'oc', label: 'Output CGST', value: r2(O.c), drill: drill('invoices', { view: 'all' }) }, { key: 'os', label: 'Output SGST', value: r2(O.s), drill: drill('invoices', { view: 'all' }) }, { key: 'og', label: 'Output IGST', value: r2(O.g), drill: drill('invoices', { view: 'all' }) },
          { key: 'ic', label: 'Input CGST', value: r2(I.c), drill: drill('bills', { view: 'all' }) }, { key: 'is', label: 'Input SGST', value: r2(I.s), drill: drill('bills', { view: 'all' }) }, { key: 'ig', label: 'Input IGST', value: r2(I.g), drill: drill('bills', { view: 'all' }) },
        ] };
      }),
    ]).then((xs) => xs.filter(Boolean));
    const p_lists = Promise.all([
      ctx.safe('approvals', () => pendingApprovals(ctx, 'approvals', finance.drills.approvals)),
      ctx.safe('overdue', () => sample(ctx, 'invoices', invoices, { view: 'overdue', title: 'Delayed: overdue receivables', columns: ['number', 'party', 'due', 'outstanding', 'overdue'], sort: { dueDate: 1 }, empty: 'No invoice is overdue.' })),
      ctx.safe('recent', () => sample(ctx, 'journals', journals, { view: 'all', title: 'Recent journal entries', columns: ['number', 'date', 'type', 'narration', 'amount'], sort: { date: -1 } })),
      ctx.safe('critical', () => sample(ctx, 'bills', vendorBills, { view: 'overdue', title: 'Critical: vendor bills overdue', kind: 'alerts', columns: ['number', 'party', 'due', 'outstanding', 'overdue'], sort: { dueDate: 1 }, empty: 'No vendor bill is overdue.' })),
    ]).then((xs) => xs.filter(Boolean));
    const [kpis, flow, trend, planActual, breakdowns, lists] = await Promise.all([p_kpis, p_flow, p_trend, p_planActual, p_breakdowns, p_lists]);
    const attention = await ctx.safe('attention', async () => {
      const [_c0, _c1, _c2, _c3, _c4] = await Promise.all([
        countOf(ctx, invoices, { view: 'overdue' }),
        countOf(ctx, vendorBills, { view: 'overdue' }),
        countOf(ctx, vendorBills, { view: 'dueSoon' }),
        countOf(ctx, vendorBills, { view: 'draft' }),
        countOf(ctx, supplierPayments, { view: 'pending' }),
      ]);
      return [
      notice('approvals waiting on you', { tone: 'warn', count: lists.find((l) => l.key === 'approvals')?.mine || 0, drill: drill('approvals', { view: 'mine' }) }),
      notice('customer invoices overdue', { tone: 'alert', count: _c0, drill: drill('invoices', { view: 'overdue' }) }),
      notice('vendor bills overdue', { tone: 'alert', count: _c1, drill: drill('bills', { view: 'overdue' }) }),
      notice('vendor bills due within 7 days', { tone: 'warn', count: _c2, drill: drill('bills', { view: 'dueSoon' }) }),
      notice('vendor bills not yet posted', { tone: 'info', count: _c3, drill: drill('bills', { view: 'draft' }) }),
      notice('vendor payments not yet posted', { tone: 'info', count: _c4, drill: drill('payments', { view: 'pending' }) }),
    ];
    });
    const notes = planActual ? [] : ['No cost-centre budgets are set (Finance › Cost centres), so there is no budget to compare actual spend against.'];
    return { kpis, flow, trend, planActual, breakdowns, lists, attention, notes };
  },
};

/** Expense booked in the period by ledger account. */
async function expenseByAccount(ctx, exp) {
  const rows = await ledgerByAccount(exp, ctx.period.from, ctx.period.to);
  const names = new Map((await accountsOf({ _id: { $in: rows.map((r) => r._id) } })).map((a) => [S(a._id), `${a.code} ${a.name}`]));
  return { key: 'expense', title: 'Expenses by account', hint: 'Net debit on expense accounts in the period.', format: 'money', kind: 'donut',
    items: fold(rows.map((r) => ({ key: S(r._id), label: names.get(S(r._id)) || 'Account', value: r2((r.dr || 0) - (r.cr || 0)), drill: drill('journals', { view: 'all', account: S(r._id) }) })).filter((x) => x.value > 0).sort((a, b) => b.value - a.value), 7) };
}

/* ======================================================================= Expenses */

const MATERIAL = ['5000'];
const LABOUR = ['5100'];
const expensesDash = {
  id: 'expenses', title: 'Expenses', subtitle: 'Where the money goes: materials, labour and overheads', group: 'Finance', icon: 'Receipt',
  perms: FIN, filters: [],
  drills: { journals, accounts, expenses, approvals: approvalsFor(['Expense'], FIN) },
  async build(ctx) {
    const prev = previous(ctx);
    const P = ctx.period;
    const all = await accountsOf({ type: 'EXPENSE' });
    const ids = all.map((a) => a._id);
    const pick = (codes) => all.filter((a) => codes.includes(a.code)).map((a) => a._id);
    const mat = pick(MATERIAL); const lab = pick(LABOUR); const over = all.filter((a) => !MATERIAL.includes(a.code) && !LABOUR.includes(a.code)).map((a) => a._id);
    const inc = (await accountsOf({ type: 'INCOME' })).map((a) => a._id);
    /* The sections are independent, so they are started together and read as they
       arrive: the screen waits for the slowest, not for the sum of all of them. */
    const p_kpis = ctx.safe('kpis', async () => {
      const [t, tP, m, l, o, i, v, pend] = await Promise.all([
        ledgerNet(ids, P.from, P.to), ledgerNet(ids, prev.period.from, prev.period.to), ledgerNet(mat, P.from, P.to), ledgerNet(lab, P.from, P.to), ledgerNet(over, P.from, P.to),
        ledgerNet(inc, P.from, P.to), sumOf(ctx, expenses, { view: 'all' }, '$amount'), countOf(ctx, expenses, { view: 'pending' }),
      ]);
      const income = -i.net;
      return [
        kpi('total', 'Total expenses', t.net, { format: 'money', delta: delta(ctx, t.net, tP.net, 'down'), drill: drill('accounts', { view: 'all', type: 'EXPENSE' }) }),
        kpi('ratio', 'Expenses to income', pct(t.net, income), { format: 'pct', sub: income ? `against ${fmt(income)} income` : 'no income in the period', tone: income ? (t.net <= income ? 'good' : 'alert') : null, drill: drill('accounts', { view: 'all', type: 'INCOME' }) }),
        kpi('materials', 'Materials consumed', m.net, { format: 'money', sub: t.net ? `${pct(m.net, t.net)}% of expenses` : null, drill: drill('journals', { view: 'all', kind: 'EXPENSE', ...(mat[0] ? { account: S(mat[0]) } : {}) }) }),
        kpi('labour', 'Direct labour', l.net, { format: 'money', sub: t.net ? `${pct(l.net, t.net)}% of expenses` : null, drill: lab[0] ? drill('journals', { view: 'all', account: S(lab[0]) }) : null }),
        kpi('overheads', 'Overheads', o.net, { format: 'money', sub: 'factory, maintenance, freight, admin, power, rent, bank, depreciation', drill: drill('journals', { view: 'all', kind: 'EXPENSE' }) }),
        kpi('vouchers', 'Expense vouchers', v.value, { format: 'money', sub: `${v.count} vouchers`, drill: drill('expenses', { view: 'all' }) }),
        kpi('pending', 'Vouchers to post', pend, { tone: pend ? 'warn' : null, drill: drill('expenses', { view: 'pending' }) }),
      ];
    });
    const p_trend = ctx.safe('trend', async () => {
      const [mm, ml, mo] = await Promise.all([ledgerMonthly(ctx, mat), ledgerMonthly(ctx, lab), ledgerMonthly(ctx, over)]);
      return { title: 'Expenses each month', format: 'money', hint: 'Net debit on expense accounts, from posted journal entries.',
        series: [
          { key: 'materials', label: 'Materials', drill: mat[0] ? drill('journals', { view: 'all', account: S(mat[0]) }) : null },
          { key: 'labour', label: 'Labour', drill: lab[0] ? drill('journals', { view: 'all', account: S(lab[0]) }) : null },
          { key: 'overheads', label: 'Overheads', drill: drill('journals', { view: 'all', kind: 'EXPENSE' }) },
        ],
        points: series(P.months, { materials: mm, labour: ml, overheads: mo }) };
    });
    const p_planActual = ctx.safe('budgets', () => budgets(ctx));
    const p_breakdowns = Promise.all([
      ctx.safe('account', () => expenseByAccount(ctx, ids)),
      ctx.safe('centre', async () => {
        const rows = await agg('JournalEntry', [{ $match: { status: 'POSTED', date: { $gte: P.from, $lt: P.to } } }, { $unwind: '$lines' }, { $match: { 'lines.account': { $in: ids } } },
          { $group: { _id: '$lines.costCenter', v: { $sum: { $subtract: [{ $ifNull: ['$lines.debit', 0] }, { $ifNull: ['$lines.credit', 0] }] } } } }, { $sort: { v: -1 } }]);
        const names = new Map((rows.length ? await find('CostCenter', { _id: { $in: rows.map((r) => r._id).filter(Boolean) } }, { select: 'name code', limit: 100 }) : []).map((c) => [S(c._id), c.name || c.code]));
        return { key: 'centre', title: 'Expenses by cost centre', format: 'money', kind: 'bars', items: fold(rows.map((r) => ({ key: S(r._id) || 'NONE', label: names.get(S(r._id)) || 'No cost centre', value: r2(r.v) })).filter((x) => x.value > 0), 8), drill: drill('journals', { view: 'all', kind: 'EXPENSE' }) };
      }),
      ctx.safe('category', async () => {
        const rows = await agg('Expense', [{ $match: await expenses.match(ctx, { view: 'all' }) }, { $group: { _id: '$category', v: { $sum: '$amount' }, n: { $sum: 1 } } }, { $sort: { v: -1 } }]);
        if (!rows.length) return null;
        return { key: 'category', title: 'Expense vouchers by category', format: 'money', kind: 'bars', items: fold(rows.map((r) => ({ key: String(r._id || 'NONE'), label: r._id || 'No category', value: r2(r.v), count: r.n, drill: r._id ? drill('expenses', { view: 'all', category: r._id }) : null })), 8) };
      }),
    ]).then((xs) => xs.filter(Boolean));
    const p_lists = Promise.all([
      ctx.safe('approvals', () => pendingApprovals(ctx, 'approvals', expensesDash.drills.approvals)),
      ctx.safe('pending', () => sample(ctx, 'expenses', expenses, { view: 'pending', title: 'Delayed: expense vouchers not yet posted', columns: ['number', 'date', 'category', 'party', 'amount', 'status'], sort: { date: 1 }, empty: 'Every expense voucher is posted.' })),
      ctx.safe('recent', () => sample(ctx, 'journals', journals, { view: 'all', params: { kind: 'EXPENSE' }, title: 'Recent expense entries', columns: ['number', 'date', 'type', 'narration', 'amount'], sort: { date: -1 } })),
      ctx.safe('largest', () => sample(ctx, 'journals', journals, { view: 'all', params: { kind: 'EXPENSE' }, title: 'Largest expense entries in the period', kind: 'alerts', columns: ['number', 'date', 'narration', 'amount'], sort: { totalDebit: -1 } })),
    ]).then((xs) => xs.filter(Boolean));
    const [kpis, trend, planActual, breakdowns, lists] = await Promise.all([p_kpis, p_trend, p_planActual, p_breakdowns, p_lists]);
    const attention = await ctx.safe('attention', async () => {
      const [_c0] = await Promise.all([
        countOf(ctx, expenses, { view: 'pending' }),
      ]);
      return [
      notice('approvals waiting on you', { tone: 'warn', count: lists.find((l) => l.key === 'approvals')?.mine || 0, drill: drill('approvals', { view: 'mine' }) }),
      notice('expense vouchers not yet posted', { tone: 'warn', count: _c0, drill: drill('expenses', { view: 'pending' }) }),
    ];
    });
    const notes = planActual ? [] : ['No cost-centre budgets are set (Finance › Cost centres), so spend cannot be compared with a budget yet.'];
    if (kpis && !kpis[0]?.value) notes.unshift('No expense was posted to the ledger in this period. Figures here appear as expense entries are posted in Finance.');
    return { kpis, trend, planActual, breakdowns, lists, attention, notes };
  },
};

function fmt(v) {
  const n = Number(v) || 0;
  if (Math.abs(n) >= 1e7) return `₹${Math.round(n / 1e5) / 100} Cr`;
  if (Math.abs(n) >= 1e5) return `₹${Math.round(n / 1e3) / 100} L`;
  return `₹${Math.round(n).toLocaleString('en-IN')}`;
}

export { ledgerNet, moneyIds, accountsOf };
export default [finance, expensesDash];
