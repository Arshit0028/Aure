import mongoose from 'mongoose';

/**
 * Shared pieces for the department dashboards (services/dashboards/*.js).
 *
 * Every figure is read from the live collections through the Mongoose models, so the plant,
 * division and ownership scoping hooks apply to every read (find, count and aggregate). Each
 * query carries a time limit and a row cap. Days and months are India time.
 */

export const M = (name) => mongoose.models[name] || null;
export const S = (v) => String(v?._id ?? v ?? '');
export const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
export const r1 = (n) => Math.round((Number(n) || 0) * 10) / 10;
export const pct = (num, den) => (den ? r1((num / den) * 100) : null);
export const pctChange = (cur, prev) => (prev ? r1(((cur - prev) / Math.abs(prev)) * 100) : null);
export const isId = (v) => typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v);
export const oid = (v) => new mongoose.Types.ObjectId(String(v));

export const LIMIT_MS = 8000;
const IST = 5.5 * 3600e3;
export const DAY = 864e5;
const TZ = 'Asia/Kolkata';
export const dayNo = (d) => Math.floor((new Date(d).getTime() + IST) / DAY);
export const dayStart = (d = new Date()) => new Date(dayNo(d) * DAY - IST);
const istParts = (d) => { const x = new Date(new Date(d).getTime() + IST); return { y: x.getUTCFullYear(), m: x.getUTCMonth(), day: x.getUTCDate() }; };
export const monthStart = (d = new Date(), add = 0) => { const p = istParts(d); return new Date(Date.UTC(p.y, p.m + add, 1) - IST); };
export const istYmd = (d) => new Date(new Date(d).getTime() + IST).toISOString().slice(0, 10);
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const daysBetween = (a, b) => Math.round((new Date(b) - new Date(a)) / DAY);

/* ------------------------------------------------------------------ queries */

export const find = (model, q = {}, { select = '', sort = { createdAt: -1 }, limit = 500, populate } = {}) => {
  const m = M(model);
  if (!m) return Promise.resolve([]);
  let query = m.find(q).select(select).sort(sort).limit(limit).maxTimeMS(LIMIT_MS);
  if (populate) query = query.populate(populate);
  return query.lean();
};
export const count = (model, q = {}) => (M(model) ? M(model).countDocuments(q).maxTimeMS(LIMIT_MS) : Promise.resolve(0));
export const agg = (model, pipeline) => (M(model) ? M(model).aggregate(pipeline).option({ maxTimeMS: LIMIT_MS }) : Promise.resolve([]));

/** Sum of one expression over the matched documents. */
export async function sum(model, match, expr) {
  const [row] = await agg(model, [{ $match: match }, { $group: { _id: null, v: { $sum: expr } } }]);
  return r2(row?.v || 0);
}

/* ------------------------------------------------------------------ periods */

const PRESETS = {
  mtd: 'This month',
  qtd: 'This quarter',
  fytd: 'This financial year',
  '12m': 'Last 12 months',
  '6m': 'Last 6 months',
  custom: 'Custom',
};
export const PRESET_LIST = Object.entries(PRESETS).map(([value, label]) => ({ value, label }));

/**
 * The period a dashboard reports on: { from, to (exclusive), label, preset, months[] }.
 * Flows (orders booked, invoiced, received) count inside it; states (open, outstanding) are now.
 * The monthly trend always shows at least six months, ending with the period's last month.
 */
