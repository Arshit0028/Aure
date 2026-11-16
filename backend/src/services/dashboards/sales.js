import { r2, r1, pct, kpi, drill, notice, previous, delta, words, fold, find, S, isId, oid } from './kit.js';
import {
  leads, followUps, quotations, orders, invoices, receipts, paymentFollowUps, customers as customersDrill, shipments, gatePasses, salesReturns, creditNotes,
  SO_VALUE, OPEN_LEAD, AGE_BUCKETS, SERVICE_REASONS,
} from './drills.js';
import { countOf, sumOf, groupOf, sample, trendOf, approvalsFor, orderBook, onTime, pendingApprovals } from './common.js';

/**
 * Sales: Sales, Leads / CRM, Quotations, Orders, Customers, After-sales service.
 * Values are excluding GST unless a figure says otherwise; days are India time.
 */

const SALES_PERMS = ['sales.read'];
const salesApprovals = approvalsFor(['SalesOrder', 'Quotation', 'ProformaInvoice', 'SalesInvoice'], SALES_PERMS);
const step = (key, label, count, d, { value = null, tone = null, hint = null } = {}) => ({ key, label, count, value, tone: tone || (count ? null : 'muted'), hint, drill: d });
const named = async (model, ids, label = (d) => d.name) => new Map((ids.length ? await find(model, { _id: { $in: ids } }, { select: 'name code sku', limit: 100 }) : []).map((d) => [S(d._id), label(d)]));
const QT_VALUE = { $cond: [{ $gt: ['$taxableValue', 0] }, '$taxableValue', { $ifNull: ['$subTotal', 0] }] };
const INV_VALUE = { $cond: [{ $gt: ['$taxableValue', 0] }, '$taxableValue', { $ifNull: ['$subTotal', 0] }] };

/** The sales half of order-to-cash, open now: what sits at each step. */
async function salesFlow(ctx) {
  const [l, q, d, book, inv, out] = await Promise.all([
    countOf(ctx, leads, { view: 'open' }), countOf(ctx, quotations, { view: 'open' }), countOf(ctx, orders, { view: 'draft' }),
    orderBook(ctx), countOf(ctx, orders, { view: 'toInvoice' }), sumOf(ctx, invoices, { view: 'outstanding' }, '$outstanding'),
  ]);
  const MAKING = 'ENGINEERING,MATERIAL,PRODUCTION,QC';
  const open = book.filter((o) => MAKING.split(',').includes(o.bucket)).length;
  const disp = book.filter((o) => o.bucket === 'READY').length;
  return {
    title: 'Order-to-cash: sales steps', hint: 'Open now at each step. Click a step for its records.',
    steps: [
      step('lead', 'Leads', l, drill('leads', { view: 'open' })),
      step('quote', 'Quotations', q, drill('quotations', { view: 'open' })),
      step('so', 'Orders to confirm', d, drill('orders', { view: 'draft' })),
      step('open', 'In engineering / production', open, drill('orders', { view: 'open', bucket: MAKING })),
      step('dispatch', 'Ready to dispatch', disp, drill('orders', { view: 'open', bucket: 'READY' })),
      step('invoice', 'To invoice', inv, drill('orders', { view: 'toInvoice' })),
      step('payment', 'Payment due', out.count, drill('invoices', { view: 'outstanding' }), { value: out.value }),
    ],
  };
}

/* ======================================================================= Sales */

