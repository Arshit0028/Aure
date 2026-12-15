import { r2, kpi, drill, notice, previous, delta, words, list, agg, M, LIMIT_MS } from './kit.js';
import {
  leads, quotations, orders, invoices, receipts, workOrders, requisitions, purchaseOrders, grns, shipments, gatePasses, machines, ncrs, tickets, stock,
  approvals, inspections, employees, leaves, vendorBills, SO_VALUE,
} from './drills.js';
import { countOf, sumOf, sample, trendOf, orderBook, onTime, derived, atStep } from './common.js';
import { bookByCategory, ageing } from './sales.js';
import { plannedVsBuilt } from './production.js';
import { ledgerNet, moneyIds } from './finance.js';

/**
 * The Management Command Center: the whole plant on one screen. The end-to-end order flow from
 * lead to after-sales, each department's two most telling figures (linking to its dashboard),
 * the company KPIs, what waits for approval, and the critical alerts across modules.
 */

const INV_VALUE = { $cond: [{ $gt: ['$taxableValue', 0] }, '$taxableValue', { $ifNull: ['$subTotal', 0] }] };
const step = (key, label, count, d, { value = null, hint = null } = {}) => ({ key, label, count, value, tone: count ? null : 'muted', hint, drill: d });

/** Each department's two figures, for the dashboards this person may open. */
const DEPARTMENTS = [
  { id: 'sales', title: 'Sales', figures: [['Orders booked', (c) => sumOf(c, orders, { view: 'booked' }, SO_VALUE).then((s) => s.value), 'money'], ['Delayed orders', (c) => countOf(c, orders, { view: 'delayed' }), 'count', 'alert']] },
  { id: 'crm', title: 'Leads & CRM', figures: [['Open leads', (c) => countOf(c, leads, { view: 'open' }), 'count'], ['Follow-ups due', (c) => countOf(c, leads, { view: 'followupDue' }), 'count', 'warn']] },
  { id: 'engineering', title: 'Engineering & design', figures: [['Waiting for BOM', (c) => countOf(c, workOrders, { view: 'bomPending' }), 'count', 'warn'], ['Waiting for design approval', (c) => countOf(c, workOrders, { view: 'designPending' }), 'count', 'warn']] },
  { id: 'purchase', title: 'Purchase', figures: [['Material awaited (POs)', (c) => countOf(c, purchaseOrders, { view: 'open' }), 'count'], ['Late POs', (c) => countOf(c, purchaseOrders, { view: 'overdue' }), 'count', 'alert']] },
  { id: 'inventory', title: 'Inventory & stores', figures: [['Low stock', (c) => countOf(c, stock, { view: 'low' }), 'count', 'warn'], ['Short for work orders', (c) => countOf(c, stock, { view: 'shortage' }), 'count', 'alert']] },
  { id: 'production', title: 'Production', figures: [['Work in progress', (c) => countOf(c, workOrders, { view: 'wip' }), 'count'], ['Delayed work orders', (c) => countOf(c, workOrders, { view: 'delayed' }), 'count', 'alert']] },
  { id: 'ppc', title: 'Planning (PPC)', figures: [['Not yet planned', (c) => countOf(c, workOrders, { view: 'unplanned' }), 'count', 'warn'], ['Short of material', (c) => countOf(c, workOrders, { view: 'shortage' }), 'count', 'alert']] },
  { id: 'quality', title: 'Quality', figures: [['Open NCRs', (c) => countOf(c, ncrs, { view: 'open' }), 'count', 'warn'], ['Inspections pending', (c) => countOf(c, inspections, { view: 'pending' }), 'count', 'warn']] },
  { id: 'dispatch', title: 'Dispatch', figures: [['Late shipments', (c) => countOf(c, shipments, { view: 'late' }), 'count', 'alert'], ['In transit', (c) => countOf(c, shipments, { step: 'IN_TRANSIT' }), 'count']] },
  { id: 'finance', title: 'Finance', figures: [['Receivables overdue', (c) => sumOf(c, invoices, { view: 'overdue' }, '$outstanding').then((s) => s.value), 'money', 'alert'], ['Payables overdue', (c) => sumOf(c, vendorBills, { view: 'overdue' }, '$outstanding').then((s) => s.value), 'money', 'warn']] },
  { id: 'hr', title: 'HR & payroll', figures: [['Headcount', (c) => countOf(c, employees, { view: 'all' }), 'count'], ['Leave to decide', (c) => countOf(c, leaves, { view: 'pending' }), 'count', 'warn']] },
  { id: 'maintenance', title: 'Maintenance', figures: [['Machines down', (c) => countOf(c, machines, { view: 'down' }), 'count', 'alert'], ['Open breakdowns', (c) => countOf(c, tickets, { view: 'open' }), 'count', 'warn']] },
];