export function period(query = {}, now = new Date()) {
  const today = dayStart(now);
  const tomorrow = new Date(today.getTime() + DAY);
  let preset = PRESETS[query.preset] ? query.preset : '12m';
  let from;
  let to = tomorrow;
  const parse = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) ? new Date(`${s}T00:00:00+05:30`) : null);
  if (preset === 'custom') {
    const f = parse(query.from); const t = parse(query.to);
    if (f && t && f <= t) { from = f; to = new Date(t.getTime() + DAY); } else preset = '12m';
  }
  if (preset === 'mtd') from = monthStart(now);
  if (preset === 'qtd') { const p = istParts(now); from = monthStart(now, -(p.m % 3)); }
  if (preset === 'fytd') { const p = istParts(now); from = new Date(Date.UTC(p.m >= 3 ? p.y : p.y - 1, 3, 1) - IST); }
  if (preset === '6m') from = monthStart(now, -5);
  if (preset === '12m') from = monthStart(now, -11);
  if (to > tomorrow) to = tomorrow;
  if (to - from > 3 * 366 * DAY) from = new Date(to.getTime() - 3 * 366 * DAY);
  /* The trend's months: from the period's first month (at least six back) to its last. */
  const last = monthStart(new Date(to.getTime() - 1));
  let first = monthStart(from);
  const sixBack = monthStart(last, -5);
  if (first > sixBack) first = sixBack;
  const months = [];
  for (let m = first; m <= last && months.length < 36; m = monthStart(m, 1)) {
    const p = istParts(m);
    months.push({ key: `${p.y}-${String(p.m + 1).padStart(2, '0')}`, label: `${MON[p.m]} ${String(p.y).slice(2)}`, start: m, end: monthStart(m, 1) });
  }
  const label = preset === 'custom' ? `${istYmd(from)} to ${istYmd(new Date(to.getTime() - 1))}` : PRESETS[preset];
  return { from, to, preset, label, months, today, tomorrow, now, trendFrom: months[0]?.start || from };
}

/** The same stretch one period earlier: same days last month / quarter / year, else the same length before. */
const shiftMonths = (d, n) => { const ms = monthStart(d); const target = monthStart(d, n); const next = monthStart(d, n + 1); return new Date(Math.min(target.getTime() + (new Date(d) - ms), next.getTime())); };
export const COMPARE = { mtd: 'vs same days last month', qtd: 'vs same days last quarter', fytd: 'vs same days last year', '12m': 'vs the 12 months before', '6m': 'vs the 6 months before', custom: 'vs the same length before' };
export function previous(ctx) {
  const p = ctx.period;
  const back = { mtd: 1, qtd: 3, fytd: 12, '12m': 12, '6m': 6 }[p.preset];
  const from = back ? shiftMonths(p.from, -back) : new Date(p.from.getTime() - (p.to - p.from));
  const to = back ? shiftMonths(p.to, -back) : p.from;
  return { ...ctx, period: { ...p, from, to } };
}
/** A KPI's change against the previous period. good: 'up' when rising is good, 'down' when falling is. */
export const delta = (ctx, cur, prev, good = 'up') => ({ pct: pctChange(cur, prev), label: COMPARE[ctx.period.preset], good, prev: r2(prev) });

/** Totals per month (IST) of the matched documents: Map('2026-04' → n). */
export async function monthly(model, match, dateField, valueExpr = 1) {
  const rows = await agg(model, [
    { $match: match },
    { $group: { _id: { $dateToString: { date: `$${dateField}`, format: '%Y-%m', timezone: TZ } }, v: { $sum: valueExpr } } },
  ]);
  return new Map(rows.map((r) => [r._id, r2(r.v)]));
}

/** Points for a trend chart: one per month, each series read from its map. */
export function series(months, maps) {
  return months.map((m) => {
    const point = { key: m.key, label: m.label };
    for (const [k, map] of Object.entries(maps)) point[k] = map.get(m.key) || 0;
    return point;
  });
}

/* ---------------------------------------------------------------- breakdowns */

/** Group the matched documents by a field: [{ key, label, value, count }], largest first. */
export async function groupBy(model, match, field, { value = 1, labels = {}, limit = 8, lookup } = {}) {
  const rows = await agg(model, [
    { $match: match },
    { $group: { _id: `$${field}`, value: { $sum: value }, count: { $sum: 1 } } },
    { $sort: { value: -1 } },
    { $limit: 50 },
  ]);
  let names = new Map();
  if (lookup && rows.length) {
    const docs = await find(lookup.model, { _id: { $in: rows.map((r) => r._id).filter(Boolean) } }, { select: lookup.select || 'name', limit: 60 });
    names = new Map(docs.map((d) => [S(d._id), lookup.label ? lookup.label(d) : d.name]));
  }
  const items = rows.map((r) => ({ key: S(r._id) || 'NONE', label: names.get(S(r._id)) || labels[r._id] || words(r._id) || 'Not set', value: r2(r.value), count: r.count }));
  return fold(items, limit);
}

