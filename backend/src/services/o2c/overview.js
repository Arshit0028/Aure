import mongoose from 'mongoose';
import { deriveMany } from './derive.js';
import { JOURNEY, journeyOf } from './journey.js';
import { committedDate } from '../dashboardOverview.js';
import { remember, forget } from '../shortCache.js';
import { currentPlantScope } from '../../tenancy/plantScope.js';

/**
 * The SO control tower's portfolio view (round 99): every open sales order on one screen, for
 * management — where it is, who has it, how late it is, what it is waiting on, what it was costed
 * at, and how much of it is made, shipped, billed and collected.
 *
 * Read only, and nothing new is recorded to make it: each figure comes from the record its own
 * department keeps (the derived journey, the order's lifecycle and costing rounds, work orders,
 * invoices, approval requests, order packages). A figure the reader may not see is left out, not
 * zeroed — costing to whoever sees design cost, money to whoever sees profit.
 *
 * Held for 30 seconds per person and plant scope (served stale while refreshed, like the
 * dashboards), so a room of managers refreshing does not re-derive every order each time.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const DAY = 86_400_000;
const dayNo = (d) => Math.floor(new Date(d).getTime() / DAY);

const LATE_JOURNEYS = ['SO_RECEIVED', 'DESIGN', 'PRODUCTION', 'QUALITY', 'DISPATCH'];
const marginFloor = () => Number(process.env.O2C_MARGIN_FLOOR_PCT ?? 10);

/**
 * Pure: how one order stands against its committed date. `shipped` = nothing left to dispatch.
 *   DELAYED     the date has passed and goods are still to go
 *   AT_RISK     due within `riskDays` and not yet at dispatch
 *   ON_TRACK    due later
 *   NO_DATE     nobody committed a date
 *   SHIPPED     everything has gone
 */
export function delayOf({ due, today = new Date(), journey, shipped = false, riskDays = 7 }) {
  if (shipped || !LATE_JOURNEYS.includes(journey)) return { state: 'SHIPPED', days: null };
  if (!due) return { state: 'NO_DATE', days: null };
  const days = dayNo(due) - dayNo(today);
  if (days < 0) return { state: 'DELAYED', days: -days };
  if (days <= riskDays && journey !== 'DISPATCH') return { state: 'AT_RISK', days };
  return { state: 'ON_TRACK', days };
}

/** Pure: the order's costing as the approved (else submitted) round says. */
export function costingOf(lc) {
  const rounds = lc?.costing?.rounds || [];
  const approved = [...rounds].reverse().find((r) => r.status === 'APPROVED');
  const submitted = [...rounds].reverse().find((r) => r.status === 'SUBMITTED');
  const r = approved || submitted || null;
  return {
    status: lc?.costing?.status || 'NOT_SUBMITTED',
    basis: approved ? 'APPROVED' : submitted ? 'AWAITING_APPROVAL' : null,
    orderValue: r ? r2(r.orderValue) : null,
    totalCost: r ? r2(r.totalCost) : null,
    margin: r ? r2(r.margin) : null,
    marginPct: r?.marginPct ?? null,
    submittedAt: submitted?.submittedAt || null,
  };
}

/** Pure: the summary tiles from the rows. */
export function summarise(rows, { see = {}, floor = marginFloor() } = {}) {
  const sum = (f) => r2(rows.reduce((t, r) => t + (Number(f(r)) || 0), 0));
  const delayed = rows.filter((r) => r.delay.state === 'DELAYED');
  const costed = rows.filter((r) => r.costing && r.costing.basis === 'APPROVED' && r.costing.orderValue > 0);
  const out = {
    orders: rows.length,
    value: sum((r) => r.order.grandTotal),
    delayed: { count: delayed.length, value: sum((r) => (r.delay.state === 'DELAYED' ? r.order.grandTotal : 0)), worstDays: delayed.reduce((m, r) => Math.max(m, r.delay.days || 0), 0) },
    atRisk: rows.filter((r) => r.delay.state === 'AT_RISK').length,
    noDate: rows.filter((r) => r.delay.state === 'NO_DATE').length,
    attention: rows.filter((r) => r.attention > 0).length,
    stuck: rows.filter((r) => (r.atStepDays ?? 0) >= 7).length,
  };
  if (see.designCost) {
    const value = sum((r) => (costed.includes(r) ? r.costing.orderValue : 0));
    const margin = sum((r) => (costed.includes(r) ? r.costing.margin : 0));
    out.costing = {
      approved: costed.length,
      awaitingApproval: rows.filter((r) => r.costing?.status === 'SUBMITTED').length,
      notCosted: rows.filter((r) => !r.costing || r.costing.status === 'NOT_SUBMITTED').length,
      plannedMarginPct: value > 0 ? r2((margin / value) * 100) : null,
      plannedMargin: margin,
      belowFloor: costed.filter((r) => Number(r.costing.marginPct) < floor).length,
      floorPct: floor,
    };
  }
  if (see.profit) {
    out.money = {
      invoiced: sum((r) => r.money?.invoiced),
      outstanding: sum((r) => r.money?.outstanding),
      overdue: sum((r) => r.money?.overdue),
      received: sum((r) => r.money?.received),
    };
  }
  return out;
}