const sales = {
  id: 'sales', title: 'Sales', subtitle: 'Orders, revenue, collections and the sales pipeline', group: 'Sales & customers', icon: 'TrendingUp',
  perms: SALES_PERMS, filters: ['customer', 'item'],
  drills: { leads, quotations, orders, invoices, receipts, approvals: salesApprovals, shipments },
  async build(ctx) {
    const prev = previous(ctx);
    const p_kpis = ctx.safe('kpis', async () => {
      const [booked, bookedP, rev, revP, coll, collP, out, overdue, won, lost, book, otd] = await Promise.all([
        sumOf(ctx, orders, { view: 'booked' }, SO_VALUE), sumOf(prev, orders, { view: 'booked' }, SO_VALUE),
        sumOf(ctx, invoices, { view: 'all' }, INV_VALUE), sumOf(prev, invoices, { view: 'all' }, INV_VALUE),
        sumOf(ctx, receipts, { view: 'all' }, '$amount'), sumOf(prev, receipts, { view: 'all' }, '$amount'),
        sumOf(ctx, invoices, { view: 'outstanding' }, '$outstanding'), sumOf(ctx, invoices, { view: 'overdue' }, '$outstanding'),
        countOf(ctx, quotations, { view: 'won' }), countOf(ctx, quotations, { view: 'lost' }),
        orderBook(ctx), onTime(ctx),
      ]);
      const live = book.filter((o) => o.pendingValue > 0.005);
      return [
        kpi('booked', 'Orders booked', booked.value, { format: 'money', sub: `${booked.count} orders confirmed`, delta: delta(ctx, booked.value, bookedP.value), drill: drill('orders', { view: 'booked' }), hint: 'Value (excl. GST) of sales orders confirmed in the period.' }),
        kpi('revenue', 'Revenue invoiced', rev.value, { format: 'money', sub: `${rev.count} tax invoices`, delta: delta(ctx, rev.value, revP.value), drill: drill('invoices', { view: 'all' }), hint: 'Taxable value of tax invoices posted in the period.' }),
        kpi('collected', 'Collections', coll.value, { format: 'money', sub: `${coll.count} receipts`, delta: delta(ctx, coll.value, collP.value), drill: drill('receipts', { view: 'all' }), hint: 'Customer receipts posted in the period (advances included).' }),
        kpi('book', 'Order book', r2(live.reduce((t, o) => t + o.pendingValue, 0)), { format: 'money', sub: `${live.length} orders still to invoice`, drill: drill('orders', { view: 'open' }), hint: 'Value still to invoice (excl. GST) on confirmed, open orders.' }),
        kpi('outstanding', 'Receivables', out.value, { format: 'money', sub: overdue.value ? `${overdue.count} invoices overdue` : 'Nothing overdue', tone: overdue.value ? 'warn' : 'good', drill: drill('invoices', { view: 'outstanding' }), hint: 'Outstanding on posted tax invoices (incl. GST).' }),
        kpi('overdue', 'Overdue', overdue.value, { format: 'money', sub: `${overdue.count} invoices past due`, tone: overdue.value ? 'alert' : 'good', drill: drill('invoices', { view: 'overdue' }) }),
        kpi('winrate', 'Quotation win rate', pct(won, won + lost), { format: 'pct', sub: `${won} won · ${lost} lost`, drill: drill('quotations', { view: 'won' }), hint: 'Quotations accepted ÷ (accepted + rejected or expired) in the period.' }),
        kpi('otd', 'On-time delivery', otd.pct, { format: 'pct', sub: `${otd.onTime} of ${otd.dated} dated shipments`, tone: otd.pct == null ? null : (otd.pct >= 90 ? 'good' : otd.pct >= 75 ? 'warn' : 'alert'), drill: drill('shipments', { view: 'all' }), hint: 'Shipments dispatched in the period on or before their committed date.' }),
      ];
    });
    const p_flow = ctx.safe('flow', () => salesFlow(ctx));
    const p_trend = ctx.safe('trend', () => trendOf(ctx, {
      title: 'Monthly orders, revenue and collections', format: 'money',
      series: [
        { key: 'booked', label: 'Orders booked', model: 'SalesOrder', match: { deletedAt: null, status: { $ne: 'CANCELLED' }, ...(ctx.filters.customer ? { customer: oidOf(ctx.filters.customer) } : {}) }, date: 'confirmedAt', value: SO_VALUE, drill: drill('orders', { view: 'booked' }) },
        { key: 'invoiced', label: 'Revenue invoiced', model: 'SalesInvoice', match: { status: 'POSTED', ...(ctx.filters.customer ? { customer: oidOf(ctx.filters.customer) } : {}) }, date: 'date', value: INV_VALUE, drill: drill('invoices', { view: 'all' }) },
        { key: 'collected', label: 'Collections', model: 'CustomerReceipt', match: { status: 'POSTED', ...(ctx.filters.customer ? { customer: oidOf(ctx.filters.customer) } : {}) }, date: 'date', value: '$amount', drill: drill('receipts', { view: 'all' }) },
      ],
    }));
    const p_breakdowns = Promise.all([
      ctx.safe('byCustomer', async () => {
        const rows = await groupOf(ctx, invoices, { view: 'all' }, 'customer', INV_VALUE);
        const names = await named('Customer', rows.map((r) => r.key).filter((k) => k !== 'NONE'));
        return { key: 'byCustomer', title: 'Revenue by customer', hint: 'Taxable value invoiced in the period.', format: 'money', kind: 'bars',
          items: fold(rows.map((r) => ({ key: r.key, label: names.get(r.key) || 'Not set', value: r.value, count: r.count, drill: drill('invoices', { view: 'all', customer: r.key }) })), 8) };
      }),
      ctx.safe('byStatus', async () => {
        const rows = await groupOf(ctx, orders, { view: 'all' }, 'status', SO_VALUE);
        return { key: 'byStatus', title: 'Orders by status', hint: 'Orders dated in the period, by value.', format: 'money', kind: 'donut',
          items: rows.map((r) => ({ key: r.key, label: words(r.key), value: r.value, count: r.count, drill: drill('orders', { view: 'all', status: r.key }) })) };
      }),
      ctx.safe('byProduct', async () => bookByCategory(ctx)),
    ]).then((xs) => xs.filter(Boolean));
    const p_lists = Promise.all([
      ctx.safe('approvals', () => pendingApprovals(ctx, 'approvals', salesApprovals)),
      ctx.safe('delayed', () => sample(ctx, 'orders', orders, { view: 'delayed', title: 'Delayed orders', columns: ['number', 'party', 'due', 'late', 'value', 'status'], sort: { promisedDate: 1 }, empty: 'No order is past its committed date.' })),
      ctx.safe('recent', () => sample(ctx, 'orders', orders, { view: 'booked', title: 'Recent orders', columns: ['number', 'party', 'date', 'value', 'status'], sort: { confirmedAt: -1 } })),
      ctx.safe('alerts', () => sample(ctx, 'invoices', invoices, { view: 'outstanding', params: { bucket: 'D90_PLUS' }, title: 'Critical: invoices over 90 days overdue', kind: 'alerts', columns: ['number', 'party', 'due', 'outstanding', 'overdue'], sort: { dueDate: 1 }, empty: 'No invoice is over 90 days overdue.' })),
    ]).then((xs) => xs.filter(Boolean));

    /* Independent of each other, so they are started together and read as a group:
       the screen waits for the slowest, not for the sum of them all. */
    const [kpis, flow, trend, breakdowns, lists] = await Promise.all([
      p_kpis, p_flow, p_trend, p_breakdowns, p_lists,
    ]);

    const attention = await ctx.safe('attention', () => salesAttention(ctx, lists));
    return { kpis, flow, trend, breakdowns, lists, attention };
  },
};

const oidOf = (v) => (isId(v) ? oid(v) : null);

/** The order book by Product Master group (else division, else the product's category). */
async function bookByCategory(ctx) {
  const book = await orderBook(ctx);
  const cats = new Map();
  for (const o of book) for (const l of o.lines) {
    if (!(l.pendingValue > 0)) continue;
    const c = cats.get(l.cat.key) || { key: l.cat.key, label: l.cat.label, value: 0, count: 0 };
    c.value = r2(c.value + l.pendingValue); c.count += 1; cats.set(l.cat.key, c);
  }
  const items = fold([...cats.values()].sort((a, b) => b.value - a.value), 7).map((c) => ({ ...c, drill: null }));
  return { key: 'byProduct', title: 'Order book by product group', hint: 'Value still to invoice on open orders, by Product Master group.', format: 'money', kind: 'donut', items, drill: drill('orders', { view: 'open' }) };
}

async function salesAttention(ctx, lists) {
  const [delayed, expiring, fu, overdue, toInv, hold, draft] = await Promise.all([
    countOf(ctx, orders, { view: 'delayed' }), countOf(ctx, quotations, { view: 'expiring' }), countOf(ctx, leads, { view: 'followupDue' }),
    countOf(ctx, invoices, { view: 'overdue' }), countOf(ctx, orders, { view: 'toInvoice' }), countOf(ctx, customersDrill, { view: 'hold' }), countOf(ctx, orders, { view: 'draft' }),
  ]);
  const mine = lists.find((l) => l?.key === 'approvals')?.mine || 0;
  return [
    notice('approvals waiting on you', { tone: 'warn', count: mine, drill: drill('approvals', { view: 'mine' }) }),
    notice('orders past their committed delivery date', { tone: 'alert', count: delayed, drill: drill('orders', { view: 'delayed' }) }),
    notice('invoices overdue for payment', { tone: 'alert', count: overdue, drill: drill('invoices', { view: 'overdue' }) }),
    notice('dispatched orders not fully invoiced', { tone: 'warn', count: toInv, drill: drill('orders', { view: 'toInvoice' }) }),
    notice('orders still to confirm', { tone: 'info', count: draft, drill: drill('orders', { view: 'draft' }) }),
    notice('quotations expiring within 7 days', { tone: 'warn', count: expiring, drill: drill('quotations', { view: 'expiring' }) }),
    notice('lead follow-ups due', { tone: 'warn', count: fu, drill: drill('leads', { view: 'followupDue' }) }),
    notice('customers on credit hold', { tone: 'info', count: hold, link: '/sales/customers' }),
  ];
}

/* ======================================================================= Leads / CRM */

