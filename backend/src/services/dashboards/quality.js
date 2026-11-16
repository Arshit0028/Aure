import { r2, pct, kpi, drill, notice, previous, delta, words, fold, find, agg, S, isId, oid } from './kit.js';
import { inspections, ncrs, reworks, incomingInspections, grns, workOrders, shipments, orders, DISPATCH_STEPS } from './drills.js';
import { countOf, groupOf, sample, trendOf, orderBook, onTime } from './common.js';

/**
 * Quality and Dispatch.
 */

const step = (key, label, count, d, { value = null, hint = null, tone = null } = {}) => ({ key, label, count, value, tone: tone || (count ? null : 'muted'), hint, drill: d });
const oidOf = (v) => (isId(v) ? oid(v) : null);

/** Inspected, rejected and rework quantity at in-process and final inspections recorded in the period. */
async function inspectionTotals(ctx) {
  const match = { status: 'POSTED', date: { $gte: ctx.period.from, $lt: ctx.period.to }, ...(ctx.filters.item ? { item: oidOf(ctx.filters.item) } : {}) };
  const [r] = await agg('Inspection', [{ $match: match }, { $group: { _id: null, n: { $sum: 1 }, pass: { $sum: { $cond: [{ $eq: ['$verdict', 'PASS'] }, 1, 0] } }, judged: { $sum: { $cond: [{ $in: ['$verdict', ['PASS', 'FAIL', 'PARTIAL']] }, 1, 0] } },
    acc: { $sum: { $ifNull: ['$acceptedQty', 0] } }, rej: { $sum: { $ifNull: ['$rejectedQty', 0] } }, rw: { $sum: { $ifNull: ['$reworkQty', 0] } } } }]);
  const qty = (r?.acc || 0) + (r?.rej || 0) + (r?.rw || 0);
  return { inspections: r?.n || 0, passRate: pct(r?.pass || 0, r?.judged || 0), pass: r?.pass || 0, judged: r?.judged || 0, qty: r2(qty), bad: r2((r?.rej || 0) + (r?.rw || 0)), badRate: pct((r?.rej || 0) + (r?.rw || 0), qty) };
}

/* ======================================================================= Quality */

