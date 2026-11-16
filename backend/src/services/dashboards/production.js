import { r2, pct, kpi, drill, notice, previous, delta, words, fold, find, agg, count, S, isId, oid, dayNo } from './kit.js';
import {
  workOrders, productionEntries, boms, designRevisions, costingRequests, costCloses, woBomChanges, orders, lifecycles, requisitions, stock,
  FLOW_STEPS, flowStep, BUILT, OPEN_WO,
} from './drills.js';
import { countOf, sumOf, groupOf, sample, trendOf, approvalsFor, pendingApprovals, derived, orderBook } from './common.js';
import { dueVsDispatched } from './sales.js';

/**
 * Making it: Production, PPC (planning and control), Engineering / Design, Projects.
 */

const step = (key, label, count, d, { value = null, hint = null, tone = null } = {}) => ({ key, label, count, value, tone: tone || (count ? null : 'muted'), hint, drill: d });
const oidOf = (v) => (isId(v) ? oid(v) : null);
const named = async (model, ids, label = (d) => d.name || d.code) => new Map((ids.length ? await find(model, { _id: { $in: ids } }, { select: 'name code sku', limit: 100 }) : []).map((d) => [S(d._id), label(d)]));
const woFilter = (ctx) => ({ ...(ctx.filters.item ? { item: oidOf(ctx.filters.item) } : {}), ...(ctx.filters.customer ? { customer: oidOf(ctx.filters.customer) } : {}) });
/** Folds the "not set" group into the field's default (a missing priority is NORMAL). */
const merge = (rows, into) => {
  const out = new Map();
  for (const r of rows) { const k = r.key === 'NONE' ? into : r.key; const c = out.get(k) || { key: k, value: 0, count: 0 }; c.value = r2(c.value + r.value); c.count += r.count; out.set(k, c); }
  return [...out.values()].sort((a, b) => b.value - a.value);
};
const PE_FINAL = { status: 'POSTED', $or: [{ isFinalOperation: true }, { operationSeq: null }] };

/** Open work orders by their step on the production flow (see drills.flowStep). */
async function productionFlow(ctx) {
  const wos = await find('WorkOrder', { ...OPEN_WO, ...woFilter(ctx) }, { select: 'productionStage releasedToProductionAt quantity operations.name operations.status operations.seq', limit: 5000 });
  const by = new Map(FLOW_STEPS.map((s) => [s.key, { n: 0, qty: 0 }]));
  for (const w of wos) { const k = flowStep(w); if (k) { const b = by.get(k); b.n += 1; b.qty = r2(b.qty + Number(w.quantity || 0)); } }
  return { title: 'Production flow', hint: 'Open work orders at each step. On the floor the step is the first routing operation not yet done, matched by name (core cutting, winding, assembly, oil filling / vacuum, testing, painting, packing); built and QC-passed orders are at testing and dispatch.',
    steps: FLOW_STEPS.map((s) => step(s.key, s.label, by.get(s.key).n, drill('workOrders', { step: s.key }), { value: by.get(s.key).qty })), valueFormat: 'qty', valueLabel: 'units' };
}

/** Planned to finish vs built, per month (work orders). */
async function plannedVsBuilt(ctx) {
  const months = ctx.period.months.slice(-6);
  const f = woFilter(ctx);
  const [plan, built] = await Promise.all([
    agg('WorkOrder', [{ $match: { status: { $ne: 'CANCELLED' }, ...f } }, { $project: { due: { $ifNull: ['$plannedEnd', '$requiredBy'] } } }, { $match: { due: { $gte: months[0].start, $lt: months.at(-1).end } } },
      { $group: { _id: { $dateToString: { date: '$due', format: '%Y-%m', timezone: 'Asia/Kolkata' } }, n: { $sum: 1 } } }]),
    agg('WorkOrder', [{ $match: { productionStage: { $in: BUILT }, ...f } }, { $project: { at: { $ifNull: ['$actualEnd', '$updatedAt'] } } }, { $match: { at: { $gte: months[0].start, $lt: months.at(-1).end } } },
      { $group: { _id: { $dateToString: { date: '$at', format: '%Y-%m', timezone: 'Asia/Kolkata' } }, n: { $sum: 1 } } }]),
  ]);
  const p = new Map(plan.map((r) => [r._id, r.n])); const b = new Map(built.map((r) => [r._id, r.n]));
  return { title: 'Work orders planned vs built', hint: 'Plan: work orders due to finish in the month (planned finish, else required-by). Actual: work orders built in the month.', format: 'count', planLabel: 'Planned', actualLabel: 'Built',
    rows: months.map((m) => ({ key: m.key, label: m.label, plan: p.get(m.key) || 0, actual: b.get(m.key) || 0, drill: drill('workOrders', { view: 'planned', month: m.key }), actualDrill: drill('workOrders', { view: 'completed', month: m.key }) })) };
}

/* ======================================================================= Production */