const crm = {
  id: 'crm', title: 'Leads & CRM', subtitle: 'Pipeline, follow-ups, conversion and lead sources', group: 'Sales & customers', icon: 'Users',
  perms: SALES_PERMS, filters: ['customer', 'status'],
  statuses: ['NEW', 'CONTACTED', 'QUALIFIED', 'QUOTED', 'NEGOTIATION', 'WON', 'LOST'].map((v) => ({ value: v, label: words(v) })),
  drills: { leads, followUps, quotations },
  async build(ctx) {
    const prev = previous(ctx);
    const st = ctx.filters.status ? { status: ctx.filters.status } : {};
    const VALUE = { $ifNull: ['$estimatedValue', { $ifNull: ['$expectedValue', 0] }] };
    const p_kpis = ctx.safe('kpis', async () => {
      const [created, createdP, open, won, lost, due, stale, fuDone] = await Promise.all([
        countOf(ctx, leads, { view: 'all', ...st }), countOf(prev, leads, { view: 'all', ...st }), sumOf(ctx, leads, { view: 'open', ...st }, VALUE),
        sumOf(ctx, leads, { view: 'won' }, VALUE), countOf(ctx, leads, { view: 'lost' }), countOf(ctx, leads, { view: 'followupDue' }), countOf(ctx, leads, { view: 'stale' }), countOf(ctx, followUps, { view: 'done' }),
      ]);
      return [
        kpi('new', 'New leads', created, { sub: 'created in the period', delta: delta(ctx, created, createdP), drill: drill('leads', { view: 'all', ...st }) }),
        kpi('pipeline', 'Open pipeline', open.value, { format: 'money', sub: `${open.count} open leads`, drill: drill('leads', { view: 'open', ...st }), hint: 'Expected value of leads not yet won or lost.' }),
        kpi('won', 'Leads won', won.count, { sub: won.value ? `worth ${fmtMoney(won.value)}` : null, tone: 'good', drill: drill('leads', { view: 'won' }) }),
        kpi('lost', 'Leads lost', lost, { tone: lost ? 'warn' : null, drill: drill('leads', { view: 'lost' }) }),
        kpi('conversion', 'Conversion rate', pct(won.count, won.count + lost), { format: 'pct', sub: 'won ÷ (won + lost) in the period', drill: drill('leads', { view: 'won' }) }),
        kpi('due', 'Follow-ups due', due, { tone: due ? 'warn' : 'good', sub: 'today or overdue', drill: drill('leads', { view: 'followupDue' }) }),
        kpi('stale', 'No activity 14+ days', stale, { tone: stale ? 'warn' : 'good', sub: 'open leads going cold', drill: drill('leads', { view: 'stale' }) }),
        kpi('activities', 'Follow-ups done', fuDone, { sub: 'calls, meetings, visits', drill: drill('followUps', { view: 'done' }) }),
      ];
    });
    const p_flow = ctx.safe('flow', async () => {
      const stages = ['NEW', 'CONTACTED', 'QUALIFIED', 'QUOTED', 'NEGOTIATION'];
      const rows = await groupOf(ctx, leads, { view: 'open' }, 'stage', VALUE);
      const by = new Map(rows.map((r) => [r.key, r]));
      return { title: 'Lead pipeline', hint: 'Open leads at each stage, with their expected value.', steps: stages.map((s) => step(s, words(s), by.get(s)?.count || 0, drill('leads', { view: 'open', stage: s }), { value: by.get(s)?.value || 0 })) };
    });
    const p_trend = ctx.safe('trend', () => trendOf(ctx, {
      title: 'Leads created and won each month', format: 'count',
      series: [
        { key: 'created', label: 'Created', model: 'Lead', match: { deletedAt: null }, date: 'createdAt', drill: drill('leads', { view: 'all' }) },
        { key: 'won', label: 'Won', model: 'Lead', match: { deletedAt: null, stage: 'WON' }, date: 'updatedAt', drill: drill('leads', { view: 'won' }) },
        { key: 'lost', label: 'Lost', model: 'Lead', match: { deletedAt: null, stage: 'LOST' }, date: 'updatedAt', drill: drill('leads', { view: 'lost' }) },
      ],
    }));
    const p_breakdowns = Promise.all([
      ctx.safe('source', async () => {
        const rows = await groupOf(ctx, leads, { view: 'all' }, 'source');
        return { key: 'source', title: 'Leads by source', hint: 'Leads created in the period.', format: 'count', kind: 'donut', items: fold(rows.map((r) => ({ key: r.key, label: words(r.key) || 'Not set', value: r.value, drill: drill('leads', { view: 'all', source: r.key }) })), 7) };
      }),
      ctx.safe('stage', async () => {
        const rows = await groupOf(ctx, leads, { view: 'all' }, 'stage');
        return { key: 'stage', title: 'Where this period\'s leads are now', format: 'count', kind: 'bars', items: rows.map((r) => ({ key: r.key, label: words(r.key), value: r.value, drill: drill('leads', { view: 'all', stage: r.key }) })) };
      }),
      ctx.safe('owner', async () => {
        const rows = await groupOf(ctx, leads, { view: 'open' }, 'owner', VALUE);
        const names = await named('User', rows.map((r) => r.key).filter((k) => k !== 'NONE'));
        return { key: 'owner', title: 'Open pipeline by owner', format: 'money', kind: 'bars', items: fold(rows.map((r) => ({ key: r.key, label: names.get(r.key) || 'Unassigned', value: r.value, count: r.count })), 8) };
      }),
    ]).then((xs) => xs.filter(Boolean));
    const p_lists = Promise.all([
      ctx.safe('due', () => sample(ctx, 'leads', leads, { view: 'followupDue', title: 'Follow-ups due', columns: ['number', 'party', 'stage', 'value', 'owner', 'next'], sort: { nextFollowUpAt: 1 }, empty: 'No follow-up is due.' })),
      ctx.safe('stale', () => sample(ctx, 'leads', leads, { view: 'stale', title: 'Delayed: leads with no activity for 14 days', columns: ['number', 'party', 'stage', 'value', 'owner'], sort: { lastActivityAt: 1 }, empty: 'Every open lead has recent activity.' })),
      ctx.safe('recent', () => sample(ctx, 'leads', leads, { view: 'all', title: 'Recent leads', columns: ['number', 'party', 'source', 'stage', 'value', 'created'] })),
      ctx.safe('noplan', () => sample(ctx, 'leads', leads, { view: 'noFollowUp', title: 'Open leads with no follow-up planned', kind: 'alerts', columns: ['number', 'party', 'stage', 'owner'], empty: 'Every open lead has a next follow-up.' })),
    ]).then((xs) => xs.filter(Boolean));
    const p_attention = ctx.safe('attention', async () => {
      const [_c0, _c1, _c2, _c3] = await Promise.all([
        countOf(ctx, leads, { view: 'followupDue' }),
        countOf(ctx, leads, { view: 'stale' }),
        countOf(ctx, leads, { view: 'noFollowUp' }),
        countOf(ctx, quotations, { view: 'awaiting' }),
      ]);
      return [
      notice('lead follow-ups due today or overdue', { tone: 'warn', count: _c0, drill: drill('leads', { view: 'followupDue' }) }),
      notice('open leads with no activity for 14 days', { tone: 'warn', count: _c1, drill: drill('leads', { view: 'stale' }) }),
      notice('open leads with no follow-up planned', { tone: 'info', count: _c2, drill: drill('leads', { view: 'noFollowUp' }) }),
      notice('quotations waiting for the customer', { tone: 'info', count: _c3, drill: drill('quotations', { view: 'awaiting' }) }),
    ];
    });

    /* Independent of each other, so they are started together and read as a group:
       the screen waits for the slowest, not for the sum of them all. */
    const [kpis, flow, trend, breakdowns, lists, attention] = await Promise.all([
      p_kpis, p_flow, p_trend, p_breakdowns, p_lists, p_attention,
    ]);

    return { kpis, flow, trend, breakdowns, lists, attention };
  },
};