const quality = {
  id: 'quality', title: 'Quality', subtitle: 'Incoming, in-process and final inspection, NCR and CAPA, supplier quality', group: 'Quality & dispatch', icon: 'ShieldCheck',
  perms: ['quality.read'], filters: ['item', 'supplier'],
  drills: { inspections, ncrs, reworks, incomingInspections, grns, workOrders },
  async build(ctx) {
    const prev = previous(ctx);
    const kpis = await ctx.safe('kpis', async () => {
      const [t, tP, inc, pending, testing, open, critical, capa, rw, supplierNcr] = await Promise.all([
        inspectionTotals(ctx), inspectionTotals(prev),
        agg('IncomingInspection', [{ $match: { inspectedAt: { $gte: ctx.period.from, $lt: ctx.period.to }, ...(ctx.filters.supplier ? { supplier: oidOf(ctx.filters.supplier) } : {}) } }, { $unwind: '$lines' }, { $group: { _id: null, rec: { $sum: '$lines.receivedQty' }, rej: { $sum: '$lines.rejectedQty' } } }]),
        countOf(ctx, inspections, { view: 'pending' }), countOf(ctx, workOrders, { view: 'testing' }), countOf(ctx, ncrs, { view: 'open' }), countOf(ctx, ncrs, { view: 'critical' }),
        countOf(ctx, ncrs, { view: 'capaOpen' }), countOf(ctx, reworks, { view: 'open' }), countOf(ctx, ncrs, { view: 'supplier' }),
      ]);
      const incRate = pct(inc[0]?.rej || 0, inc[0]?.rec || 0);
      return [
        kpi('inspections', 'Inspections recorded', t.inspections, { sub: 'in-process and final', delta: delta(ctx, t.inspections, tP.inspections, 'flat'), drill: drill('inspections', { view: 'recorded' }) }),
        kpi('pass', 'First-time pass rate', t.passRate, { format: 'pct', sub: `${t.pass} of ${t.judged} passed`, tone: t.passRate == null ? null : t.passRate >= 95 ? 'good' : t.passRate >= 85 ? 'warn' : 'alert', drill: drill('inspections', { view: 'failed' }) }),
        kpi('reject', 'Rejection and rework', t.badRate, { format: 'pct', sub: `${t.bad} of ${t.qty} units`, tone: t.badRate == null ? null : t.badRate <= 2 ? 'good' : 'warn', delta: t.badRate != null && tP.badRate != null ? { pct: r2(t.badRate - tP.badRate), unit: 'pts', label: delta(ctx, 0, 0).label, good: 'down' } : null, drill: drill('inspections', { view: 'failed' }) }),
        kpi('incoming', 'Incoming rejection', incRate, { format: 'pct', sub: `${r2(inc[0]?.rej || 0)} of ${r2(inc[0]?.rec || 0)} received`, tone: incRate == null ? null : incRate <= 2 ? 'good' : 'warn', drill: drill('incomingInspections', { view: 'failed' }) }),
        kpi('pending', 'Inspections pending', pending + testing, { tone: pending + testing ? 'warn' : 'good', sub: `${testing} built, waiting for final testing`, drill: drill('inspections', { view: 'pending' }) }),
        kpi('ncr', 'Open NCRs', open, { tone: critical ? 'alert' : open ? 'warn' : 'good', sub: `${critical} critical`, drill: drill('ncrs', { view: 'open' }) }),
        kpi('capa', 'CAPA pending', capa, { tone: capa ? 'warn' : 'good', sub: 'open NCRs without corrective and preventive action', drill: drill('ncrs', { view: 'capaOpen' }) }),
        kpi('rework', 'Rework open', rw, { tone: rw ? 'warn' : null, drill: drill('reworks', { view: 'open' }) }),
        supplierNcr ? kpi('supplier', 'Supplier NCRs', supplierNcr, { sub: 'raised in the period', drill: drill('ncrs', { view: 'supplier' }) }) : null,
      ];
    });
    const flow = await ctx.safe('flow', async () => {
      const [inc, inproc, finalQ, rw, ncr, capa, ret] = await Promise.all([
        countOf(ctx, grns, { view: 'qcPending' }), countOf(ctx, inspections, { view: 'pending', stage: 'IN_PROCESS' }), countOf(ctx, workOrders, { view: 'testing' }),
        countOf(ctx, reworks, { view: 'open' }), countOf(ctx, ncrs, { view: 'open' }), countOf(ctx, ncrs, { view: 'capaOpen' }), countOf(ctx, incomingInspections, { view: 'toReturn' }),
      ]);
      return { title: 'Quality gates', hint: 'Open now at each gate.', steps: [
        step('incoming', 'Incoming', inc, drill('grns', { view: 'qcPending' }), { hint: 'GRNs waiting for inspection' }),
        step('inprocess', 'In-process', inproc, drill('inspections', { view: 'pending', stage: 'IN_PROCESS' })),
        step('final', 'Final testing', finalQ, drill('workOrders', { view: 'testing' })),
        step('rework', 'Rework', rw, drill('reworks', { view: 'open' })),
        step('ncr', 'NCR', ncr, drill('ncrs', { view: 'open' })),
        step('capa', 'CAPA', capa, drill('ncrs', { view: 'capaOpen' })),
        step('supplier', 'Supplier quality', ret, drill('incomingInspections', { view: 'toReturn' }), { hint: 'Rejected material to return' }),
        { key: 'complaints', label: 'Customer complaints', count: null, value: null, tone: 'muted', hint: 'Not recorded in the ERP', drill: null },
      ] };
    });
    const im = ctx.filters.item ? { item: oidOf(ctx.filters.item) } : {};
    const p_trend = ctx.safe('trend', () => trendOf(ctx, {
      title: 'Quantity inspected, rejected and reworked each month', format: 'qty',
      series: [
        { key: 'accepted', label: 'Accepted', model: 'Inspection', match: { status: 'POSTED', ...im }, date: 'date', value: { $ifNull: ['$acceptedQty', 0] }, drill: drill('inspections', { view: 'all' }) },
        { key: 'rejected', label: 'Rejected', model: 'Inspection', match: { status: 'POSTED', ...im }, date: 'date', value: { $ifNull: ['$rejectedQty', 0] }, drill: drill('inspections', { view: 'failed' }) },
        { key: 'rework', label: 'Rework', model: 'Inspection', match: { status: 'POSTED', ...im }, date: 'date', value: { $ifNull: ['$reworkQty', 0] }, drill: drill('inspections', { view: 'failed' }) },
      ],
    }));
    const p_breakdowns = Promise.all([
      ctx.safe('stage', async () => {
        const rows = await groupOf(ctx, inspections, { view: 'all' }, 'stage');
        return { key: 'stage', title: 'Inspections by stage', format: 'count', kind: 'donut', items: rows.map((r) => ({ key: r.key, label: words(r.key), value: r.value, drill: drill('inspections', { view: 'all', stage: r.key }) })) };
      }),
      ctx.safe('characteristic', async () => {
        const match = await inspections.match(ctx, { view: 'all' });
        const rows = await agg('Inspection', [{ $match: match }, { $unwind: '$results' }, { $match: { 'results.verdict': 'FAIL' } }, { $group: { _id: '$results.characteristic', n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 20 }]);
        if (!rows.length) return null;
        return { key: 'characteristic', title: 'Top failing checks', hint: 'Characteristics recorded as failed at inspections in the period.', format: 'count', kind: 'bars', items: fold(rows.map((r) => ({ key: String(r._id || 'NONE'), label: r._id || 'Not named', value: r.n })), 8), drill: drill('inspections', { view: 'failed' }) };
      }),
      ctx.safe('severity', async () => {
        const rows = await groupOf(ctx, ncrs, { view: 'all' }, 'severity');
        return { key: 'severity', title: 'NCRs raised by severity', format: 'count', kind: 'bars', items: rows.map((r) => ({ key: r.key, label: words(r.key), value: r.value, drill: drill('ncrs', { view: 'all', severity: r.key }) })) };
      }),
    ]).then((xs) => xs.filter(Boolean));
    const p_lists = Promise.all([
      ctx.safe('pending', () => sample(ctx, 'inspections', inspections, { view: 'pending', title: 'Inspections waiting to be recorded', columns: ['number', 'stage', 'ref', 'item', 'date'], sort: { date: 1 }, empty: 'No inspection is pending.' })),
      ctx.safe('overdue', () => sample(ctx, 'ncrs', ncrs, { view: 'overdue', title: 'Delayed: NCRs past their due date', columns: ['number', 'severity', 'defect', 'source', 'due', 'capa'], sort: { dueDate: 1 }, empty: 'No NCR is overdue.' })),
      ctx.safe('recent', () => sample(ctx, 'inspections', inspections, { view: 'all', title: 'Recent inspections', columns: ['number', 'stage', 'ref', 'date', 'accepted', 'rejected', 'verdict'], sort: { date: -1 } })),
      ctx.safe('critical', () => sample(ctx, 'ncrs', ncrs, { view: 'critical', title: 'Critical NCRs open', kind: 'alerts', columns: ['number', 'defect', 'source', 'qty', 'capa'], empty: 'No critical NCR is open.' })),
    ]).then((xs) => xs.filter(Boolean));
    const p_attention = ctx.safe('attention', async () => {
      const [_c0, _c1, _c2, _c3, _c4, _c5] = await Promise.all([
        countOf(ctx, ncrs, { view: 'critical' }),
        countOf(ctx, ncrs, { view: 'overdue' }),
        countOf(ctx, ncrs, { view: 'capaOpen' }),
        countOf(ctx, workOrders, { view: 'testing' }),
        countOf(ctx, grns, { view: 'qcPending' }),
        countOf(ctx, incomingInspections, { view: 'toReturn' }),
      ]);
      return [
      notice('critical NCRs open', { tone: 'alert', count: _c0, drill: drill('ncrs', { view: 'critical' }) }),
      notice('NCRs past their due date', { tone: 'alert', count: _c1, drill: drill('ncrs', { view: 'overdue' }) }),
      notice('open NCRs without CAPA', { tone: 'warn', count: _c2, drill: drill('ncrs', { view: 'capaOpen' }) }),
      notice('built work orders waiting for final testing', { tone: 'warn', count: _c3, drill: drill('workOrders', { view: 'testing' }) }),
      notice('GRNs waiting for incoming inspection', { tone: 'warn', count: _c4, drill: drill('grns', { view: 'qcPending' }) }),
      notice('rejected lots to return to the vendor', { tone: 'info', count: _c5, drill: drill('incomingInspections', { view: 'toReturn' }) }),
    ];
    });

    /* Independent of each other, so they are started together and read as a group:
       the screen waits for the slowest, not for the sum of them all. */
    const [trend, breakdowns, lists, attention] = await Promise.all([p_trend, p_breakdowns, p_lists, p_attention]);

    return { kpis, flow, trend, breakdowns, lists, attention,
      notes: ['Customer complaints are not recorded in the ERP yet — there is no complaint register to count. CAPA is read from the corrective and preventive action on each NCR.'] };
  },
};

/* ======================================================================= Dispatch */

const dispatch = {
  id: 'dispatch', title: 'Dispatch', subtitle: 'Ready stock, packing to proof of delivery, on-time performance', group: 'Quality & dispatch', icon: 'Truck',
  perms: ['dispatch.read'], filters: ['customer'],
  drills: { shipments, orders, workOrders },
  async build(ctx) {
    const prev = previous(ctx);
    const kpis = await ctx.safe('kpis', async () => {
      const [sent, sentP, otd, book, planned, late, transit, delivered, toInv, today] = await Promise.all([
        countOf(ctx, shipments, { view: 'all' }), countOf(prev, shipments, { view: 'all' }), onTime(ctx), orderBook(ctx),
        countOf(ctx, shipments, { view: 'planned' }), countOf(ctx, shipments, { view: 'late' }), countOf(ctx, shipments, { step: 'IN_TRANSIT' }),
        countOf(ctx, shipments, { view: 'delivered' }), countOf(ctx, shipments, { step: 'INVOICE' }), countOf(ctx, shipments, { view: 'today' }),
      ]);
      const ready = book.filter((o) => o.bucket === 'READY').length;
      return [
        kpi('sent', 'Shipments dispatched', sent, { sub: `${today} left today`, delta: delta(ctx, sent, sentP), drill: drill('shipments', { view: 'all' }) }),
        kpi('otd', 'On-time dispatch', otd.pct, { format: 'pct', sub: `${otd.onTime} of ${otd.dated} with a committed date`, tone: otd.pct == null ? null : otd.pct >= 90 ? 'good' : otd.pct >= 75 ? 'warn' : 'alert', drill: drill('shipments', { view: 'all' }) }),
        kpi('ready', 'Orders ready to dispatch', ready, { sub: 'QC passed, not fully dispatched', drill: drill('orders', { view: 'open', bucket: 'READY' }) }),
        kpi('planned', 'Shipments planned', planned, { drill: drill('shipments', { view: 'planned' }) }),
        kpi('late', 'Late shipments', late, { tone: late ? 'alert' : 'good', sub: 'past planned date', drill: drill('shipments', { view: 'late' }) }),
        kpi('toInvoice', 'Challans without invoice', toInv, { tone: toInv ? 'warn' : null, drill: drill('shipments', { step: 'INVOICE' }) }),
        kpi('transit', 'In transit', transit, { drill: drill('shipments', { step: 'IN_TRANSIT' }) }),
        kpi('delivered', 'Delivered (POD)', delivered, { tone: 'good', sub: 'in the period', drill: drill('shipments', { view: 'delivered' }) }),
      ];
    });
    const flow = await ctx.safe('flow', async () => {
      const book = await orderBook(ctx);
      const ready = book.filter((o) => o.bucket === 'READY').length;
      const counts = await Promise.all(DISPATCH_STEPS.map((s) => countOf(ctx, shipments, { step: s.key })));
      return { title: 'Dispatch flow', hint: 'QC-passed orders, then shipments at each step now.', steps: [
        step('ready', 'QC passed', ready, drill('orders', { view: 'open', bucket: 'READY' })),
        ...DISPATCH_STEPS.map((s, i) => step(s.key, s.label, counts[i], drill('shipments', { step: s.key }))),
      ] };
    });
    const planActual = await ctx.safe('planActual', async () => {
      const months = ctx.period.months.slice(-6);
      const rows = await agg('Shipment', [
        { $match: { status: { $ne: 'CANCELLED' }, plannedDate: { $gte: months[0].start, $lt: months.at(-1).end }, ...(ctx.filters.customer ? { customer: oidOf(ctx.filters.customer) } : {}) } },
        { $group: { _id: { $dateToString: { date: '$plannedDate', format: '%Y-%m', timezone: 'Asia/Kolkata' } }, plan: { $sum: 1 },
          actual: { $sum: { $cond: [{ $and: [{ $in: ['$status', ['POSTED', 'COMPLETED']] }, { $ne: ['$dispatchedAt', null] }, { $lte: [{ $dateTrunc: { date: '$dispatchedAt', unit: 'day', timezone: 'Asia/Kolkata' } }, { $dateTrunc: { date: '$plannedDate', unit: 'day', timezone: 'Asia/Kolkata' } }] }] }, 1, 0] } } } },
      ]);
      const by = new Map(rows.map((r) => [r._id, r]));
      return { title: 'Shipments planned vs dispatched on plan', hint: 'Plan: shipments with a planned date in the month. Actual: of those, dispatched on or before the planned date.', format: 'count', planLabel: 'Planned', actualLabel: 'On plan',
        rows: months.map((m) => ({ key: m.key, label: m.label, plan: by.get(m.key)?.plan || 0, actual: by.get(m.key)?.actual || 0, drill: drill('shipments', { view: 'all', month: m.key }) })) };
    });
    const cm = ctx.filters.customer ? { customer: oidOf(ctx.filters.customer) } : {};
    const p_trend = ctx.safe('trend', () => trendOf(ctx, {
      title: 'Shipments dispatched and delivered each month', format: 'count',
      series: [
        { key: 'dispatched', label: 'Dispatched', model: 'Shipment', match: { status: { $in: ['POSTED', 'COMPLETED'] }, ...cm }, date: 'dispatchedAt', drill: drill('shipments', { view: 'all' }) },
        { key: 'delivered', label: 'Delivered', model: 'Shipment', match: { transitStatus: 'DELIVERED', ...cm }, date: 'deliveredAt', drill: drill('shipments', { view: 'delivered' }) },
      ],
    }));
    const p_breakdowns = Promise.all([
      ctx.safe('customer', async () => {
        const rows = await groupOf(ctx, shipments, { view: 'all' }, 'customer');
        const names = new Map((rows.length ? await find('Customer', { _id: { $in: rows.map((r) => r.key).filter((k) => k !== 'NONE') } }, { select: 'name', limit: 60 }) : []).map((d) => [S(d._id), d.name]));
        return { key: 'customer', title: 'Shipments by customer', format: 'count', kind: 'bars', items: fold(rows.map((r) => ({ key: r.key, label: names.get(r.key) || 'Not set', value: r.value, drill: drill('shipments', { view: 'all', customer: r.key }) })), 8) };
      }),
      ctx.safe('mode', async () => {
        const rows = await groupOf(ctx, shipments, { view: 'all' }, 'mode');
        return { key: 'mode', title: 'Shipments by transport mode', format: 'count', kind: 'donut', items: rows.map((r) => ({ key: r.key, label: words(r.key) || 'Not set', value: r.value })), drill: drill('shipments', { view: 'all' }) };
      }),
      ctx.safe('transit', async () => {
        const rows = await groupOf(ctx, shipments, { view: 'all' }, 'transitStatus');
        return { key: 'transit', title: 'Dispatched in the period: where they are', format: 'count', kind: 'bars', items: rows.map((r) => ({ key: r.key, label: words(r.key === 'NONE' ? 'NOT_STARTED' : r.key), value: r.value, drill: drill('shipments', { view: 'all', transit: r.key === 'NONE' ? 'NOT_STARTED' : r.key }) })) };
      }),
    ]).then((xs) => xs.filter(Boolean));
    const p_lists = Promise.all([
      ctx.safe('planned', () => sample(ctx, 'shipments', shipments, { view: 'planned', title: 'Planned shipments', columns: ['number', 'so', 'party', 'planned', 'status'], sort: { plannedDate: 1 }, empty: 'No shipment is planned.' })),
      ctx.safe('late', () => sample(ctx, 'shipments', shipments, { view: 'late', title: 'Delayed: past planned date', columns: ['number', 'so', 'party', 'planned'], sort: { plannedDate: 1 }, empty: 'No planned shipment is late.' })),
      ctx.safe('recent', () => sample(ctx, 'shipments', shipments, { view: 'all', title: 'Recent dispatches', columns: ['number', 'so', 'party', 'dispatched', 'vehicle', 'invoice', 'transit'], sort: { dispatchedAt: -1 } })),
      ctx.safe('delayed', () => sample(ctx, 'shipments', shipments, { view: 'transitDelayed', title: 'Critical: delayed in transit', kind: 'alerts', columns: ['number', 'so', 'party', 'dispatched', 'vehicle'], empty: 'No shipment is delayed in transit.' })),
    ]).then((xs) => xs.filter(Boolean));
    const p_attention = ctx.safe('attention', async () => {
      const [_c0, _c1, _c2, _c3, _c4] = await Promise.all([
        countOf(ctx, shipments, { view: 'late' }),
        countOf(ctx, shipments, { step: 'INVOICE' }),
        countOf(ctx, shipments, { step: 'GATE_OUT' }),
        countOf(ctx, shipments, { view: 'transitDelayed' }),
        countOf(ctx, shipments, { step: 'CLEARANCE' }),
      ]);
      return [
      notice('planned shipments past their date', { tone: 'alert', count: _c0, drill: drill('shipments', { view: 'late' }) }),
      notice('challans issued without a tax invoice', { tone: 'warn', count: _c1, drill: drill('shipments', { step: 'INVOICE' }) }),
      notice('invoiced shipments waiting for gate-out', { tone: 'warn', count: _c2, drill: drill('shipments', { step: 'GATE_OUT' }) }),
      notice('shipments delayed in transit', { tone: 'alert', count: _c3, drill: drill('shipments', { view: 'transitDelayed' }) }),
      notice('packed shipments waiting for clearance', { tone: 'info', count: _c4, drill: drill('shipments', { step: 'CLEARANCE' }) }),
    ];
    });

    /* Independent of each other, so they are started together and read as a group:
       the screen waits for the slowest, not for the sum of them all. */
    const [trend, breakdowns, lists, attention] = await Promise.all([p_trend, p_breakdowns, p_lists, p_attention]);

    return { kpis, flow, planActual, trend, breakdowns, lists, attention };
  },
};

export default [quality, dispatch];