/** The largest `limit - 1` items and the rest summed as "Others". */
export function fold(items, limit = 8) {
  if (items.length <= limit) return items;
  const keep = items.slice(0, limit - 1);
  const rest = items.slice(limit - 1);
  return [...keep, { key: 'OTHERS', label: 'Others', value: r2(rest.reduce((t, i) => t + i.value, 0)), count: rest.reduce((t, i) => t + (i.count || 0), 0), noDrill: true }];
}

/** "PENDING_APPROVAL" → "Pending approval". */
export function words(v) {
  if (v == null || v === '') return '';
  const s = String(v).toLowerCase().replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/* ------------------------------------------------------------------ builders */

export const kpi = (key, label, value, { format = 'count', sub, hint, tone, delta, drill, link } = {}) => ({ key, label, value, format, sub: sub || null, hint: hint || null, tone: tone || null, delta: delta || null, drill: drill || null, link: link || null });
export const drill = (key, params = {}) => ({ key, params });
export const col = (key, label, format = 'text', extra = {}) => ({ key, label, format, ...extra });

/** A list section (table, attention or alerts): rows carry `_link` to the record. */
export const list = (key, title, { kind = 'table', columns = [], rows = [], drill: d = null, empty = 'Nothing here.', hint = null } = {}) => ({ key, title, kind, columns, rows, drill: d, empty, hint });

/** An attention / alert entry. tone: alert | warn | info. */
export const notice = (text, { tone = 'warn', count = null, link = null, drill: d = null } = {}) => ({ text, tone, count, link, drill: d });

/* -------------------------------------------------------------------- filters */

/**
 * Filters a dashboard accepts. Only declared keys are read, each validated: ids must be ObjectIds
 * of the right collection, statuses must be in the dashboard's list. Anything else is ignored.
 */
export const FILTERS = {
  customer: { label: 'Customer', model: 'Customer', select: 'name code', label_: (d) => d.name },
  supplier: { label: 'Vendor', model: 'Supplier', select: 'name code', label_: (d) => d.name },
  item: { label: 'Product', model: 'Item', select: 'name sku', where: { isProduct: true }, label_: (d) => `${d.sku ? `${d.sku} — ` : ''}${d.name}` },
  material: { label: 'Material group', model: 'MaterialGroup', select: 'name code', label_: (d) => d.name },
  department: { label: 'Department', model: 'Department', select: 'name code', label_: (d) => d.name },
  warehouse: { label: 'Store', model: 'Warehouse', select: 'name code', label_: (d) => d.name },
  machine: { label: 'Machine', model: 'Machine', select: 'name code', label_: (d) => `${d.code ? `${d.code} — ` : ''}${d.name}` },
};

export function readFilters(def, query = {}) {
  const out = {};
  for (const key of def.filters || []) {
    if (key === 'status') {
      const v = String(query.status || '');
      if (v && (def.statuses || []).some((s) => s.value === v)) out.status = v;
    } else if (FILTERS[key] && isId(String(query[key] || ''))) out[key] = String(query[key]);
  }
  return out;
}

/** Options for the declared filters, read from the masters (active, capped). */
export async function filterOptions(def) {
  const out = [];
  for (const key of def.filters || []) {
    if (key === 'status') { out.push({ key, label: 'Status', options: def.statuses || [] }); continue; }
    const f = FILTERS[key];
    if (!f) continue;
    const docs = await find(f.model, { isActive: { $ne: false }, ...(f.where || {}) }, { select: f.select, sort: { name: 1 }, limit: 300 }).catch(() => []);
    out.push({ key, label: f.label, options: docs.map((d) => ({ value: S(d._id), label: f.label_(d) })) });
  }
  return out;
}