/* ======================================================================= Quotations */

const quotationsDash = {
  id: 'quotations', title: 'Quotations', subtitle: 'Quoted value, win rate, validity and approvals', group: 'Sales & customers', icon: 'FileText',
  perms: SALES_PERMS, filters: ['customer', 'item', 'status'],
  statuses: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'SENT', 'REVISION_REQUESTED', 'ACCEPTED', 'PARTIALLY_ORDERED', 'CONVERTED', 'REJECTED', 'EXPIRED'].map((v) => ({ value: v, label: words(v) })),
  drills: { quotations, approvals: salesApprovals, orders },
  async build(ctx) {
    const prev = previous(ctx);
    const st = ctx.filters.status ? { status: ctx.filters.status } : {};
    const p_kpis = ctx.safe('kpis', async () => {
      const [made, madeP, open, awaiting, won, lost, expiring, pending] = await Promise.all([
        sumOf(ctx, quotations, { view: 'all', ...st }, QT_VALUE), sumOf(prev, quotations, { view: 'all', ...st }, QT_VALUE), sumOf(ctx, quotations, { view: 'open' }, QT_VALUE),
        countOf(ctx, quotations, { view: 'awaiting' }), sumOf(ctx, quotations, { view: 'won' }, QT_VALUE), countOf(ctx, quotations, { view: 'lost' }),
        countOf(ctx, quotations, { view: 'expiring' }), countOf(ctx, quotations, { view: 'pendingApproval' }),
      ]);
      return [
        kpi('quoted', 'Quoted value', made.value, { format: 'money', sub: `${made.count} quotations`, delta: delta(ctx, made.value, madeP.value), drill: drill('quotations', { view: 'all', ...st }), hint: 'Latest revisions dated in the period (excl. GST).' }),
        kpi('open', 'Open quotations', open.value, { format: 'money', sub: `${open.count} awaiting a decision`, drill: drill('quotations', { view: 'open' }) }),
        kpi('awaiting', 'Sent, awaiting customer', awaiting, { drill: drill('quotations', { view: 'awaiting' }) }),
        kpi('won', 'Won', won.value, { format: 'money', sub: `${won.count} accepted`, tone: 'good', drill: drill('quotations', { view: 'won' }) }),
        kpi('winrate', 'Win rate', pct(won.count, won.count + lost), { format: 'pct', sub: `${won.count} won · ${lost} lost`, drill: drill('quotations', { view: 'lost' }) }),
        kpi('expiring', 'Expiring in 7 days', expiring, { tone: expiring ? 'warn' : 'good', drill: drill('quotations', { view: 'expiring' }) }),
        kpi('approval', 'Waiting for approval', pending, { tone: pending ? 'warn' : null, drill: drill('quotations', { view: 'pendingApproval' }) }),
      ];
    });
    const p_flow = ctx.safe('flow', async () => {
      const [draft, appr, sent, accepted, partial, converted] = await Promise.all([
        countOf(ctx, quotations, { view: 'notSent' }), countOf(ctx, quotations, { view: 'pendingApproval' }), countOf(ctx, quotations, { view: 'awaiting' }),
        countOf(ctx, quotations, { view: 'won', status: 'ACCEPTED' }), countOf(ctx, quotations, { view: 'won', status: 'PARTIALLY_ORDERED' }), countOf(ctx, quotations, { view: 'won', status: 'CONVERTED' }),
      ]);
      return { title: 'Quotation flow', hint: 'Open quotations at each step now; accepted and converted in the period.', steps: [
        step('draft', 'Not sent', draft, drill('quotations', { view: 'notSent' })),
        step('approval', 'Approval', appr, drill('quotations', { view: 'pendingApproval' })),
        step('sent', 'With customer', sent, drill('quotations', { view: 'awaiting' })),
        step('accepted', 'Accepted', accepted, drill('quotations', { view: 'won', status: 'ACCEPTED' })),
        step('partial', 'Partly ordered', partial, drill('quotations', { view: 'won', status: 'PARTIALLY_ORDERED' })),
        step('converted', 'Sales order', converted, drill('quotations', { view: 'won', status: 'CONVERTED' })),
      ] };
    });
    const p_trend = ctx.safe('trend', () => trendOf(ctx, {
      title: 'Quoted and won each month', format: 'money',
      series: [
        { key: 'quoted', label: 'Quoted', model: 'Quotation', match: { deletedAt: null, isLatestRevision: { $ne: false } }, date: 'date', value: QT_VALUE, drill: drill('quotations', { view: 'all' }) },
        { key: 'won', label: 'Won', model: 'Quotation', match: { deletedAt: null, isLatestRevision: { $ne: false }, $or: [{ customerDecision: 'ACCEPTED' }, { status: { $in: ['ACCEPTED', 'PARTIALLY_ORDERED', 'CONVERTED'] } }] }, date: 'date', value: QT_VALUE, drill: drill('quotations', { view: 'won' }) },
      ],
    }));
    const p_breakdowns = Promise.all([
      ctx.safe('status', async () => {
        const rows = await groupOf(ctx, quotations, { view: 'all' }, 'status', QT_VALUE);
        return { key: 'status', title: 'Quotations by status', format: 'money', kind: 'donut', items: rows.map((r) => ({ key: r.key, label: words(r.key), value: r.value, count: r.count, drill: drill('quotations', { view: 'all', status: r.key }) })) };
      }),
      ctx.safe('customer', async () => {
        const rows = await groupOf(ctx, quotations, { view: 'open' }, 'customer', QT_VALUE);
        const names = await named('Customer', rows.map((r) => r.key).filter((k) => k !== 'NONE'));
        return { key: 'customer', title: 'Open quotations by customer', format: 'money', kind: 'bars', items: fold(rows.map((r) => ({ key: r.key, label: names.get(r.key) || 'Lead (no customer yet)', value: r.value, count: r.count, drill: r.key !== 'NONE' ? drill('quotations', { view: 'open', customer: r.key }) : null })), 8) };
      }),
    ]).then((xs) => xs.filter(Boolean));
    const p_lists = Promise.all([
      ctx.safe('approvals', () => pendingApprovals(ctx, 'approvals', salesApprovals)),
      ctx.safe('expired', () => sample(ctx, 'quotations', quotations, { view: 'expired', title: 'Delayed: open quotations past validity', columns: ['number', 'party', 'value', 'valid', 'status'], sort: { validUntil: 1 }, empty: 'No open quotation has expired.' })),
      ctx.safe('recent', () => sample(ctx, 'quotations', quotations, { view: 'all', title: 'Recent quotations', columns: ['number', 'rev', 'party', 'date', 'value', 'status', 'decision'], sort: { date: -1 } })),
      ctx.safe('expiring', () => sample(ctx, 'quotations', quotations, { view: 'expiring', title: 'Expiring within 7 days', kind: 'alerts', columns: ['number', 'party', 'value', 'valid'], sort: { validUntil: 1 }, empty: 'Nothing expiring this week.' })),
    ]).then((xs) => xs.filter(Boolean));

    /* Independent of each other, so they are started together and read as a group:
       the screen waits for the slowest, not for the sum of them all. */
    const [kpis, flow, trend, breakdowns, lists] = await Promise.all([
      p_kpis, p_flow, p_trend, p_breakdowns, p_lists,
    ]);

    const attention = await ctx.safe('attention', async () => {
      const [_c0, _c1, _c2] = await Promise.all([
        countOf(ctx, quotations, { view: 'expiring' }),
        countOf(ctx, quotations, { view: 'expired' }),
        countOf(ctx, quotations, { view: 'notSent' }),
      ]);
      return [
      notice('approvals waiting on you', { tone: 'warn', count: lists.find((l) => l.key === 'approvals')?.mine || 0, drill: drill('approvals', { view: 'mine' }) }),
      notice('quotations expiring within 7 days', { tone: 'warn', count: _c0, drill: drill('quotations', { view: 'expiring' }) }),
      notice('open quotations past their validity', { tone: 'alert', count: _c1, drill: drill('quotations', { view: 'expired' }) }),
      notice('quotations not yet sent', { tone: 'info', count: _c2, drill: drill('quotations', { view: 'notSent' }) }),
    ];
    });
    return { kpis, flow, trend, breakdowns, lists, attention };
  },
};

