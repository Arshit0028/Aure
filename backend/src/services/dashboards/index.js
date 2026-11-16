import { remember, forget } from '../shortCache.js';
import { logger } from '../../config/logger.js';
import { currentPlantScope } from '../../tenancy/plantScope.js';
import { recordAudit } from '../audit.js';
import { period, readFilters, filterOptions, PRESET_LIST, LIMIT_MS, M, S, isId } from './kit.js';
import { badRequest, forbidden, notFound } from '../../utils/errors.js';
import { monthRange, IDS } from './drills.js';
import command from './command.js';
import sales from './sales.js';
import supply from './supply.js';
import production from './production.js';
import quality from './quality.js';
import finance from './finance.js';
import people from './people.js';

/**
 * Department dashboards: one engine, one payload shape, one drill-down.
 *
 * A dashboard definition (see the files imported above) declares:
 *   id, title, subtitle, group, icon   where it shows and what it is called
 *   perms                              any one of these opens it (and its drill-downs)
 *   filters, statuses                  the filters it reads (validated in kit.readFilters)
 *   build(ctx)                         → { kpis, flow, trend, planActual, breakdowns, lists, notes }
 *   drills                             the transaction lists every KPI, chart and list opens
 *
 * The payload is read only. Each section runs on its own: one that fails is reported in
 * `sectionErrors` and the rest still returns. The whole payload is held 60 seconds per person,
 * plant scope and filter set.
 */

const DEFS = [...command, ...sales, ...supply, ...production, ...quality, ...finance, ...people];
const BY_ID = new Map(DEFS.map((d) => [d.id, d]));

const has = (user, p) => Boolean(user?.permissionSet?.has?.(p));
const canSee = (def, user) => def.perms.some((p) => has(user, p));
/** A drill-down opens for someone who can see the dashboard and read the records behind it. */
const canDrill = (def, key, user) => { const d = def.drills?.[key]; return Boolean(d) && (!d.perms?.length || d.perms.some((p) => has(user, p))); };
/** A drill link whose record parameters are not valid ids (a "not set" segment) opens nothing. */
const validRef = (def, ref) => Object.entries(ref.params || {}).every(([k, v]) => !IDS.has(k) || isId(String(v)) || (v === 'NONE' && def.drills?.[ref.key]?.allowNone?.includes(k)));

/** Drops the drill-downs this person cannot open, so the screen never offers a refusal. */
function pruneDrills(def, user, body) {
  const fix = (o) => { if (o?.drill && (!canDrill(def, o.drill.key, user) || !validRef(def, o.drill))) o.drill = null; return o; };
  (body.kpis || []).forEach(fix);
  (body.attention || []).forEach(fix);
  (body.flow?.steps || []).forEach(fix);
  if (body.trend) { fix(body.trend); (body.trend.series || []).forEach(fix); }
  (body.planActual?.rows || []).forEach(fix);
  if (body.planActual) fix(body.planActual);
  for (const b of body.breakdowns || []) { fix(b); (b.items || []).forEach(fix); }
  for (const l of body.lists || []) { fix(l); (l.rows || []).forEach((r) => { if (r._drill && !canDrill(def, r._drill.key, user)) r._drill = null; }); }
  return body;
}

/** The dashboards this person may open, in the order of the plant flow. */
export function catalogue(user) {
  return DEFS.filter((d) => canSee(d, user)).map((d) => ({ id: d.id, title: d.title, subtitle: d.subtitle, group: d.group, icon: d.icon || null }));
}

function definition(id, user) {
  const def = BY_ID.get(String(id));
  if (!def) throw notFound('There is no such dashboard.');
  if (!canSee(def, user)) throw forbidden(`This dashboard needs one of: ${def.perms.join(', ')}.`);
  return def;
}

function context(def, user, query) {
  const errors = [];
  const ctx = {
    user,
    def,
    period: period(query),
    filters: readFilters(def, query),
    has: (...perms) => perms.some((p) => has(user, p)),
    errors,
    memo: new Map(),
    /** Computes a shared figure once per payload (several sections read the order book). */
    once: (key, fn) => { if (!ctx.memo.has(key)) ctx.memo.set(key, Promise.resolve().then(fn)); return ctx.memo.get(key); },
    /** Runs one section; a failure is recorded and the section comes back null. */
    safe: async (name, fn) => {
      /* DASH_TIMING=1 prints how long each section took — how the slow ones were found. */
      const t0 = Date.now();
      try { return await fn(); } catch (err) {
        console.error(`[dashboard ${def.id}] ${name}:`, err.message);
        errors.push({ section: name, message: 'Could not be computed just now.' });
        return null;
      } finally { if (process.env.DASH_TIMING) logger.info({ dashboard: def.id, section: name, ms: Date.now() - t0 }, 'dashboard section'); }
    },
  };
  return ctx;
}