const production = {
  id: 'production', title: 'Production', subtitle: 'Work in progress, output, delays, material and the shop-floor flow', group: 'Production & engineering', icon: 'Factory',
  perms: ['production.read'], filters: ['item', 'customer', 'machine'],
  drills: { workOrders, productionEntries, approvals: approvalsFor(['Bom', 'WorkOrder'], ['production.read']), stock },
  async build(ctx) {
    const prev = previous(ctx);
    const p_kpis = ctx.safe('kpis', async () => {
      const mf = ctx.filters.machine ? { machine: oidOf(ctx.filters.machine) } : {};
      const peMatch = (c) => ({ ...PE_FINAL, ...mf, date: { $gte: c.period.from, $lt: c.period.to } });
      const out = async (c) => { const [r] = await agg('ProductionEntry', [{ $match: peMatch(c) }, { $group: { _id: null, ok: { $sum: '$okQty' }, scrap: { $sum: '$scrapQty' }, rw: { $sum: '$reworkQty' } } }]); return r || {}; };
      const [wip, built, builtP, planned, plannedBuilt, delayed, short, testing, o, oP, down] = await Promise.all([
        countOf(ctx, workOrders, { view: 'wip' }), countOf(ctx, workOrders, { view: 'completed' }), countOf(prev, workOrders, { view: 'completed' }),
        countOf(ctx, workOrders, { view: 'planned' }),
        workOrders.match(ctx, { view: 'planned' }).then((m) => count('WorkOrder', { $and: [m, { productionStage: { $in: BUILT } }] })),
        countOf(ctx, workOrders, { view: 'delayed' }), countOf(ctx, workOrders, { view: 'shortage' }), countOf(ctx, workOrders, { view: 'testing' }),
        out(ctx), out(prev), sumOf(ctx, productionEntries, { view: 'downtime' }, '$downtimeMinutes'),
      ]);
      const total = (o.ok || 0) + (o.scrap || 0) + (o.rw || 0);
      return [
        kpi('wip', 'Work in progress', wip, { sub: 'work orders on the floor', drill: drill('workOrders', { view: 'wip' }) }),
        kpi('built', 'Built', built, { sub: 'work orders completed in the period', delta: delta(ctx, built, builtP), drill: drill('workOrders', { view: 'completed' }) }),
        kpi('adherence', 'Plan adherence', pct(plannedBuilt, planned), { format: 'pct', sub: `${plannedBuilt} of ${planned} due in the period built`, tone: planned ? (pct(plannedBuilt, planned) >= 85 ? 'good' : 'warn') : null, drill: drill('workOrders', { view: 'planned' }) }),
        kpi('delayed', 'Delayed work orders', delayed, { tone: delayed ? 'alert' : 'good', sub: 'past planned finish', drill: drill('workOrders', { view: 'delayed' }) }),
        kpi('short', 'Short of material', short, { tone: short ? 'alert' : 'good', drill: drill('workOrders', { view: 'shortage' }) }),
        kpi('testing', 'Waiting for testing', testing, { tone: testing ? 'warn' : null, drill: drill('workOrders', { view: 'testing' }) }),
        kpi('output', 'Good output', r2(o.ok || 0), { format: 'qty', sub: 'units booked on final operations', delta: delta(ctx, o.ok || 0, oP.ok || 0), drill: drill('productionEntries', { view: 'all' }) }),
        kpi('scrap', 'Scrap and rework', pct((o.scrap || 0) + (o.rw || 0), total), { format: 'pct', sub: `${r2((o.scrap || 0) + (o.rw || 0))} of ${r2(total)} units`, tone: total ? (pct((o.scrap || 0) + (o.rw || 0), total) <= 2 ? 'good' : 'warn') : null, drill: drill('productionEntries', { view: 'all' }) }),
        down.value ? kpi('downtime', 'Downtime', down.value, { format: 'minutes', sub: `${down.count} bookings with downtime`, tone: 'warn', drill: drill('productionEntries', { view: 'downtime' }) }) : null,
      ];
    });
    const p_flow = ctx.safe('flow', () => productionFlow(ctx));
    const p_planActual = ctx.safe('planActual', () => plannedVsBuilt(ctx));
    const p_trend = ctx.safe('trend', () => trendOf(ctx, {
      title: 'Good output, scrap and rework each month', format: 'qty',
      series: [
        { key: 'ok', label: 'Good', model: 'ProductionEntry', match: PE_FINAL, date: 'date', value: '$okQty', drill: drill('productionEntries', { view: 'all' }) },
        { key: 'scrap', label: 'Scrap', model: 'ProductionEntry', match: { status: 'POSTED' }, date: 'date', value: '$scrapQty', drill: drill('productionEntries', { view: 'all' }) },
        { key: 'rework', label: 'Rework', model: 'ProductionEntry', match: { status: 'POSTED' }, date: 'date', value: '$reworkQty', drill: drill('productionEntries', { view: 'all' }) },
      ],
    }));
    const p_breakdowns = Promise.all([
      ctx.safe('stage', async () => {
        const rows = await groupOf(ctx, workOrders, { view: 'all' }, 'productionStage');
        return { key: 'stage', title: 'Open work orders by stage', format: 'count', kind: 'donut', items: fold(rows.map((r) => ({ key: r.key, label: words(r.key), value: r.value, drill: drill('workOrders', { view: 'all', stage: r.key }) })), 8) };
      }),
      ctx.safe('product', async () => {
        const rows = await groupOf(ctx, workOrders, { view: 'wip' }, 'item', '$quantity');
        const names = await named('Item', rows.map((r) => r.key).filter((k) => k !== 'NONE'), (d) => d.sku || d.name);
        return { key: 'product', title: 'Work in progress by product (qty)', format: 'qty', kind: 'bars', items: fold(rows.map((r) => ({ key: r.key, label: names.get(r.key) || 'Product', value: r.value, count: r.count, drill: drill('workOrders', { view: 'wip', item: r.key }) })), 8) };
      }),
      ctx.safe('downtime', async () => {
        const rows = await groupOf(ctx, productionEntries, { view: 'downtime' }, 'downtimeReason', '$downtimeMinutes');
        if (!rows.length) return null;
        return { key: 'downtime', title: 'Downtime by reason (minutes)', format: 'minutes', kind: 'bars', items: rows.map((r) => ({ key: r.key, label: words(r.key) || 'Not given', value: r.value, count: r.count, drill: drill('productionEntries', { view: 'downtime' }) })) };
      }),
    ]).then((xs) => xs.filter(Boolean));
    const p_lists = Promise.all([
      ctx.safe('approvals', () => pendingApprovals(ctx, 'approvals', production.drills.approvals)),
      ctx.safe('delayed', () => sample(ctx, 'workOrders', workOrders, { view: 'delayed', title: 'Delayed work orders', columns: ['number', 'product', 'so', 'stage', 'plannedEnd', 'late'], empty: 'No work order is past its planned finish.' })),
      ctx.safe('recent', () => sample(ctx, 'productionEntries', productionEntries, { view: 'all', title: 'Recent production bookings', columns: ['number', 'wo', 'date', 'op', 'ok', 'scrap', 'down'], sort: { date: -1 } })),
      ctx.safe('short', () => sample(ctx, 'workOrders', workOrders, { view: 'shortage', title: 'Critical: work orders short of material', kind: 'alerts', columns: ['number', 'product', 'so', 'required', 'stage'], sort: { requiredBy: 1 }, empty: 'No work order is short of material.' })),
    ]).then((xs) => xs.filter(Boolean));

    /* Independent of each other, so they are started together and read as a group:
       the screen waits for the slowest, not for the sum of them all. */
    const [kpis, flow, planActual, trend, breakdowns, lists] = await Promise.all([
      p_kpis, p_flow, p_planActual, p_trend, p_breakdowns, p_lists,
    ]);

    const attention = await ctx.safe('attention', async () => {
      const [_c0, _c1, _c2, _c3] = await Promise.all([
        countOf(ctx, workOrders, { view: 'delayed' }),
        countOf(ctx, workOrders, { view: 'shortage' }),
        countOf(ctx, workOrders, { view: 'testing' }),
        countOf(ctx, workOrders, { view: 'ready' }),
      ]);
      return [
      notice('approvals waiting on you', { tone: 'warn', count: lists.find((l) => l.key === 'approvals')?.mine || 0, drill: drill('approvals', { view: 'mine' }) }),
      notice('work orders past their planned finish', { tone: 'alert', count: _c0, drill: drill('workOrders', { view: 'delayed' }) }),
      notice('work orders short of material', { tone: 'alert', count: _c1, drill: drill('workOrders', { view: 'shortage' }) }),
      notice('built work orders waiting for final testing', { tone: 'warn', count: _c2, drill: drill('workOrders', { view: 'testing' }) }),
      notice('QC-passed work orders to dispatch', { tone: 'info', count: _c3, drill: drill('workOrders', { view: 'ready' }) }),
    ];
    });
    return { kpis, flow, planActual, trend, breakdowns, lists, attention };
  },
};