/* ======================================================================= Orders */

const SO_STATUSES = ['DRAFT', 'PENDING_APPROVAL', 'CONFIRMED', 'IN_PRODUCTION', 'READY', 'PARTIALLY_DELIVERED', 'DELIVERED', 'CLOSED', 'CANCELLED'];
const ordersDash = {
  id: 'orders', title: 'Sales orders', subtitle: 'Order book, delivery commitments, dispatch and billing', group: 'Sales & customers', icon: 'ClipboardList',
  perms: ['sales.read', 'production.read', 'accounts.read'], filters: ['customer', 'item', 'status'],
  statuses: SO_STATUSES.map((v) => ({ value: v, label: words(v) })),
  drills: { orders, invoices, shipments, approvals: approvalsFor(['SalesOrder'], ['sales.read']) },
  async build(ctx) {
    const prev = previous(ctx);
    const st = ctx.filters.status ? { status: ctx.filters.status } : {};
    const p_kpis = ctx.safe('kpis', async () => {
      const [booked, bookedP, book, delayed, dueSoon, toDisp, toInv, otd, noDate] = await Promise.all([
        sumOf(ctx, orders, { view: 'booked', ...st }, SO_VALUE), sumOf(prev, orders, { view: 'booked', ...st }, SO_VALUE), orderBook(ctx),
        countOf(ctx, orders, { view: 'delayed' }), countOf(ctx, orders, { view: 'dueSoon' }), countOf(ctx, orders, { view: 'toDispatch' }),
        countOf(ctx, orders, { view: 'toInvoice' }), onTime(ctx), countOf(ctx, orders, { view: 'noDate' }),
      ]);
      const live = book.filter((o) => o.pendingValue > 0.005);
      return [
        kpi('booked', 'Orders booked', booked.value, { format: 'money', sub: `${booked.count} orders`, delta: delta(ctx, booked.value, bookedP.value), drill: drill('orders', { view: 'booked', ...st }) }),
        kpi('book', 'Order book', r2(live.reduce((t, o) => t + o.pendingValue, 0)), { format: 'money', sub: `${book.length} open orders`, drill: drill('orders', { view: 'open' }), hint: 'Value still to invoice (excl. GST) on confirmed open orders.' }),
        kpi('delayed', 'Delayed orders', delayed, { tone: delayed ? 'alert' : 'good', sub: 'past committed date', drill: drill('orders', { view: 'delayed' }) }),
        kpi('dueSoon', 'Due in 14 days', dueSoon, { tone: dueSoon ? 'warn' : null, drill: drill('orders', { view: 'dueSoon' }) }),
        kpi('toDispatch', 'Ready to dispatch', toDisp, { drill: drill('orders', { view: 'toDispatch' }) }),
        kpi('toInvoice', 'Dispatched, to invoice', toInv, { tone: toInv ? 'warn' : null, drill: drill('orders', { view: 'toInvoice' }) }),
        kpi('otd', 'On-time delivery', otd.pct, { format: 'pct', sub: `${otd.onTime} of ${otd.dated} shipments`, drill: drill('shipments', { view: 'all' }) }),
        kpi('noDate', 'No committed date', noDate, { tone: noDate ? 'warn' : null, sub: 'open orders without a delivery date', drill: drill('orders', { view: 'noDate' }) }),
      ];
    });
    const p_flow = ctx.safe('flow', async () => {
      const { SO_BUCKETS } = await import('../dashboardOverview.js');
      const book = await orderBook(ctx);
      const n = (k) => book.filter((o) => o.bucket === k);
      return { title: 'Where open orders are', hint: 'Each open order at the least advanced of its work orders. Click for the orders.', steps: SO_BUCKETS.map((b) => {
        const rows = n(b.key);
        return { ...step(b.key, b.label, rows.length, drill('orders', { view: 'open', bucket: b.key }), { value: r2(rows.reduce((t, o) => t + o.pendingValue, 0)), hint: b.hint }) };
      }) };
    });
    const p_planActual = ctx.safe('planActual', () => dueVsDispatched(ctx));
    const p_trend = ctx.safe('trend', () => trendOf(ctx, {
      title: 'Orders booked and invoiced each month', format: 'money',
      series: [
        { key: 'booked', label: 'Booked', model: 'SalesOrder', match: { deletedAt: null, status: { $ne: 'CANCELLED' } }, date: 'confirmedAt', value: SO_VALUE, drill: drill('orders', { view: 'booked' }) },
        { key: 'invoiced', label: 'Invoiced', model: 'SalesInvoice', match: { status: 'POSTED' }, date: 'date', value: INV_VALUE, drill: drill('invoices', { view: 'all' }) },
      ],
    }));
    const p_breakdowns = Promise.all([
      ctx.safe('status', async () => {
        const rows = await groupOf(ctx, orders, { view: 'all' }, 'status', SO_VALUE);
        return { key: 'status', title: 'Orders by status', hint: 'Orders dated in the period.', format: 'money', kind: 'donut', items: rows.map((r) => ({ key: r.key, label: words(r.key), value: r.value, count: r.count, drill: drill('orders', { view: 'all', status: r.key }) })) };
      }),
      ctx.safe('product', () => bookByCategory(ctx)),
      ctx.safe('customer', async () => {
        const book = (await orderBook(ctx)).filter((o) => o.pendingValue > 0.005);
        const by = new Map();
        for (const o of book) { const k = S(o.so.customer); const c = by.get(k) || { key: k, label: o.so.customer?.name || 'Not set', value: 0, count: 0 }; c.value = r2(c.value + o.pendingValue); c.count += 1; by.set(k, c); }
        return { key: 'customer', title: 'Order book by customer', format: 'money', kind: 'bars', items: fold([...by.values()].sort((a, b) => b.value - a.value), 8).map((c) => ({ ...c, drill: c.noDrill ? null : drill('orders', { view: 'open', customer: c.key }) })) };
      }),
    ]).then((xs) => xs.filter(Boolean));
    const p_lists = Promise.all([
      ctx.safe('approvals', () => pendingApprovals(ctx, 'approvals', ordersDash.drills.approvals)),
      ctx.safe('delayed', () => sample(ctx, 'orders', orders, { view: 'delayed', title: 'Delayed orders', columns: ['number', 'party', 'due', 'late', 'value', 'status', 'dispatch'], sort: { promisedDate: 1 }, empty: 'No order is past its committed date.' })),
      ctx.safe('recent', () => sample(ctx, 'orders', orders, { view: 'booked', title: 'Recently confirmed', columns: ['number', 'party', 'po', 'date', 'value', 'status'], sort: { confirmedAt: -1 } })),
      ctx.safe('urgent', () => sample(ctx, 'orders', orders, { view: 'urgent', title: 'Urgent and high-priority orders', kind: 'alerts', columns: ['number', 'party', 'due', 'status', 'dispatch'], empty: 'No open urgent order.' })),
    ]).then((xs) => xs.filter(Boolean));
    const p_attention = ctx.safe('attention', async () => {
      const [_c0, _c1, _c2, _c3, _c4] = await Promise.all([
        countOf(ctx, orders, { view: 'delayed' }),
        countOf(ctx, orders, { view: 'dueSoon' }),
        countOf(ctx, orders, { view: 'toInvoice' }),
        countOf(ctx, orders, { view: 'noDate' }),
        countOf(ctx, orders, { view: 'draft' }),
      ]);
      return [
      notice('orders past their committed date', { tone: 'alert', count: _c0, drill: drill('orders', { view: 'delayed' }) }),
      notice('orders due within 14 days', { tone: 'warn', count: _c1, drill: drill('orders', { view: 'dueSoon' }) }),
      notice('dispatched orders not fully invoiced', { tone: 'warn', count: _c2, drill: drill('orders', { view: 'toInvoice' }) }),
      notice('open orders with no committed date', { tone: 'info', count: _c3, drill: drill('orders', { view: 'noDate' }) }),
      notice('orders still to confirm', { tone: 'info', count: _c4, drill: drill('orders', { view: 'draft' }) }),
    ];
    });

    /* Independent of each other, so they are started together and read as a group:
       the screen waits for the slowest, not for the sum of them all. */
    const [kpis, flow, planActual, trend, breakdowns, lists, attention] = await Promise.all([
      p_kpis, p_flow, p_planActual, p_trend, p_breakdowns, p_lists, p_attention,
    ]);

    return { kpis, flow, planActual, trend, breakdowns, lists, attention };
  },
};