export async function payload(id, { user, query = {} }) {
  const def = definition(id, user);
  const scope = await currentPlantScope().catch(() => null);
  const ctx0 = context(def, user, query);
  const key = `dash:${def.id}:${S(user?._id)}:${scope ? scope.ids.map(String).sort().join(',') : 'all'}:${ctx0.period.preset}:${ctx0.period.from.getTime()}:${ctx0.period.to.getTime()}:${JSON.stringify(ctx0.filters)}`;
  /*
   * A dashboard is read far more often than it changes, and building one costs dozens of
   * queries. With a one-minute life and nothing after it, almost every opening paid the whole
   * bill again: a figure 61 seconds old was thrown away and the person waited for a new one.
   *
   * Now the minute is how long a figure counts as current, and DASHBOARD_STALE_SECONDS (five
   * minutes by default) is how much older it may be while a fresh one is worked out behind the
   * reader. Inside that window the screen appears at once and the next person sees the newer
   * figures. Past it the figure is too old to stand for "now" and the caller waits.
   *
   * The screen always says which it is: every payload carries `asOf`, and the refresh button
   * sends ?refresh=1, which skips the cache and waits for figures taken just now.
   */
  const staleMs = Math.max(0, Number(process.env.DASHBOARD_STALE_SECONDS ?? 300)) * 1000;
  if (query.refresh) forget(key);
  return remember(key, 60_000, async () => {
    const ctx = context(def, user, query);
    const body = pruneDrills(def, user, (await ctx.safe('dashboard', () => def.build(ctx))) || {});
    const options = await filterOptions(def).catch(() => []);
    return {
      id: def.id,
      title: def.title,
      subtitle: def.subtitle,
      asOf: new Date().toISOString(),
      period: { preset: ctx.period.preset, label: ctx.period.label, from: ctx.period.from, to: new Date(ctx.period.to.getTime() - 1), presets: PRESET_LIST },
      filters: { applied: ctx.filters, available: options },
      drills: Object.fromEntries(Object.entries(def.drills || {}).filter(([k]) => canDrill(def, k, user)).map(([k, d]) => [k, d.title])),
      notes: (body.notes || []).filter(Boolean),
      attention: (body.attention || []).filter((a) => a && (a.count == null || a.count > 0)),
      kpis: (body.kpis || []).filter(Boolean),
      flow: body.flow || null,
      departments: body.departments || [],
      trend: body.trend || null,
      planActual: body.planActual || null,
      breakdowns: (body.breakdowns || []).filter(Boolean),
      lists: (body.lists || []).filter(Boolean),
      sectionErrors: ctx.errors,
    };
  }, { staleMs });
}

/* ------------------------------------------------------------------ drill-down */

const escape = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const csvCell = (v) => {
  if (v == null) return '';
  const s = v instanceof Date ? v.toISOString().slice(0, 10) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/**
 * The transactions behind a KPI, chart segment or list: paged, searchable, sortable, exportable.
 * Only the drill's declared params are read; search is a literal match on its declared fields;
 * sort only on its declared columns.
 */
export async function drillDown(id, key, { user, query = {} }) {
  const def = definition(id, user);
  const d = def.drills?.[key];
  if (!d) throw notFound('There is no such list on this dashboard.');
  if (!canDrill(def, key, user)) throw forbidden(`This list needs one of: ${d.perms.join(', ')}.`);
  const ctx = context(def, user, query);
  const params = {};
  for (const p of d.params || []) if (query[p] != null && query[p] !== '') params[p] = String(query[p]).slice(0, 60);
  for (const [p, v] of Object.entries(params)) if (/(^id$|Id$)/.test(p) && !isId(v)) throw badRequest(`${p} is not valid.`);
  ctx.params = params;
  const title = d.titleFor ? d.titleFor(params) : d.title;
  const hint = d.hintFor ? d.hintFor(params) : (d.hint || null);

  let match = await d.match(ctx, params);
  const search = String(query.search || '').trim().slice(0, 80);
  if (search && d.search?.length) {
    const rx = new RegExp(escape(search), 'i');
    match = { $and: [match, { $or: d.search.map((f) => ({ [f]: rx })) }] };
  }
  const sortCol = d.columns.find((c) => c.key === query.sort && c.sort);
  const sort = sortCol ? { [sortCol.sort]: query.dir === 'asc' ? 1 : -1 } : (d.sort || { createdAt: -1 });
  const csv = query.format === 'csv';
  const limit = csv ? 5000 : Math.min(100, Math.max(5, Number(query.limit) || 25));
  const page = csv ? 1 : Math.max(1, Number(query.page) || 1);
  const model = M(d.model);
  if (!model) throw notFound('That list is not available on this installation.');

  const [total, docs] = await Promise.all([
    model.countDocuments(match).maxTimeMS(LIMIT_MS),
    (() => { let q = model.find(match).select(d.select || '').sort(sort).skip((page - 1) * limit).limit(limit).maxTimeMS(LIMIT_MS); if (d.populate) q = q.populate(d.populate); return q.lean(); })(),
  ]);
  const extra = d.prepare ? await d.prepare(docs, ctx) : null;
  const rows = docs.map((doc) => d.row(doc, extra, ctx));
  const columns = d.columns.map(({ key: k, label, format, sort: s }) => ({ key: k, label, format, sortable: Boolean(s) }));

  if (csv) {
    await recordAudit({ action: 'EXPORT', module: 'reports', entityType: 'Dashboard', entityNumber: `${def.id}/${key}`, actor: user, message: `Exported ${rows.length} row(s) of "${title}" from the ${def.title} dashboard` }).catch(() => {});
    const lines = [columns.map((c) => csvCell(c.label)).join(','), ...rows.map((r) => columns.map((c) => csvCell(r[c.key])).join(','))];
    return { csv: `﻿${lines.join('\r\n')}`, filename: `${def.id}-${key}-${new Date().toISOString().slice(0, 10)}.csv` };
  }
  const span = params.month ? monthRange(params.month) : { start: ctx.period.from, end: ctx.period.to };
  const label = params.month ? new Date(span.start.getTime() + 6 * 3600e3).toLocaleString('en-IN', { month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' }) : ctx.period.label;
  return { dashboard: { id: def.id, title: def.title }, key, title, hint, params, columns, rows, page, limit, total, period: { label, from: span.start, to: new Date(span.end.getTime() - 1) } };
}

export { DEFS };
export default { catalogue, payload, drillDown };