const command = {
  id: 'command', title: 'Management Command Center', subtitle: 'The whole plant on one screen: order flow, departments, KPIs, approvals and alerts', group: 'Management', icon: 'Gauge',
  perms: ['admin.read', 'approvals.approve'], filters: ['customer'],
  drills: { leads, quotations, orders, invoices, receipts, workOrders, requisitions, purchaseOrders, grns, shipments, gatePasses, machines, ncrs, approvals, stock },
  async build(ctx) {
    const prev = previous(ctx);
    /* Nothing in this section depends on anything else in it, so it all goes in one wave.
       Each extra step used to cost a whole round trip to the database — invisible when the
       database is on the same machine, a quarter of a second each when it is not. */
    const wantsCash = ctx.has('accounts.read', 'admin.read');
    const p_kpis = ctx.safe('kpis', async () => {
      const [rev, revP, booked, bookedP, book, coll, collP, overdue, otd, pend, mine, cash] = await Promise.all([
        sumOf(ctx, invoices, { view: 'all' }, INV_VALUE), sumOf(prev, invoices, { view: 'all' }, INV_VALUE), sumOf(ctx, orders, { view: 'booked' }, SO_VALUE), sumOf(prev, orders, { view: 'booked' }, SO_VALUE),
        orderBook(ctx), sumOf(ctx, receipts, { view: 'all' }, '$amount'), sumOf(prev, receipts, { view: 'all' }, '$amount'), sumOf(ctx, invoices, { view: 'overdue' }, '$outstanding'),
        onTime(ctx), countOf(ctx, approvals, { view: 'all' }),
        countOf(ctx, approvals, { view: 'mine' }).catch(() => 0),
        wantsCash ? moneyIds().then(ledgerNet) : null,
      ]);
      const live = book.filter((o) => o.pendingValue > 0.005);
      const out = [
        kpi('revenue', 'Revenue', rev.value, { format: 'money', sub: `${rev.count} invoices`, delta: delta(ctx, rev.value, revP.value), drill: drill('invoices', { view: 'all' }), hint: 'Taxable value of tax invoices posted in the period.' }),
        kpi('booked', 'Orders booked', booked.value, { format: 'money', sub: `${booked.count} orders`, delta: delta(ctx, booked.value, bookedP.value), drill: drill('orders', { view: 'booked' }) }),
        kpi('book', 'Order book', r2(live.reduce((t, o) => t + o.pendingValue, 0)), { format: 'money', sub: `${live.length} orders to invoice`, drill: drill('orders', { view: 'open' }) }),
        kpi('collected', 'Collections', coll.value, { format: 'money', delta: delta(ctx, coll.value, collP.value), drill: drill('receipts', { view: 'all' }) }),
        kpi('overdue', 'Overdue receivables', overdue.value, { format: 'money', sub: `${overdue.count} invoices`, tone: overdue.value ? 'alert' : 'good', drill: drill('invoices', { view: 'overdue' }) }),
        kpi('otd', 'On-time delivery', otd.pct, { format: 'pct', sub: `${otd.onTime} of ${otd.dated} dated shipments`, drill: drill('shipments', { view: 'all' }) }),
        kpi('approvals', 'Pending approvals', pend, { sub: mine ? `${mine} waiting on you` : 'none waiting on you', tone: mine ? 'warn' : null, drill: drill('approvals', { view: 'all' }) }),
      ];
      if (wantsCash) {
        out.splice(5, 0, kpi('cash', 'Cash and bank', cash.net, { format: 'money', sub: 'bank and cash accounts', link: '/dashboards/finance' }));
      }
      return out;
    });

    const p_flow = ctx.safe('flow', async () => {
      /* The two derived views and the twelve step counts are independent of each other. */
      const [d, book, l, q, so, bom, pr, po, qc, floor, testing, toInv, pay, service] = await Promise.all([
        derived(ctx), orderBook(ctx),
        countOf(ctx, leads, { view: 'open' }), countOf(ctx, quotations, { view: 'open' }), countOf(ctx, orders, { view: 'draft' }),
        countOf(ctx, workOrders, { view: 'bomPending' }), countOf(ctx, requisitions, { view: 'toOrder' }), countOf(ctx, purchaseOrders, { view: 'open' }),
        countOf(ctx, grns, { view: 'qcPending' }), countOf(ctx, workOrders, { view: 'floor' }), countOf(ctx, workOrders, { view: 'testing' }),
        countOf(ctx, orders, { view: 'toInvoice' }), sumOf(ctx, invoices, { view: 'outstanding' }, '$outstanding'), countOf(ctx, gatePasses, { view: 'serviceOpen' }),
      ]);
      const engineering = d.filter((x) => atStep(x.current?.code, ['O2C-2'])).length;
      const ready = book.filter((o) => o.bucket === 'READY').length;
      return { title: 'Order to cash, end to end', hint: 'What waits at each step across the plant now. Click a step for its records.', steps: [
        step('lead', 'Lead', l, drill('leads', { view: 'open' })),
        step('quotation', 'Quotation', q, drill('quotations', { view: 'open' })),
        step('so', 'Sales order', so, drill('orders', { view: 'draft' }), { hint: 'To confirm' }),
        step('engineering', 'Engineering', engineering, drill('orders', { o2c: 'O2C-2' })),
        step('bom', 'BOM', bom, drill('workOrders', { view: 'bomPending' }), { hint: 'Work orders waiting for an approved BOM' }),
        step('purchase', 'Purchase', pr, drill('requisitions', { view: 'toOrder' }), { hint: 'Requisitions to order' }),
        step('receipt', 'Material receipt', po, drill('purchaseOrders', { view: 'open' }), { hint: 'POs with material awaited' }),
        step('quality', 'Incoming quality', qc, drill('grns', { view: 'qcPending' })),
        step('production', 'Production', floor, drill('workOrders', { view: 'floor' })),
        step('testing', 'Testing', testing, drill('workOrders', { view: 'testing' })),
        step('dispatch', 'Dispatch', ready, drill('orders', { view: 'open', bucket: 'READY' }), { hint: 'QC passed, to dispatch' }),
        step('invoice', 'Invoice', toInv, drill('orders', { view: 'toInvoice' }), { hint: 'Dispatched, not fully invoiced' }),
        step('payment', 'Payment', pay.count, drill('invoices', { view: 'outstanding' }), { value: pay.value }),
        step('service', 'After-sales', service, drill('gatePasses', { view: 'serviceOpen' }), { hint: 'Warranty, replacement and repair jobs open' }),
      ] };
    });

    const p_departments = ctx.safe('departments', async () => {
      const { catalogue } = await import('./index.js');
      const open = new Set(catalogue(ctx.user).map((d) => d.id));
      return Promise.all(DEPARTMENTS.filter((d) => open.has(d.id)).map(async (d) => ({
        id: d.id, title: d.title, link: `/dashboards/${d.id}`,
        figures: await Promise.all(d.figures.map(async ([label, fn, format, tone]) => { const value = await fn(ctx).catch(() => null); return { label, value, format, tone: value ? (tone || null) : (tone ? 'good' : null) }; })),
      })));
    });

    /* The sections are independent, so they are started together and read as they
       arrive: the screen waits for the slowest, not for the sum of all of them. */
    const p_trend = ctx.safe('trend', () => trendOf(ctx, {
      title: 'Orders, revenue and collections each month', format: 'money',
      series: [
        { key: 'booked', label: 'Orders booked', model: 'SalesOrder', match: { deletedAt: null, status: { $ne: 'CANCELLED' } }, date: 'confirmedAt', value: SO_VALUE, drill: drill('orders', { view: 'booked' }) },
        { key: 'revenue', label: 'Revenue', model: 'SalesInvoice', match: { status: 'POSTED' }, date: 'date', value: INV_VALUE, drill: drill('invoices', { view: 'all' }) },
        { key: 'collected', label: 'Collections', model: 'CustomerReceipt', match: { status: 'POSTED' }, date: 'date', value: '$amount', drill: drill('receipts', { view: 'all' }) },
      ],
    }));
    const p_planActual = ctx.safe('planActual', () => plannedVsBuilt(ctx));
    const p_breakdowns = Promise.all([
      ctx.safe('book', () => bookByCategory(ctx)),
      ctx.safe('ageing', () => ageing(ctx)),
      ctx.safe('approvals', async () => {
        const rows = await agg('ApprovalRequest', [{ $match: { status: 'PENDING', entityType: { $ne: 'WorkOrder' } } }, { $group: { _id: '$entityType', n: { $sum: 1 } } }, { $sort: { n: -1 } }]);
        return { key: 'approvals', title: 'Approvals waiting by document', format: 'count', kind: 'bars', items: rows.map((r) => ({ key: r._id, label: words(String(r._id).replace(/([a-z])([A-Z])/g, '$1_$2')), value: r.n, drill: drill('approvals', { view: 'all', types: r._id }) })) };
      }),
    ]).then((xs) => xs.filter(Boolean));

    const p_lists = Promise.all([
      ctx.safe('approvals', async () => {
        const l = await sample(ctx, 'approvals', approvals, { view: 'all', title: 'Pending approvals', columns: ['number', 'type', 'amount', 'days', 'step', 'sla'], sort: { createdAt: 1 }, empty: 'Nothing is waiting for approval.' });
        return l;
      }),
      ctx.safe('delayed', () => sample(ctx, 'orders', orders, { view: 'delayed', title: 'Delayed orders', columns: ['number', 'party', 'due', 'late', 'value', 'status'], sort: { promisedDate: 1 }, empty: 'No order is past its committed date.' })),
      ctx.safe('recent', () => sample(ctx, 'orders', orders, { view: 'booked', title: 'Recent orders', columns: ['number', 'party', 'date', 'value', 'status'], sort: { confirmedAt: -1 } })),
      ctx.safe('alerts', () => criticalAlerts(ctx)),
    ]).then((xs) => xs.filter(Boolean));

    const p_attention = ctx.safe('attention', async () => {
      const [_c0, _c1, _c2, _c3, _c4, _c5, _c6, _c7] = await Promise.all([
        countOf(ctx, approvals, { view: 'mine' }).catch(() => 0),
        countOf(ctx, orders, { view: 'delayed' }),
        countOf(ctx, workOrders, { view: 'shortage' }),
        countOf(ctx, purchaseOrders, { view: 'overdue' }),
        countOf(ctx, invoices, { view: 'overdue' }),
        countOf(ctx, ncrs, { view: 'open' }),
        countOf(ctx, machines, { view: 'down' }),
        countOf(ctx, orders, { view: 'toInvoice' }),
      ]);
      return [
      notice('approvals waiting on you', { tone: 'warn', count: _c0, drill: drill('approvals', { view: 'mine' }) }),
      notice('orders past their committed delivery date', { tone: 'alert', count: _c1, drill: drill('orders', { view: 'delayed' }) }),
      notice('work orders short of material', { tone: 'alert', count: _c2, drill: drill('workOrders', { view: 'shortage' }) }),
      notice('purchase orders past their expected date', { tone: 'warn', count: _c3, drill: drill('purchaseOrders', { view: 'overdue' }) }),
      notice('invoices overdue for payment', { tone: 'alert', count: _c4, drill: drill('invoices', { view: 'overdue' }) }),
      notice('open NCRs', { tone: 'warn', count: _c5, drill: drill('ncrs', { view: 'open' }) }),
      notice('machines down', { tone: 'alert', count: _c6, drill: drill('machines', { view: 'down' }) }),
      notice('dispatched orders not fully invoiced', { tone: 'warn', count: _c7, drill: drill('orders', { view: 'toInvoice' }) }),
    ];
    });

    /* Every section above was started, none awaited. The screen now waits for the slowest
       one rather than for all of them added together. */
    const [kpis, flow, departments, trend, planActual, breakdowns, lists, attention] = await Promise.all([
      p_kpis, p_flow, p_departments, p_trend, p_planActual, p_breakdowns, p_lists, p_attention,
    ]);
    return { kpis, flow, departments, trend, planActual, breakdowns, lists, attention };
  },
};