/**
 * Plan vs actual for delivery: orders whose committed date falls in each month (plan) and how many
 * of them were fully dispatched by that date (actual).
 */
async function dueVsDispatched(ctx) {
  const { SO_DUE } = await import('./drills.js');
  const { agg } = await import('./kit.js');
  const months = ctx.period.months.slice(-6);
  const rows = await agg('SalesOrder', [
    { $match: { deletedAt: null, status: { $nin: ['CANCELLED', 'DRAFT', 'PENDING_APPROVAL', 'REJECTED'] }, ...(ctx.filters.customer ? { customer: oidOf(ctx.filters.customer) } : {}) } },
    { $project: { due: SO_DUE, dispatchedAt: 1, dispatchStatus: 1 } },
    { $match: { due: { $gte: months[0].start, $lt: months[months.length - 1].end } } },
    { $group: { _id: { $dateToString: { date: '$due', format: '%Y-%m', timezone: 'Asia/Kolkata' } }, plan: { $sum: 1 },
      actual: { $sum: { $cond: [{ $and: [{ $eq: ['$dispatchStatus', 'DISPATCHED'] }, { $lte: [{ $dateTrunc: { date: '$dispatchedAt', unit: 'day', timezone: 'Asia/Kolkata' } }, { $dateTrunc: { date: '$due', unit: 'day', timezone: 'Asia/Kolkata' } }] }] }, 1, 0] } } } },
  ]);
  const by = new Map(rows.map((r) => [r._id, r]));
  return { title: 'Orders due vs dispatched on time', hint: 'Plan: orders whose committed date falls in the month. Actual: of those, fully dispatched on or before that date.', format: 'count', planLabel: 'Due', actualLabel: 'Dispatched on time',
    rows: months.map((m) => ({ key: m.key, label: m.label, plan: by.get(m.key)?.plan || 0, actual: by.get(m.key)?.actual || 0, drill: drill('orders', { view: 'due', month: m.key }) })) };
}

/* ======================================================================= Customers */