/* ======================================================================= PPC */

const PPC_STAGES = ['ORDER_RECEIVED', 'ENGINEERING', 'READY_FOR_PRODUCTION', 'MATERIAL_CHECK', 'MATERIAL_SHORTAGE', 'MATERIAL_READY', 'IN_PRODUCTION', 'COMPLETED', 'INSPECTION', 'QC_PASSED'];

/** Work centre load: hours still to run on open work orders (pending operations) against capacity over the next 4 weeks. */
async function workCentreLoad(ctx) {
  const days = 24;
  const [centres, load] = await Promise.all([
    find('WorkCenter', { isActive: { $ne: false } }, { select: 'code name capacityHoursPerDay', sort: { code: 1 }, limit: 100 }),
    agg('WorkOrder', [{ $match: { ...OPEN_WO, productionStage: { $nin: ['CANCELLED', ...BUILT] }, ...woFilter(ctx) } }, { $unwind: '$operations' },
      { $match: { 'operations.status': { $nin: ['DONE', 'SKIPPED'] } } },
      { $group: { _id: { $ifNull: ['$operations.workCenter', '$planWorkCenter'] }, mins: { $sum: { $ifNull: ['$operations.plannedMinutes', 0] } }, wos: { $addToSet: '$_id' } } }]),
  ]);
  const by = new Map(load.map((r) => [S(r._id) || 'NONE', r]));
  const rows = centres.map((c) => ({ key: S(c._id), label: c.code || c.name, plan: r2((c.capacityHoursPerDay || 0) * days), actual: r2((by.get(S(c._id))?.mins || 0) / 60), count: by.get(S(c._id))?.wos?.length || 0, drill: drill('workOrders', { view: 'all', workCenter: S(c._id) }) }));
  const none = by.get('NONE');
  if (none?.mins) rows.push({ key: 'NONE', label: 'No work centre', plan: 0, actual: r2(none.mins / 60), count: none.wos.length, drill: drill('workOrders', { view: 'all', workCenter: 'NONE' }) });
  return { title: 'Work centre load vs capacity (hours)', hint: `Capacity: hours per day × ${days} working days. Load: planned minutes of operations not yet done on open work orders.`, format: 'hours', planLabel: 'Capacity (4 weeks)', actualLabel: 'Load', rows };
}