/** Pure: orders per department holding them, with how many are late and the longest wait. */
export function byDepartment(rows) {
  const map = new Map();
  for (const r of rows) {
    const k = r.current.department || 'Unassigned';
    const e = map.get(k) || { department: k, orders: 0, value: 0, delayed: 0, attention: 0, longestAtStepDays: 0 };
    e.orders += 1;
    e.value = r2(e.value + Number(r.order.grandTotal || 0));
    if (r.delay.state === 'DELAYED') e.delayed += 1;
    if (r.attention > 0) e.attention += 1;
    e.longestAtStepDays = Math.max(e.longestAtStepDays, r.atStepDays || 0);
    map.set(k, e);
  }
  return [...map.values()].sort((a, b) => b.delayed - a.delayed || b.orders - a.orders);
}

async function computePortfolio({ see, include, limit }) {
  const today = new Date();
  const q = { deletedAt: null };
  if (include !== 'closed') q.status = { $nin: ['CANCELLED', 'CLOSED'] };
  const sos = await M('SalesOrder').find(q).sort({ date: -1, createdAt: -1 }).limit(limit)
    .select('number date status customer customerPoNumber grandTotal deliveryDate promisedDate lines._id lines.quantity lines.deliveryDate lines.item')
    .populate('customer', 'name code').lean();
  if (!sos.length) return { rows: [], summary: summarise([], { see }), departments: [], decisions: [], journeys: {} };
  const ids = sos.map((s) => s._id);

  const [derived, lcs, wos, invoices, packages] = await Promise.all([
    deriveMany(ids),
    M('OrderLifecycle').find({ salesOrder: { $in: ids } }).select('salesOrder costing.status costing.rounds current.since current.code').lean(),
    M('WorkOrder').find({ salesOrder: { $in: ids }, status: { $ne: 'CANCELLED' } }).select('salesOrder quantity producedQty dispatchedQty productionStage materialStatus requiredBy orderPackage').lean(),
    see.profit ? M('SalesInvoice').find({ salesOrder: { $in: ids }, status: { $nin: ['CANCELLED', 'VOID', 'DRAFT'] } }).select('salesOrder grandTotal amountPaid outstanding dueDate').lean() : [],
    M('OrderPackage') ? M('OrderPackage').find({ salesOrder: { $in: ids } }).select('salesOrder ref').lean() : [],
  ]);
  const dOf = new Map(derived.map((d) => [S(d.order._id), d]));
  const lcOf = new Map(lcs.map((l) => [S(l.salesOrder), l]));
  const group = (list) => { const m = new Map(); for (const x of list) { const k = S(x.salesOrder); if (!m.has(k)) m.set(k, []); m.get(k).push(x); } return m; };
  const wosOf = group(wos); const invOf = group(invoices); const pkgOf = group(packages);

  const rows = [];
  for (const so of sos) {
    const d = dOf.get(S(so._id));
    if (!d) continue;
    const j = journeyOf(d);
    const lc = lcOf.get(S(so._id));
    const mine = wosOf.get(S(so._id)) || [];
    const ordered = (so.lines || []).reduce((t, l) => t + Number(l.quantity || 0), 0);
    const planned = mine.reduce((t, w) => t + Number(w.quantity || 0), 0);
    const produced = mine.reduce((t, w) => t + Number(w.producedQty || 0), 0);
    const dispatched = mine.reduce((t, w) => t + Number(w.dispatchedQty || 0), 0);
    const shipped = ordered > 0 && dispatched >= ordered - 0.0005;
    const due = committedDate(so);
    const row = {
      order: { _id: so._id, number: so.number, date: so.date, status: so.status, customer: so.customer ? { _id: so.customer._id, name: so.customer.name, code: so.customer.code } : null, customerPoNumber: so.customerPoNumber || null, grandTotal: r2(so.grandTotal) },
      current: { code: d.current.code, name: d.current.name, department: d.current.department, status: d.current.status, summary: d.current.summary },
      journey: { current: j.current, stages: j.stages.map((s) => ({ key: s.key, label: s.label, status: s.status })) },
      attention: d.attention.length,
      attentionItems: d.attention.slice(0, 3).map((a) => a.name),
      due, delay: delayOf({ due, today, journey: j.current, shipped }),
      atStepDays: lc?.current?.since ? Math.max(0, dayNo(today) - dayNo(lc.current.since)) : null,
      progress: { ordered: r2(ordered), planned: r2(planned), produced: r2(produced), dispatched: r2(dispatched), workOrders: mine.length },
      packages: (pkgOf.get(S(so._id)) || []).map((p) => ({ _id: p._id, ref: p.ref })),
    };
    if (see.designCost) row.costing = costingOf(lc);
    if (see.profit) {
      const inv = invOf.get(S(so._id)) || [];
      row.money = {
        invoiced: r2(inv.reduce((t, i) => t + Number(i.grandTotal || 0), 0)),
        received: r2(inv.reduce((t, i) => t + Number(i.amountPaid || 0), 0)),
        outstanding: r2(inv.reduce((t, i) => t + Number(i.outstanding ?? (Number(i.grandTotal || 0) - Number(i.amountPaid || 0))), 0)),
        overdue: r2(inv.filter((i) => i.dueDate && new Date(i.dueDate) < today).reduce((t, i) => t + Number(i.outstanding ?? 0), 0)),
      };
    }
    rows.push(row);
  }

  /* What is waiting on a decision, across the plant — counts by kind, and the oldest few. */
  const pending = await M('ApprovalRequest').find({ status: 'PENDING' }).select('module entityType entityNumber amount createdAt').sort({ createdAt: 1 }).limit(500).lean();
  const kinds = new Map();
  for (const p of pending) {
    const k = `${p.module}|${p.entityType}`;
    const e = kinds.get(k) || { module: p.module, entityType: p.entityType, count: 0, oldest: null, items: [] };
    e.count += 1;
    if (!e.oldest || p.createdAt < e.oldest) e.oldest = p.createdAt;
    if (e.items.length < 3) e.items.push({ number: p.entityNumber, since: p.createdAt });
    kinds.set(k, e);
  }
  const decisions = [...kinds.values()].sort((a, b) => b.count - a.count);
  if (see.designCost) {
    const awaiting = rows.filter((r) => r.costing?.status === 'SUBMITTED');
    if (awaiting.length) decisions.unshift({ module: 'costing', entityType: 'OrderCosting', count: awaiting.length, oldest: awaiting.reduce((m, r) => (!m || (r.costing.submittedAt && r.costing.submittedAt < m) ? r.costing.submittedAt : m), null), items: awaiting.slice(0, 3).map((r) => ({ number: r.order.number, since: r.costing.submittedAt, salesOrder: r.order._id })) });
  }

  const journeys = Object.fromEntries(JOURNEY.map((x) => [x.key, rows.filter((r) => r.journey.current === x.key).length]));
  return { rows, summary: summarise(rows, { see }), departments: byDepartment(rows), decisions, journeys };
}

/** The portfolio, cached per person, plant scope and switches. */
export async function portfolio({ user, see = {}, include = 'open', limit = 200, fresh = false } = {}) {
  const scope = await currentPlantScope().catch(() => null);
  const lim = Math.min(Math.max(Number(limit) || 200, 1), 300);
  const key = `o2c:portfolio:${S(user?._id)}:${scope ? scope.ids.map(String).sort().join(',') : 'all'}:${include}:${lim}:${see.designCost ? 1 : 0}${see.profit ? 1 : 0}`;
  if (fresh) forget(key);
  const staleMs = Math.max(0, Number(process.env.DASHBOARD_STALE_SECONDS ?? 300)) * 1000;
  return remember(key, 30_000, () => computePortfolio({ see, include, limit: lim }), { staleMs });
}

export default { portfolio, delayOf, costingOf, summarise, byDepartment };