const customersDash = {
  id: 'customers', title: 'Customers', subtitle: 'Who buys, who owes, and the health of each account', group: 'Sales & customers', icon: 'Building2',
  perms: ['sales.read', 'accounts.read'], filters: ['customer'],
  drills: { customers: customersDrill, invoices, orders, receipts, paymentFollowUps },
  async build(ctx) {
    const p_kpis = ctx.safe('kpis', async () => {
      const [active, added, buying, owing, overdueC, hold, out, overdue] = await Promise.all([
        countOf(ctx, customersDrill, { view: 'all' }), countOf(ctx, customersDrill, { view: 'added' }), groupOf(ctx, invoices, { view: 'all' }, 'customer', INV_VALUE),
        countOf(ctx, customersDrill, { view: 'owing' }), countOf(ctx, customersDrill, { view: 'overdue' }), countOf(ctx, customersDrill, { view: 'hold' }),
        sumOf(ctx, invoices, { view: 'outstanding' }, '$outstanding'), sumOf(ctx, invoices, { view: 'overdue' }, '$outstanding'),
      ]);
      const top = buying[0];
      const total = buying.reduce((t, r) => t + r.value, 0);
      return [
        kpi('active', 'Active customers', active, { sub: `${added} added in the period`, drill: drill('customers', { view: 'all' }) }),
        kpi('buying', 'Customers invoiced', buying.length, { sub: 'billed in the period', drill: drill('customers', { view: 'invoiced' }) }),
        kpi('owing', 'Customers owing', owing, { sub: `${fmtMoney(out.value)} outstanding`, drill: drill('customers', { view: 'owing' }) }),
        kpi('overdue', 'Customers overdue', overdueC, { tone: overdueC ? 'alert' : 'good', sub: `${fmtMoney(overdue.value)} past due`, drill: drill('customers', { view: 'overdue' }) }),
        kpi('hold', 'On credit hold', hold, { tone: hold ? 'warn' : null, drill: drill('customers', { view: 'hold' }) }),
        kpi('concentration', 'Top customer share', top && total ? pct(top.value, total) : null, { format: 'pct', sub: 'of revenue invoiced in the period', drill: top ? drill('invoices', { view: 'all', customer: top.key }) : null }),
      ];
    });
    const p_trend = ctx.safe('trend', () => trendOf(ctx, {
      title: 'Invoiced and collected each month', format: 'money',
      series: [
        { key: 'invoiced', label: 'Invoiced (incl. GST)', model: 'SalesInvoice', match: { status: 'POSTED', ...(ctx.filters.customer ? { customer: oidOf(ctx.filters.customer) } : {}) }, date: 'date', value: '$grandTotal', drill: drill('invoices', { view: 'all' }) },
        { key: 'collected', label: 'Collected', model: 'CustomerReceipt', match: { status: 'POSTED', ...(ctx.filters.customer ? { customer: oidOf(ctx.filters.customer) } : {}) }, date: 'date', value: '$amount', drill: drill('receipts', { view: 'all' }) },
      ],
    }));
    const p_breakdowns = Promise.all([
      ctx.safe('revenue', async () => {
        const rows = await groupOf(ctx, invoices, { view: 'all' }, 'customer', INV_VALUE);
        const names = await named('Customer', rows.map((r) => r.key).filter((k) => k !== 'NONE'));
        return { key: 'revenue', title: 'Top customers by revenue', format: 'money', kind: 'bars', items: fold(rows.map((r) => ({ key: r.key, label: names.get(r.key) || 'Not set', value: r.value, count: r.count, drill: drill('invoices', { view: 'all', customer: r.key }) })), 8) };
      }),
      ctx.safe('ageing', () => ageing(ctx)),
    ]).then((xs) => xs.filter(Boolean));
    const p_lists = Promise.all([
      ctx.safe('owing', () => sample(ctx, 'customers', customersDrill, { view: 'overdue', title: 'Customers with overdue invoices', columns: ['name', 'outstanding', 'overdue', 'orders', 'book'], empty: 'No customer is overdue.' })),
      ctx.safe('promises', () => sample(ctx, 'paymentFollowUps', paymentFollowUps, { view: 'promised', title: 'Delayed: payment promises falling due', columns: ['invoice', 'party', 'promised', 'amount', 'by'], sort: { promisedDate: 1 }, empty: 'No payment promise is due.' })),
      ctx.safe('recent', () => sample(ctx, 'receipts', receipts, { view: 'all', title: 'Recent receipts', columns: ['number', 'party', 'date', 'mode', 'amount'], sort: { date: -1 } })),
      ctx.safe('disputes', () => sample(ctx, 'paymentFollowUps', paymentFollowUps, { view: 'disputes', title: 'Payment disputes', kind: 'alerts', columns: ['invoice', 'party', 'at', 'outstanding', 'by'], empty: 'No dispute recorded.' })),
    ]).then((xs) => xs.filter(Boolean));
    const p_attention = ctx.safe('attention', async () => {
      const [_c0, _c1, _c2, _c3] = await Promise.all([
        countOf(ctx, customersDrill, { view: 'overdue' }),
        countOf(ctx, paymentFollowUps, { view: 'promised' }),
        countOf(ctx, invoices, { view: 'dueSoon' }),
        countOf(ctx, customersDrill, { view: 'hold' }),
      ]);
      return [
      notice('customers with overdue invoices', { tone: 'alert', count: _c0, drill: drill('customers', { view: 'overdue' }) }),
      notice('payment promises falling due', { tone: 'warn', count: _c1, drill: drill('paymentFollowUps', { view: 'promised' }) }),
      notice('invoices falling due within 7 days', { tone: 'info', count: _c2, drill: drill('invoices', { view: 'dueSoon' }) }),
      notice('customers on credit hold', { tone: 'info', count: _c3, drill: drill('customers', { view: 'hold' }) }),
    ];
    });

    /* Independent of each other, so they are started together and read as a group:
       the screen waits for the slowest, not for the sum of them all. */
    const [kpis, trend, breakdowns, lists, attention] = await Promise.all([
      p_kpis, p_trend, p_breakdowns, p_lists, p_attention,
    ]);

    return { kpis, trend, breakdowns, lists, attention };
  },
};

/** Receivable ageing from invoice due dates. */
export async function ageing(ctx) {
  const items = await Promise.all(AGE_BUCKETS.map(async (b) => {
    const s = await sumOf(ctx, invoices, { view: 'outstanding', bucket: b.key }, '$outstanding');
    return { key: b.key, label: b.label, value: s.value, count: s.count, drill: drill('invoices', { view: 'outstanding', bucket: b.key }) };
  }));
  return { key: 'ageing', title: 'Receivable ageing', hint: 'Outstanding on posted invoices by days past the due date.', format: 'money', kind: 'bars', items };
}

/* ======================================================================= After-sales service */

