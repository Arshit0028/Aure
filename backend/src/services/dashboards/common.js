import { M, S, r2, LIMIT_MS, agg, list, monthly, series, drill } from './kit.js';
import { approvals as approvalsDrill, entity } from './drills.js';

/**
 * Section helpers shared by the dashboards. Counts, sums and sample lists run the drill-down's
 * own match, so the number on a card is always the number of rows its drill-down opens.
 */

/** Number of records a drill-down view holds. */
export async function countOf(ctx, d, params = {}) {
  const m = M(d.model);
  if (!m) return 0;
  return m.countDocuments(await d.match(ctx, params)).maxTimeMS(LIMIT_MS);
}

/** Sum of an expression over a drill-down view's records (and their count). */
export async function sumOf(ctx, d, params, expr) {
  if (!M(d.model)) return { value: 0, count: 0 };
  const [row] = await agg(d.model, [{ $match: await d.match(ctx, params) }, { $group: { _id: null, v: { $sum: expr }, n: { $sum: 1 } } }]);
  return { value: r2(row?.v || 0), count: row?.n || 0 };
}

/** Totals of a drill-down view grouped by a field: [{ key, value, count }], largest first. */
export async function groupOf(ctx, d, params, field, expr = 1, { limit = 50 } = {}) {
  if (!M(d.model)) return [];
  /* The group key breaks the tie. Sorting on the total alone left two equal slices in whatever
     order the engine happened to return them, so a donut could come back in a different order
     from one load to the next on data that had not changed, and look like something had moved. */
  const rows = await agg(d.model, [{ $match: await d.match(ctx, params) }, { $group: { _id: `$${field}`, v: { $sum: expr }, n: { $sum: 1 } } }, { $sort: { v: -1, _id: 1 } }, { $limit: limit }]);
  return rows.map((r) => ({ key: r._id == null ? 'NONE' : S(r._id), value: r2(r.v), count: r.n }));
}

/**
 * A list section filled from a drill-down: its first `limit` rows, the columns named, and a
 * "view all" that opens the same drill-down.
 */
export async function sample(ctx, key, d, { view, params = {}, limit = 6, columns, sort, title, kind = 'table', empty, hint } = {}) {
  const m = M(d.model);
  const p = { ...(view ? { view } : {}), ...params };
  if (!m) return list(key, title || d.titleFor(p), { kind, empty: empty || 'Nothing here.', hint });
  const match = await d.match(ctx, p);
  let q = m.find(match).select(d.select || '').sort(sort || d.sort || { createdAt: -1 }).limit(limit).maxTimeMS(LIMIT_MS);
  if (d.populate) q = q.populate(d.populate);
  const [docs, total] = await Promise.all([q.lean(), m.countDocuments(match).maxTimeMS(LIMIT_MS)]);
  const extra = d.prepare ? await d.prepare(docs, { ...ctx, params: p }) : null;
  const keep = columns ? d.columns.filter((c) => columns.includes(c.key)).sort((a, b) => columns.indexOf(a.key) - columns.indexOf(b.key)) : d.columns;
  const rows = docs.map((doc) => {
    const r = d.row(doc, extra, ctx);
    const out = { _link: r._link || null };
    for (const c of keep) out[c.key] = r[c.key] ?? null;
    return out;
  });
  const res = list(key, title || d.titleFor(p), { kind, columns: keep.map(({ key: k, label, format }) => ({ key: k, label, format })), rows, drill: drill(key, p), empty: empty || 'Nothing here.', hint: hint || d.hintFor(p) });
  res.total = total;
  return res;
}

/** A monthly trend: one series per entry, each { key, label, model, match, date, value }. */
export async function trendOf(ctx, { title, hint, format = 'money', series: defs, drill: dr = null }) {
  const from = ctx.period.trendFrom;
  const to = ctx.period.to;
  const maps = {};
  await Promise.all(defs.map(async (s) => {
    maps[s.key] = M(s.model) ? await monthly(s.model, { ...s.match, [s.date]: { $gte: from, $lt: to } }, s.date, s.value ?? 1) : new Map();
  }));
  return { title, hint: hint || null, format, series: defs.map((s) => ({ key: s.key, label: s.label, drill: s.drill || null })), points: series(ctx.period.months, maps), drill: dr };
}

/** The approvals drill-down for one dashboard: only its own document types, opened with its own permissions. */
export function approvalsFor(types, perms) {
  return entity({ ...approvalsDrill, perms: [...new Set([...(perms || []), ...approvalsDrill.perms])], base: { entityType: { $in: types } }, by: { module: approvalsDrill.by?.module || ((v) => ({ module: v })) } });
}