/** The worst of each module in one list: what, which record, since when. */
async function criticalAlerts(ctx) {
  const pick = async (label, d, params, sort, when, amount) => {
    const m = M(d.model);
    if (!m) return [];
    let q = m.find(await d.match(ctx, params)).select(d.select || '').sort(sort).limit(4).maxTimeMS(LIMIT_MS);
    if (d.populate) q = q.populate(d.populate);
    return (await q.lean()).map((doc) => { const r = d.row(doc, null, ctx); return { what: label, ref: r.number || r.code || null, party: r.party || r.name || r.machine || null, when: when(r, doc), amount: amount ? amount(r) : null, _link: r._link }; });
  };
  const groups = await Promise.all([
    pick('Machine down', machines, { view: 'down' }, { updatedAt: 1 }, (r, d) => d.updatedAt),
    pick('Critical NCR open', ncrs, { view: 'critical' }, { createdAt: 1 }, (r, d) => d.createdAt),
    pick('Invoice over 90 days overdue', invoices, { view: 'outstanding', bucket: 'D90_PLUS' }, { dueDate: 1 }, (r) => r.due, (r) => r.outstanding),
    pick('Order over 30 days late', orders, { view: 'delayed' }, { promisedDate: 1 }, (r) => r.due, (r) => r.value).then((rows) => rows.filter((x) => x.when && (ctx.period.now - new Date(x.when)) > 30 * 864e5)),
    pick('Purchase order late', purchaseOrders, { view: 'overdue' }, { expectedDate: 1 }, (r) => r.expected, (r) => r.value),
  ]);
  const rows = groups.flat().slice(0, 10);
  const l = list('alerts', 'Critical alerts', { kind: 'alerts', columns: [{ key: 'what', label: 'Alert', format: 'text' }, { key: 'ref', label: 'Record', format: 'text' }, { key: 'party', label: 'Party / machine', format: 'text' }, { key: 'when', label: 'Since / due', format: 'date' }, { key: 'amount', label: 'Amount', format: 'money' }], rows, empty: 'Nothing critical right now.' });
  l.total = groups.flat().length;
  return l;
}

export default [command];