const service = {
  id: 'service', title: 'After-sales service', subtitle: 'Deliveries, warranty and repair jobs, returns and credit notes', group: 'Sales & customers', icon: 'LifeBuoy',
  perms: ['sales.read', 'dispatch.read', 'quality.read'], filters: ['customer'],
  drills: { shipments, gatePasses, salesReturns, creditNotes, paymentFollowUps },
  async build(ctx) {
    const p_kpis = ctx.safe('kpis', async () => {
      const [delivered, inTransit, jobs, open, overdue, returns, notes, disputes] = await Promise.all([
        countOf(ctx, shipments, { view: 'delivered' }), countOf(ctx, shipments, { view: 'all', transit: 'IN_TRANSIT' }), countOf(ctx, gatePasses, { view: 'service' }),
        countOf(ctx, gatePasses, { view: 'serviceOpen' }), countOf(ctx, gatePasses, { view: 'overdue' }), countOf(ctx, salesReturns, { view: 'all' }),
        sumOf(ctx, creditNotes, { view: 'all' }, '$grandTotal'), countOf(ctx, paymentFollowUps, { view: 'disputes' }),
      ]);
      return [
        kpi('delivered', 'Deliveries completed', delivered, { sub: 'proof of delivery in the period', drill: drill('shipments', { view: 'delivered' }) }),
        kpi('transit', 'In transit', inTransit, { sub: 'dispatched in the period, not yet delivered', drill: drill('shipments', { view: 'all', transit: 'IN_TRANSIT' }) }),
        kpi('jobs', 'Service jobs', jobs, { sub: 'warranty, replacement and repair gate passes', drill: drill('gatePasses', { view: 'service' }) }),
        kpi('open', 'Open service jobs', open, { tone: open ? 'warn' : 'good', sub: 'material out, not yet back', drill: drill('gatePasses', { view: 'serviceOpen' }) }),
        kpi('overdue', 'Returns overdue', overdue, { tone: overdue ? 'alert' : 'good', sub: 'returnable material past its return date', drill: drill('gatePasses', { view: 'overdue' }) }),
        kpi('returns', 'Sales returns', returns, { drill: drill('salesReturns', { view: 'all' }) }),
        kpi('credit', 'Credit notes', notes.value, { format: 'money', sub: `${notes.count} notes`, drill: drill('creditNotes', { view: 'all' }) }),
        kpi('disputes', 'Payment disputes', disputes, { tone: disputes ? 'warn' : null, drill: drill('paymentFollowUps', { view: 'disputes' }) }),
      ];
    });
    const p_flow = ctx.safe('flow', async () => {
      const { DISPATCH_STEPS } = await import('./drills.js');
      const counts = await Promise.all(DISPATCH_STEPS.slice(-2).map((s) => countOf(ctx, shipments, { step: s.key })));
      const open = await countOf(ctx, gatePasses, { view: 'serviceOpen' });
      return { title: 'After delivery', hint: 'Shipments on the road and delivered, and service jobs open now.', steps: [
        step('transit', 'In transit', counts[0], drill('shipments', { step: 'IN_TRANSIT' })),
        step('delivered', 'Delivered (POD)', counts[1], drill('shipments', { step: 'DELIVERED' })),
        step('service', 'Service jobs open', open, drill('gatePasses', { view: 'serviceOpen' })),
      ] };
    });
    const p_trend = ctx.safe('trend', () => trendOf(ctx, {
      title: 'Deliveries and service jobs each month', format: 'count',
      series: [
        { key: 'delivered', label: 'Delivered', model: 'Shipment', match: { transitStatus: 'DELIVERED' }, date: 'dispatchedAt', drill: drill('shipments', { view: 'delivered' }) },
        { key: 'service', label: 'Service jobs', model: 'GatePass', match: { reason: { $in: SERVICE_REASONS } }, date: 'date', drill: drill('gatePasses', { view: 'service' }) },
      ],
    }));
    const p_breakdowns = Promise.all([
      ctx.safe('reason', async () => {
        const rows = await groupOf(ctx, gatePasses, { view: 'all' }, 'reason');
        return { key: 'reason', title: 'Gate passes by reason', format: 'count', kind: 'donut', items: rows.map((r) => ({ key: r.key, label: words(r.key), value: r.value, drill: drill('gatePasses', { view: 'all', reason: r.key }) })) };
      }),
      ctx.safe('transit', async () => {
        const rows = await groupOf(ctx, shipments, { view: 'all' }, 'transitStatus');
        return { key: 'transit', title: 'Shipments by delivery status', hint: 'Dispatched in the period.', format: 'count', kind: 'bars', items: rows.map((r) => ({ key: r.key, label: words(r.key === 'NONE' ? 'NOT_STARTED' : r.key), value: r.value, drill: drill('shipments', { view: 'all', transit: r.key === 'NONE' ? 'NOT_STARTED' : r.key }) })) };
      }),
    ]).then((xs) => xs.filter(Boolean));
    const p_lists = Promise.all([
      ctx.safe('open', () => sample(ctx, 'gatePasses', gatePasses, { view: 'serviceOpen', title: 'Open service jobs', columns: ['number', 'reason', 'party', 'date', 'expected', 'ret'], sort: { expectedReturnDate: 1 }, empty: 'No service job open.' })),
      ctx.safe('overdue', () => sample(ctx, 'gatePasses', gatePasses, { view: 'overdue', title: 'Delayed: returnable material overdue', columns: ['number', 'reason', 'party', 'expected', 'value'], sort: { expectedReturnDate: 1 }, empty: 'Nothing overdue.' })),
      ctx.safe('recent', () => sample(ctx, 'shipments', shipments, { view: 'delivered', title: 'Recent deliveries', columns: ['number', 'so', 'party', 'dispatched', 'transit'], sort: { dispatchedAt: -1 } })),
      ctx.safe('delayed', () => sample(ctx, 'shipments', shipments, { view: 'transitDelayed', title: 'Shipments delayed in transit', kind: 'alerts', columns: ['number', 'so', 'party', 'dispatched', 'vehicle'], empty: 'No shipment is delayed in transit.' })),
    ]).then((xs) => xs.filter(Boolean));
    const p_attention = ctx.safe('attention', async () => {
      const [_c0, _c1, _c2] = await Promise.all([
        countOf(ctx, gatePasses, { view: 'overdue' }),
        countOf(ctx, shipments, { view: 'transitDelayed' }),
        countOf(ctx, paymentFollowUps, { view: 'disputes' }),
      ]);
      return [
      notice('returnable material overdue', { tone: 'alert', count: _c0, drill: drill('gatePasses', { view: 'overdue' }) }),
      notice('shipments delayed in transit', { tone: 'warn', count: _c1, drill: drill('shipments', { view: 'transitDelayed' }) }),
      notice('payment disputes recorded', { tone: 'warn', count: _c2, drill: drill('paymentFollowUps', { view: 'disputes' }) }),
    ];
    });

    /* Independent of each other, so they are started together and read as a group:
       the screen waits for the slowest, not for the sum of them all. */
    const [kpis, flow, trend, breakdowns, lists, attention] = await Promise.all([
      p_kpis, p_flow, p_trend, p_breakdowns, p_lists, p_attention,
    ]);

    return { kpis, flow, trend, breakdowns, lists, attention,
      notes: ['Customer complaints and service tickets are not recorded in the ERP yet, so they are not counted here. Service jobs are read from gate passes raised for warranty, free replacement or repair.'] };
  },
};

function fmtMoney(v) {
  const n = Number(v) || 0;
  if (Math.abs(n) >= 1e7) return `₹${r1(n / 1e7)} Cr`;
  if (Math.abs(n) >= 1e5) return `₹${r1(n / 1e5)} L`;
  return `₹${Math.round(n).toLocaleString('en-IN')}`;
}

export { fmtMoney, salesFlow, bookByCategory, dueVsDispatched };
export default [sales, crm, quotationsDash, ordersDash, customersDash, service];