/**
 * The order book: confirmed open orders and the value on them still to invoice (excl. GST), by
 * the management dashboard's own rule (services/dashboardOverview.openOrders). Read once per
 * payload; the dashboard's customer and product filters apply.
 */
export function orderBook(ctx) {
  return ctx.once('orderBook', async () => {
    const { openOrders, categorySorter } = await import('../dashboardOverview.js');
    const { loadAccess } = await import('../../tenancy/divisionScope.js');
    const divisions = (await loadAccess().catch(() => ({})))?.divisions || [];
    let rows = await openOrders({ catOf: categorySorter(divisions) });
    if (ctx.filters.customer) rows = rows.filter((o) => S(o.so.customer) === ctx.filters.customer);
    if (ctx.filters.item) rows = rows.filter((o) => o.lines.some((l) => l.item === ctx.filters.item));
    return rows;
  });
}

/**
 * On-time delivery: shipments dispatched in the period on or before their committed date (the
 * order line's delivery date, else the order's delivery or promised date). Shipments with no
 * committed date are left out and counted separately.
 */
export async function onTime(ctx) {
  const { dayNo } = await import('./kit.js');
  const match = { status: { $in: ['POSTED', 'COMPLETED'] }, salesOrder: { $ne: null }, dispatchedAt: { $gte: ctx.period.from, $lt: ctx.period.to } };
  if (ctx.filters.customer) match.customer = (await import('./kit.js')).oid(ctx.filters.customer);
  const ships = await M('Shipment').find(match).select('salesOrder dispatchedAt lines.salesOrderLine').limit(5000).maxTimeMS(LIMIT_MS).lean();
  const ids = [...new Set(ships.map((s) => S(s.salesOrder)))];
  const sos = new Map((ids.length ? await M('SalesOrder').find({ _id: { $in: ids } }).select('deliveryDate promisedDate lines._id lines.deliveryDate').maxTimeMS(LIMIT_MS).lean() : []).map((s) => [S(s._id), s]));
  let onTimeN = 0; let dated = 0;
  for (const sh of ships) {
    const so = sos.get(S(sh.salesOrder));
    if (!so) continue;
    const dues = (sh.lines || []).map((l) => (so.lines || []).find((x) => S(x._id) === S(l.salesOrderLine))?.deliveryDate).filter(Boolean);
    const due = dues.length ? new Date(Math.min(...dues.map((d) => new Date(d).getTime()))) : (so.deliveryDate || so.promisedDate ? new Date(so.deliveryDate || so.promisedDate) : null);
    if (!due) continue;
    dated += 1;
    if (dayNo(sh.dispatchedAt) <= dayNo(due)) onTimeN += 1;
  }
  return { shipments: ships.length, dated, onTime: onTimeN, pct: dated ? Math.round((onTimeN / dated) * 1000) / 10 : null };
}

/** Pending approvals of these document types, oldest first. */
export async function pendingApprovals(ctx, key, d, title = 'Pending approvals') {
  const l = await sample(ctx, key, d, { view: 'all', title, columns: ['number', 'type', 'amount', 'days', 'sla'], sort: { createdAt: 1 }, limit: 6, empty: 'Nothing is waiting for approval.' });
  const mine = await countOf(ctx, d, { view: 'mine' }).catch(() => 0);
  l.hint = mine ? `${mine} of these wait on you.` : null;
  l.mine = mine;
  return l;
}

/**
 * Every open order through the order-to-cash derivation (services/o2c/derive): its current step,
 * department and progress by phase. Read once per payload; at most 400 orders.
 */
export function derived(ctx) {
  return ctx.once('derived', async () => {
    const { OPEN_SO_MATCH } = await import('./drills.js');
    const { deriveMany } = await import('../o2c/derive.js');
    const { oid, isId } = await import('./kit.js');
    const match = { deletedAt: null, ...OPEN_SO_MATCH, ...(isId(ctx.filters.customer || '') ? { customer: oid(ctx.filters.customer) } : {}) };
    const ids = await M('SalesOrder').distinct('_id', match).maxTimeMS(LIMIT_MS);
    return ids.length ? deriveMany(ids.slice(0, 400)) : [];
  });
}
/** Does an order's current step fall under this stage code (O2C-301) or phase (O2C-3)? */
export const atStep = (code, want) => Boolean(code) && want.some((w) => code === w || (/^O2C-\d$/.test(w) && code.startsWith(w)));