const ppc = {
  id: 'ppc', title: 'Production planning (PPC)', subtitle: 'Release, schedule, capacity and material readiness', group: 'Production & engineering', icon: 'CalendarRange',
  perms: ['production.read'], filters: ['item', 'customer'],
  drills: { workOrders, requisitions, stock },
  async build(ctx) {
    const p_kpis = ctx.safe('kpis', async () => {
      const [open, unplanned, slipping, startSoon, dueSoon, short, released, toOrder] = await Promise.all([
        countOf(ctx, workOrders, { view: 'all' }), countOf(ctx, workOrders, { view: 'unplanned' }), countOf(ctx, workOrders, { view: 'slipping' }), countOf(ctx, workOrders, { view: 'startSoon' }),
        countOf(ctx, workOrders, { view: 'dueSoon' }), countOf(ctx, workOrders, { view: 'shortage' }), countOf(ctx, workOrders, { view: 'released' }), countOf(ctx, requisitions, { view: 'toOrder' }),
      ]);
      return [
        kpi('open', 'Open work orders', open, { drill: drill('workOrders', { view: 'all' }) }),
        kpi('released', 'Released to production', released, { sub: 'in the period', drill: drill('workOrders', { view: 'released' }) }),
        kpi('unplanned', 'Not yet planned', unplanned, { tone: unplanned ? 'warn' : 'good', sub: 'released, no planned dates', drill: drill('workOrders', { view: 'unplanned' }) }),
        kpi('slipping', 'Start slipping', slipping, { tone: slipping ? 'alert' : 'good', sub: 'planned start passed, not on the floor', drill: drill('workOrders', { view: 'slipping' }) }),
        kpi('startSoon', 'Starting within 7 days', startSoon, { drill: drill('workOrders', { view: 'startSoon' }) }),
        kpi('dueSoon', 'Due within 14 days', dueSoon, { tone: dueSoon ? 'warn' : null, sub: 'not yet built', drill: drill('workOrders', { view: 'dueSoon' }) }),
        kpi('short', 'Material shortages', short, { tone: short ? 'alert' : 'good', sub: 'work orders short', drill: drill('workOrders', { view: 'shortage' }) }),
        kpi('toOrder', 'Requisitions to order', toOrder, { tone: toOrder ? 'warn' : null, drill: drill('requisitions', { view: 'toOrder' }) }),
      ];
    });
    const p_flow = ctx.safe('flow', async () => {
      const rows = await groupOf(ctx, workOrders, { view: 'all' }, 'productionStage', '$quantity');
      const by = new Map(rows.map((r) => [r.key, r]));
      return { title: 'Work orders by planning stage', hint: 'Open work orders at each stage now, with their quantity.', valueFormat: 'qty', valueLabel: 'units',
        steps: PPC_STAGES.map((s) => step(s, words(s), by.get(s)?.count || 0, drill('workOrders', { view: 'all', stage: s }), { value: by.get(s)?.value || 0, tone: s === 'MATERIAL_SHORTAGE' && by.get(s)?.count ? 'alert' : null })) };
    });
    const p_planActual = ctx.safe('planActual', () => workCentreLoad(ctx));
    const p_trend = ctx.safe('trend', () => trendOf(ctx, {
      title: 'Work orders created, released and built each month', format: 'count',
      series: [
        { key: 'created', label: 'Created', model: 'WorkOrder', match: { status: { $ne: 'CANCELLED' }, ...woFilter(ctx) }, date: 'createdAt', drill: drill('workOrders', { view: 'started' }) },
        { key: 'released', label: 'Released', model: 'WorkOrder', match: { status: { $ne: 'CANCELLED' }, ...woFilter(ctx) }, date: 'releasedToProductionAt', drill: drill('workOrders', { view: 'released' }) },
        { key: 'built', label: 'Built', model: 'WorkOrder', match: { productionStage: { $in: BUILT }, ...woFilter(ctx) }, date: 'actualEnd', drill: drill('workOrders', { view: 'completed' }) },
      ],
    }));
    const p_breakdowns = Promise.all([
      ctx.safe('material', async () => {
        const rows = merge(await groupOf(ctx, workOrders, { view: 'all' }, 'materialStatus'), 'NOT_CHECKED');
        return { key: 'material', title: 'Material readiness of open work orders', format: 'count', kind: 'donut', items: rows.map((r) => ({ key: r.key, label: words(r.key), value: r.value, drill: null })), drill: drill('workOrders', { view: 'all' }) };
      }),
      ctx.safe('priority', async () => {
        const rows = merge(await groupOf(ctx, workOrders, { view: 'all' }, 'priority'), 'NORMAL');
        return { key: 'priority', title: 'Open work orders by priority', format: 'count', kind: 'bars', items: rows.map((r) => ({ key: r.key, label: words(r.key), value: r.value, drill: null })), drill: drill('workOrders', { view: 'all' }) };
      }),
    ]).then((xs) => xs.filter(Boolean));
    const p_lists = Promise.all([
      ctx.safe('unplanned', () => sample(ctx, 'workOrders', workOrders, { view: 'unplanned', title: 'Work orders to plan', columns: ['number', 'product', 'so', 'qty', 'required', 'stage'], sort: { requiredBy: 1 }, empty: 'Every released work order has a plan.' })),
      ctx.safe('slipping', () => sample(ctx, 'workOrders', workOrders, { view: 'slipping', title: 'Delayed: planned start passed', columns: ['number', 'product', 'stage', 'plannedEnd', 'late'], sort: { plannedStart: 1 }, empty: 'Every planned start is on time.' })),
      ctx.safe('soon', () => sample(ctx, 'workOrders', workOrders, { view: 'startSoon', title: 'Starting within 7 days', columns: ['number', 'product', 'qty', 'wc', 'plannedEnd'], sort: { plannedStart: 1 }, empty: 'Nothing planned to start this week.' })),
      ctx.safe('short', () => sample(ctx, 'workOrders', workOrders, { view: 'shortage', title: 'Critical: short of material', kind: 'alerts', columns: ['number', 'product', 'required', 'stage'], sort: { requiredBy: 1 }, empty: 'No work order is short of material.' })),
    ]).then((xs) => xs.filter(Boolean));
    const p_attention = ctx.safe('attention', async () => {
      const [_c0, _c1, _c2, _c3] = await Promise.all([
        countOf(ctx, workOrders, { view: 'slipping' }),
        countOf(ctx, workOrders, { view: 'unplanned' }),
        countOf(ctx, workOrders, { view: 'shortage' }),
        countOf(ctx, workOrders, { view: 'dueSoon' }),
      ]);
      return [
      notice('work orders whose planned start has passed', { tone: 'alert', count: _c0, drill: drill('workOrders', { view: 'slipping' }) }),
      notice('released work orders with no plan', { tone: 'warn', count: _c1, drill: drill('workOrders', { view: 'unplanned' }) }),
      notice('work orders short of material', { tone: 'alert', count: _c2, drill: drill('workOrders', { view: 'shortage' }) }),
      notice('work orders due within 14 days, not yet built', { tone: 'warn', count: _c3, drill: drill('workOrders', { view: 'dueSoon' }) }),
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

/* ======================================================================= Engineering / Design */

const DESIGN_LABEL = { 'O2C-201': 'Technical review', 'O2C-202': 'Inputs complete?', 'O2C-203': 'Clarification', 'O2C-205': 'Final drawings', 'O2C-206': 'Final BOM', 'O2C-301': 'Product costing', 'O2C-302': 'Order margin', 'O2C-303': 'To management', 'O2C-305': 'Cost optimisation', 'O2C-308': 'Freeze', 'O2C-309': 'Handover to production' };
const DESIGN_CODES = ['O2C-201', 'O2C-202', 'O2C-203', 'O2C-205', 'O2C-206', 'O2C-301', 'O2C-302', 'O2C-303', 'O2C-305', 'O2C-308', 'O2C-309'];
const engineering = {
  id: 'engineering', title: 'Engineering & design', subtitle: 'Design review, drawings, BOMs, costing and approvals', group: 'Production & engineering', icon: 'PencilRuler',
  perms: ['design.read', 'costing.read', 'production.read'], filters: ['customer', 'item'],
  drills: { orders, workOrders, boms, designRevisions, costingRequests, costCloses, woBomChanges, lifecycles, approvals: approvalsFor(['Bom', 'DesignRevision'], ['design.read', 'production.read']) },
  async build(ctx) {
    const p_kpis = ctx.safe('kpis', async () => {
      const d = await derived(ctx);
      const atDesign = d.filter((x) => DESIGN_CODES.includes(x.current?.code)).length;
      const [bomWait, designWait, bomPend, revPend, costing, closes, changes] = await Promise.all([
        countOf(ctx, workOrders, { view: 'bomPending' }), countOf(ctx, workOrders, { view: 'designPending' }), countOf(ctx, boms, { view: 'pending' }), countOf(ctx, designRevisions, { view: 'pending' }),
        countOf(ctx, costingRequests, { view: 'open' }), countOf(ctx, costCloses, { view: 'pending' }), countOf(ctx, woBomChanges, { view: 'pending' }),
      ]);
      return [
        kpi('atDesign', 'Orders with Design', atDesign, { sub: 'review, drawings, BOM or costing', drill: drill('orders', { o2c: DESIGN_CODES.join(',') }) }),
        kpi('bomWait', 'Work orders waiting for BOM', bomWait, { tone: bomWait ? 'warn' : 'good', drill: drill('workOrders', { view: 'bomPending' }) }),
        kpi('designWait', 'Waiting for design approval', designWait, { tone: designWait ? 'warn' : 'good', drill: drill('workOrders', { view: 'designPending' }) }),
        kpi('bomPend', 'BOMs to approve', bomPend, { tone: bomPend ? 'warn' : null, drill: drill('boms', { view: 'pending' }) }),
        kpi('revPend', 'Drawings to approve', revPend, { tone: revPend ? 'warn' : null, sub: 'design revisions pending', drill: drill('designRevisions', { view: 'pending' }) }),
        kpi('costing', 'Costing requests open', costing, { drill: drill('costingRequests', { view: 'open' }) }),
        kpi('closes', 'Cost closes to decide', closes, { tone: closes ? 'warn' : null, drill: drill('costCloses', { view: 'pending' }) }),
        kpi('changes', 'BOM changes proposed', changes, { tone: changes ? 'warn' : null, drill: drill('woBomChanges', { view: 'pending' }) }),
      ];
    });
    const p_flow = ctx.safe('flow', async () => {
      const { STAGE } = await import('../o2c/stages.js');
      const d = await derived(ctx);
      return { title: 'Orders at each Design step', hint: 'Open orders whose current order-to-cash step is with Design.', steps: DESIGN_CODES.map((c) => step(c, DESIGN_LABEL[c] || STAGE[c]?.name || c, d.filter((x) => x.current?.code === c).length, drill('orders', { o2c: c }), { hint: `${c} ${STAGE[c]?.name || ''}`.trim() })) };
    });
    const p_trend = ctx.safe('trend', () => trendOf(ctx, {
      title: 'BOMs and drawing revisions each month', format: 'count',
      series: [
        { key: 'boms', label: 'BOMs created', model: 'Bom', match: {}, date: 'createdAt', drill: drill('boms', { view: 'all' }) },
        { key: 'approved', label: 'BOMs approved', model: 'Bom', match: { status: { $in: ['APPROVED', 'OBSOLETE'] } }, date: 'approval.approvedAt', drill: drill('boms', { view: 'approved' }) },
        { key: 'revisions', label: 'Drawing revisions', model: 'DesignRevision', match: {}, date: 'createdAt', drill: drill('designRevisions', { view: 'all' }) },
      ],
    }));
    const p_breakdowns = Promise.all([
      ctx.safe('bomStatus', async () => {
        const rows = await groupOf(ctx, boms, {}, 'status');
        return { key: 'bomStatus', title: 'BOMs by status', format: 'count', kind: 'donut', items: rows.map((r) => ({ key: r.key, label: words(r.key), value: r.value, drill: drill('boms', { status: r.key }) })) };
      }),
      ctx.safe('revStatus', async () => {
        const rows = await groupOf(ctx, designRevisions, {}, 'status');
        return { key: 'revStatus', title: 'Drawing revisions by status', format: 'count', kind: 'bars', items: rows.map((r) => ({ key: r.key, label: words(r.key), value: r.value, drill: drill('designRevisions', { status: r.key }) })) };
      }),
      ctx.safe('costStatus', async () => {
        const rows = await groupOf(ctx, costingRequests, {}, 'status');
        if (!rows.length) return null;
        return { key: 'costStatus', title: 'Costing requests by status', format: 'count', kind: 'bars', items: rows.map((r) => ({ key: r.key, label: words(r.key), value: r.value, drill: drill('costingRequests', { status: r.key }) })) };
      }),
    ]).then((xs) => xs.filter(Boolean));
    const p_lists = Promise.all([
      ctx.safe('approvals', () => pendingApprovals(ctx, 'approvals', engineering.drills.approvals)),
      ctx.safe('bomWait', () => sample(ctx, 'workOrders', workOrders, { view: 'bomPending', title: 'Delayed: work orders waiting for an approved BOM', columns: ['number', 'product', 'so', 'party', 'required'], sort: { requiredBy: 1 }, empty: 'Every work order has an approved BOM.' })),
      ctx.safe('recent', () => sample(ctx, 'boms', boms, { view: 'all', title: 'Recent BOMs', columns: ['code', 'version', 'product', 'so', 'status', 'created'] })),
      ctx.safe('overdue', () => sample(ctx, 'costingRequests', costingRequests, { view: 'overdue', title: 'Critical: costing requests past required-by', kind: 'alerts', columns: ['number', 'product', 'party', 'required', 'status'], empty: 'No costing request is overdue.' })),
    ]).then((xs) => xs.filter(Boolean));

    /* Independent of each other, so they are started together and read as a group:
       the screen waits for the slowest, not for the sum of them all. */
    const [kpis, flow, trend, breakdowns, lists] = await Promise.all([
      p_kpis, p_flow, p_trend, p_breakdowns, p_lists,
    ]);

    const attention = await ctx.safe('attention', async () => {
      const [_c0, _c1, _c2, _c3, _c4] = await Promise.all([
        countOf(ctx, workOrders, { view: 'bomPending' }),
        countOf(ctx, workOrders, { view: 'designPending' }),
        countOf(ctx, woBomChanges, { view: 'pending' }),
        countOf(ctx, costingRequests, { view: 'overdue' }),
        countOf(ctx, lifecycles, { view: 'stuck' }),
      ]);
      return [
      notice('approvals waiting on you', { tone: 'warn', count: lists.find((l) => l.key === 'approvals')?.mine || 0, drill: drill('approvals', { view: 'mine' }) }),
      notice('work orders waiting for an approved BOM', { tone: 'warn', count: _c0, drill: drill('workOrders', { view: 'bomPending' }) }),
      notice('work orders waiting for an approved design', { tone: 'warn', count: _c1, drill: drill('workOrders', { view: 'designPending' }) }),
      notice('BOM changes proposed on work orders', { tone: 'warn', count: _c2, drill: drill('woBomChanges', { view: 'pending' }) }),
      notice('costing requests past their required-by date', { tone: 'alert', count: _c3, drill: drill('costingRequests', { view: 'overdue' }) }),
      notice('orders at the same workflow step for over 7 days', { tone: 'info', count: _c4, drill: drill('lifecycles', { view: 'stuck' }) }),
    ];
    });
    return { kpis, flow, trend, breakdowns, lists, attention };
  },
};

/* ======================================================================= Projects */

const projects = {
  id: 'projects', title: 'Projects', subtitle: 'Every open order as a project: phase, progress and delivery risk', group: 'Production & engineering', icon: 'FolderKanban',
  perms: ['sales.read', 'production.read'], filters: ['customer'],
  drills: { orders, lifecycles, workOrders },
  async build(ctx) {
    const { deliveryState } = await import('../dashboardOverview.js');
    const { PHASES } = await import('../o2c/stages.js');
    const tracker = await ctx.safe('tracker', async () => {
      const [d, book] = await Promise.all([derived(ctx), orderBook(ctx)]);
      const bookBy = new Map(book.map((o) => [S(o.so._id), o]));
      return d.map((x) => {
        const o = bookBy.get(S(x.order._id));
        const counted = (x.phases || []).reduce((t, p) => t + p.total, 0);
        const doneN = (x.phases || []).reduce((t, p) => t + p.done, 0);
        const due = o?.due || null;
        return { id: S(x.order._id), number: x.order.number, customer: o?.so.customer?.name || null, due, progress: counted ? Math.round((doneN / counted) * 100) : null,
          code: x.current?.code || null, step: x.current?.name || null, dept: x.current?.department || null, state: deliveryState({ due, today: ctx.period.now, bucket: o?.bucket || 'ENGINEERING' }), value: o?.pendingValue || 0 };
      });
    }) || [];
    const byState = (s) => tracker.filter((t) => t.state === s);
    const kpis = await ctx.safe('kpis', async () => {
      const [closed, stuck] = await Promise.all([countOf(ctx, orders, { view: 'closed' }), countOf(ctx, lifecycles, { view: 'stuck' })]);
      const avg = tracker.filter((t) => t.progress != null);
      return [
        kpi('active', 'Active projects', tracker.length, { sub: 'open confirmed orders', drill: drill('orders', { view: 'open' }) }),
        kpi('value', 'Value in execution', r2(tracker.reduce((t, x) => t + x.value, 0)), { format: 'money', sub: 'still to invoice', drill: drill('orders', { view: 'open' }) }),
        kpi('progress', 'Average progress', avg.length ? Math.round(avg.reduce((t, x) => t + x.progress, 0) / avg.length) : null, { format: 'pct', sub: 'order-to-cash steps done', drill: drill('orders', { view: 'open' }) }),
        kpi('onTrack', 'On track', byState('ON_TRACK').length + byState('READY').length, { tone: 'good', sub: 'due in more than 7 days, or ready', drill: drill('orders', { state: 'ON_TRACK,READY' }) }),
        kpi('atRisk', 'At risk', byState('AT_RISK').length, { tone: byState('AT_RISK').length ? 'warn' : null, sub: 'due within 7 days', drill: drill('orders', { state: 'AT_RISK' }) }),
        kpi('delayed', 'Delayed', byState('DELAYED').length, { tone: byState('DELAYED').length ? 'alert' : 'good', sub: 'past committed date', drill: drill('orders', { state: 'DELAYED' }) }),
        kpi('noDate', 'No committed date', byState('NO_DATE').length, { tone: byState('NO_DATE').length ? 'warn' : null, drill: drill('orders', { state: 'NO_DATE' }) }),
        kpi('closed', 'Completed', closed, { sub: 'orders closed in the period', drill: drill('orders', { view: 'closed' }) }),
        stuck ? kpi('stuck', 'Stuck 7+ days', stuck, { tone: 'warn', sub: 'same workflow step for a week', drill: drill('lifecycles', { view: 'stuck' }) }) : null,
      ];
    });
    const flow = await ctx.safe('flow', async () => ({ title: 'Projects by order-to-cash phase', hint: 'Each open order at the phase of its current step.',
      steps: PHASES.map((p) => step(p.code, p.name, tracker.filter((t) => t.code?.startsWith(p.code)).length, drill('orders', { o2c: p.code }), { hint: p.department })) }));
    const planActual = await ctx.safe('planActual', () => dueVsDispatched(ctx));
    const trend = await ctx.safe('trend', () => trendOf(ctx, {
      title: 'Projects started and completed each month', format: 'count',
      series: [
        { key: 'started', label: 'Started (confirmed)', model: 'SalesOrder', match: { deletedAt: null, status: { $ne: 'CANCELLED' } }, date: 'confirmedAt', drill: drill('orders', { view: 'booked' }) },
        { key: 'completed', label: 'Completed (closed)', model: 'SalesOrder', match: { deletedAt: null, status: 'CLOSED' }, date: 'closedAt', drill: drill('orders', { view: 'closed' }) },
      ],
    }));
    const STATE = { ON_TRACK: 'On track', READY: 'Ready to dispatch', AT_RISK: 'At risk', DELAYED: 'Delayed', NO_DATE: 'No committed date', DISPATCHED: 'Dispatched' };
    const breakdowns = [
      { key: 'state', title: 'Projects by delivery status', format: 'count', kind: 'donut', items: Object.entries(STATE).map(([k, label]) => ({ key: k, label, value: byState(k).length, drill: drill('orders', { state: k }) })).filter((i) => i.value), drill: drill('orders', { view: 'open' }) },
      (() => {
        const by = new Map();
        for (const t of tracker) { const k = t.dept || 'Not started'; by.set(k, (by.get(k) || 0) + 1); }
        return { key: 'dept', title: 'Projects by department holding the next step', format: 'count', kind: 'bars', items: [...by.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ key: k, label: k, value: v })), drill: drill('orders', { view: 'open' }) };
      })(),
    ];
    const rowsOf = (list) => list.map((t) => ({ number: t.number, party: t.customer, due: t.due, progress: t.progress, step: t.code ? `${t.code} ${t.step}` : null, state: t.state, _link: `/o2c/orders/${t.id}` }));
    const cols = [{ key: 'number', label: 'Order', format: 'text' }, { key: 'party', label: 'Customer', format: 'text' }, { key: 'due', label: 'Committed', format: 'date' }, { key: 'progress', label: 'Progress', format: 'progress' }, { key: 'step', label: 'Current step', format: 'text' }, { key: 'state', label: 'Delivery', format: 'status' }];
    const sorted = [...tracker].sort((a, b) => (a.due ? new Date(a.due).getTime() : Infinity) - (b.due ? new Date(b.due).getTime() : Infinity));
    const { list } = await import('./kit.js');
    const lists = [
      Object.assign(list('orders', 'Project tracker', { columns: cols, rows: rowsOf(sorted.slice(0, 8)), drill: drill('orders', { view: 'open' }), empty: 'No open project.' }), { total: tracker.length }),
      Object.assign(list('orders', 'Delayed projects', { columns: cols, rows: rowsOf(sorted.filter((t) => t.state === 'DELAYED').slice(0, 6)), drill: drill('orders', { state: 'DELAYED' }), empty: 'No project is past its committed date.' }), { total: byState('DELAYED').length }),
      await ctx.safe('recent', () => sample(ctx, 'orders', orders, { view: 'closed', title: 'Recently completed', columns: ['number', 'party', 'date', 'value'], sort: { closedAt: -1 }, empty: 'No order closed in the period.' })),
      Object.assign(list('orders', 'Critical: delayed over 30 days', { kind: 'alerts', columns: cols, rows: rowsOf(sorted.filter((t) => t.state === 'DELAYED' && t.due && dayNo(ctx.period.now) - dayNo(t.due) > 30).slice(0, 6)), drill: drill('orders', { view: 'delayed' }), empty: 'No project is more than 30 days late.' }), { total: sorted.filter((t) => t.state === 'DELAYED' && t.due && dayNo(ctx.period.now) - dayNo(t.due) > 30).length }),
    ].filter(Boolean);
    const attention = [
      notice('projects past their committed date', { tone: 'alert', count: byState('DELAYED').length, drill: drill('orders', { state: 'DELAYED' }) }),
      notice('projects due within 7 days', { tone: 'warn', count: byState('AT_RISK').length, drill: drill('orders', { state: 'AT_RISK' }) }),
      notice('projects with no committed date', { tone: 'info', count: byState('NO_DATE').length, drill: drill('orders', { state: 'NO_DATE' }) }),
    ];
    return { kpis, flow, planActual, trend, breakdowns, lists, attention };
  },
};

export { plannedVsBuilt, productionFlow };
export default [production, ppc, engineering, projects];
