import mongoose from 'mongoose';
import { deriveMany } from './derive.js';
import { journeyOf, journeyOfCode } from './journey.js';
import { OrderLifecycle } from '../../models/orderLifecycle.js';
import { shopfloorOf, floorsFor, shopfloorLabel, designLinesFor, nationalFloorPlantId } from '../shopfloors.js';
import { getPolicy } from './policy.js';
import { canAssignDesign, workView } from '../designWork.js';

/**
 * Department queues over the one sales-order id — each department sees the orders waiting on it,
 * read from the same records the O2C control tower reads.
 *
 *   designQueue        Design: SO → handover received → technical review → BOM → drawings →
 *                      final cost → management approval → freeze → handover to Production
 *   productionInbox    Production: orders Design has handed over, by shop floor
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (code) => Number(String(code).replace('O2C-', ''));
const OPEN = ['IN_PROGRESS', 'ATTENTION', 'WAITING'];
const rx = (s) => new RegExp(String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

/* The design steps in the order Design works them (the BOM before the drawings, as the plant does). */
const DESIGN_ORDER = ['O2C-201', 'O2C-202', 'O2C-203', 'O2C-204', 'O2C-206', 'O2C-205', 'O2C-301', 'O2C-302', 'O2C-303', 'O2C-305', 'O2C-306', 'O2C-307', 'O2C-304', 'O2C-308', 'O2C-309'];
const stepOfCode = (code) => {
  const n = num(code);
  if (n >= 201 && n <= 204) return 'REVIEW';
  if (n === 206) return 'BOM';
  if (n === 205) return 'DRAWINGS';
  if (n === 304) return 'APPROVAL';
  if (n >= 301 && n <= 307) return 'COSTING';
  if (n === 308) return 'FREEZE';
  if (n === 309) return 'HANDOVER';
  return null;
};

export const DESIGN_TABS = [
  { key: 'NEW', label: 'New from Sales' },
  { key: 'REVIEW', label: 'Technical review' },
  { key: 'BOM', label: 'BOM' },
  { key: 'DRAWINGS', label: 'Drawings' },
  { key: 'COSTING', label: 'Finalise cost' },
  { key: 'APPROVAL', label: 'Awaiting approval' },
  { key: 'FREEZE', label: 'Freeze' },
  { key: 'HANDOVER', label: 'Hand over' },
  { key: 'DONE', label: 'Handed to Production' },
];

/**
 * Pure: where an order stands in Design. null — not with Design (Sales has not handed it over).
 * Tested.
 */
export function designStepOf(derived, lc) {
  const enforced = derived.enforced;
  const dh = lc?.designHandover || {};
  /* Management sent it straight to Production (Design unavailable): it is not waiting on Design. */
  if (lc?.directForward?.at && lc?.productionHandover?.at) return 'DONE';
  if (enforced && !dh.at) return null;
  /* An order confirmed before the workflow went live is Design's only while it is at a design step. */
  if (!enforced && !dh.at && journeyOfCode(derived.current.code) !== 'DESIGN') return lc?.productionHandover?.at ? 'DONE' : null;
  if (dh.at && !dh.acknowledgedAt && !lc?.productionHandover?.at) return 'NEW';
  const byCode = new Map(derived.stages.map((s) => [s.code, s]));
  for (const code of DESIGN_ORDER) {
    const s = byCode.get(code);
    if (s && OPEN.includes(s.status)) return stepOfCode(code);
  }
  return 'DONE';
}

/**
 * Design's desk: every confirmed order with Design, by step. With a `user`, the desk is theirs: the
 * Design Head (and management) sees every order on their product lines; an engineer, when the
 * company keeps engineers to assigned work (O2C policy), only the orders assigned to them.
 */
export async function designQueue({ tab, search, limit = 200, see = {}, user = null, engineer = null } = {}) {
  const q = { deletedAt: null, confirmedAt: { $ne: null }, status: { $nin: ['CANCELLED', 'CLOSED'] } };
  if (search) q.$or = [{ number: rx(search) }, { customerPoNumber: rx(search) }];
  const sos = await M('SalesOrder').find(q).sort({ date: -1, createdAt: -1 }).limit(Math.min(Number(limit) || 200, 300))
    .select('_id customer deliveryDate lines.item').lean();
  const policy = user ? await getPolicy() : null;
  const head = user ? canAssignDesign(user) : true;
  const assignedOnly = Boolean(user && !head && policy?.engineersSeeAssignedOnly);
  const myLines = user ? designLinesFor(user) : null;
  const itemIds = [...new Set(sos.flatMap((s) => (s.lines || []).map((l) => S(l.item))).filter(Boolean))];
  const items = new Map(itemIds.length ? (await M('Item').find({ _id: { $in: itemIds } }).select('plant category subCategory specSheet').lean()).map((i) => [S(i._id), i]) : []);
  const nationalPlant = await nationalFloorPlantId();
  const linesOfOrder = (so) => [...new Set((so.lines || []).map((l) => shopfloorOf(items.get(S(l.item)),nationalPlant).key))];
  const derived = await deriveMany(sos.map((s) => s._id));
  const lcs = new Map((await OrderLifecycle.find({ salesOrder: { $in: sos.map((s) => s._id) } }).lean()).map((l) => [S(l.salesOrder), l]));
  const extra = new Map(sos.map((s) => [S(s._id), s]));
  const customers = new Map((await M('Customer').find({ _id: { $in: [...new Set(sos.map((s) => S(s.customer)).filter(Boolean))] } }).select('name code').lean()).map((c) => [S(c._id), c]));
  const recent = Date.now() - 60 * 864e5;

  const all = [];
  for (const d of derived) {
    const lc = lcs.get(S(d.order._id)) || null;
    const step = designStepOf(d, lc);
    if (!step) continue;
    /* "Handed to Production" keeps the last two months; older orders are the tower's business. */
    if (step === 'DONE' && !(lc?.productionHandover?.at && new Date(lc.productionHandover.at).getTime() > recent)) continue;
    const orderLines = linesOfOrder(extra.get(S(d.order._id)) || {});
    if (myLines && orderLines.length && !orderLines.some((k) => myLines.includes(k))) continue;
    const mine = S(lc?.designWork?.engineer) === S(user?._id);
    if (assignedOnly && !mine) continue;
    if (engineer === 'none' && lc?.designWork?.engineer) continue;
    if (engineer && engineer !== 'none' && engineer !== 'me' && S(lc?.designWork?.engineer) !== S(engineer)) continue;
    if (engineer === 'me' && !mine) continue;
    const st = new Map(d.stages.map((s) => [s.code, s]));
    const rounds = lc?.costing?.rounds || [];
    const lastRound = rounds.at(-1);
    all.push({
      order: { _id: d.order._id, number: d.order.number, date: d.order.date, customerPoNumber: d.order.customerPoNumber, grandTotal: d.order.grandTotal, deliveryDate: extra.get(S(d.order._id))?.deliveryDate || null, customer: customers.get(S(d.order.customer)) || null },
      enforced: d.enforced, step,
      current: { code: d.current.code, name: d.current.name, summary: d.current.summary },
      handover: lc?.designHandover?.at ? { at: lc.designHandover.at, byName: lc.designHandover.byName, acknowledgedAt: lc.designHandover.acknowledgedAt || null, acknowledgedByName: lc.designHandover.acknowledgedByName || null, documents: (lc.designHandover.documents || []).length } : null,
      drawings: st.get('O2C-205')?.summary || '', bom: st.get('O2C-206')?.summary || '',
      costing: { status: lc?.costing?.status || 'NOT_SUBMITTED', round: lastRound?.round || null, marginPct: see.designCost ? lastRound?.marginPct ?? null : undefined, totalCost: see.designCost && lastRound ? r2(lastRound.totalCost) : undefined },
      productionHandover: lc?.productionHandover?.at ? { at: lc.productionHandover.at, byName: lc.productionHandover.byName } : null,
      openClarifications: (lc?.clarifications || []).filter((c) => c.type === 'TECHNICAL' && ['OPEN', 'SENT', 'ANSWERED'].includes(c.status)).length,
      work: (() => { const w = workView(lc?.designWork); return { engineer: w.engineer, dueDate: w.dueDate, overdue: w.overdue && step !== 'DONE', startedAt: w.startedAt, approvalStatus: w.approvalStatus, rounds: w.rounds.length, waived: Boolean(w.waived), fromInquiry: w.fromInquiry }; })(),
      lines: orderLines.map((k) => ({ key: k, label: shopfloorLabel(k) })),
      directForward: Boolean(lc?.directForward?.at),
      attention: d.attention.filter((a) => num(a.code) >= 110 && num(a.code) <= 309),
    });
  }
  const counts = Object.fromEntries(DESIGN_TABS.map((t) => [t.key, all.filter((r) => r.step === t.key).length]));
  counts.UNASSIGNED = all.filter((r) => r.step !== 'DONE' && !r.work.engineer).length;
  const rows = tab ? all.filter((r) => r.step === tab) : all.filter((r) => r.step !== 'DONE');
  return { rows, counts, tabs: DESIGN_TABS, scope: { head, assignedOnly, lines: myLines ? myLines.map(shopfloorLabel) : null } };
}

export const PRODUCTION_TABS = [
  { key: 'NEW', label: 'New handovers' },
  { key: 'TO_PLAN', label: 'To plan' },
  { key: 'PLANNED', label: 'Planned / on the floor' },
  { key: 'ALL', label: 'All' },
];

/**
 * Production's inbox: orders Design handed over, each with its work orders on this person's shop
 * floors. An order with none of its work orders on the person's floors is not theirs.
 */
export async function productionInbox({ tab = 'NEW', floor, search, user } = {}) {
  const policy = await getPolicy();
  const lq = { 'closure.status': { $nin: ['CLOSED', 'SHORT_CLOSED'] } };
  if (!policy.parallelDesignActive) lq['productionHandover.at'] = { $ne: null };
  else {
    const confirmed = await M('SalesOrder').find({ confirmedAt: { $ne: null }, deletedAt: null, status: { $nin: ['CANCELLED','CLOSED'] } }).select('_id confirmedAt').lean();
    lq.$or = [{ 'productionHandover.at': { $ne: null } }, { salesOrder: { $in: confirmed.filter(o=>o.confirmedAt).map(o=>o._id) } }];
  }
  if (search) lq.soNumber = rx(search);
  const lcs = await OrderLifecycle.find(lq).sort({ 'productionHandover.at': -1 }).limit(300).lean();
  if (!lcs.length) return { rows: [], counts: Object.fromEntries(PRODUCTION_TABS.map((t) => [t.key, 0])), tabs: PRODUCTION_TABS };
  const soIds = lcs.map((l) => l.salesOrder);
  const sos = new Map((await M('SalesOrder').find({ _id: { $in: soIds }, deletedAt: null, status: { $ne: 'CANCELLED' } }).select('number customer customerPoNumber deliveryDate date confirmedAt status').populate('customer', 'name code').lean()).map((s) => [S(s._id), s]));
  const wos = await M('WorkOrder').find({ salesOrder: { $in: soIds }, status: { $ne: 'CANCELLED' } })
    .select('number salesOrder item quantity producedQty status productionStage materialStatus plannedStart plannedEnd planSequence planWorkCenter actualStart requiredBy sentToInspectionAt')
    .populate('item', 'sku name plant category subCategory specSheet').sort({ number: 1 }).lean();
  const mine = floorsFor(user);
  const wanted = floor ? [floor] : mine;
  const nationalPlant = await nationalFloorPlantId();
  const byOrder = new Map();
  for (const w of wos) {
    const f = shopfloorOf(w.item,nationalPlant);
    if (wanted && !wanted.includes(f.key)) continue;
    if (!byOrder.has(S(w.salesOrder))) byOrder.set(S(w.salesOrder), []);
    byOrder.get(S(w.salesOrder)).push({
      _id: w._id, number: w.number, item: w.item ? { sku: w.item.sku, name: w.item.name } : null, shopfloor: f.key, shopfloorLabel: f.label,
      quantity: w.quantity, producedQty: w.producedQty || 0, status: w.status, productionStage: w.productionStage, materialStatus: w.materialStatus,
      plannedStart: w.plannedStart || null, plannedEnd: w.plannedEnd || null, planSequence: w.planSequence ?? null, planWorkCenter: w.planWorkCenter || null, actualStart: w.actualStart || null, requiredBy: w.requiredBy || null, sentToQualityAt: w.sentToInspectionAt || null,
    });
  }
  const all = [];
  for (const lc of lcs) {
    const so = sos.get(S(lc.salesOrder));
    const list = byOrder.get(S(lc.salesOrder)) || [];
    if (!so || !list.length) continue;
    const ph = lc.productionHandover || {};
    const parallel = !ph.at && policy.parallelDesignActive && Boolean(so.confirmedAt) && !['CANCELLED','CLOSED'].includes(so.status);
    if (!ph.at && !parallel) continue;
    const priorPlans=new Map((lc.planning?.workOrders||[]).map(p=>[S(p.workOrder),p]));
    for(const w of list) w.planNote=priorPlans.get(S(w._id))?.note || '';
    // Classify the current visible floor's queue from its own saved dates.
    // The lifecycle aggregate is still the order-wide source of truth.
    const planned = list.every(w=>Boolean(w.plannedStart && w.plannedEnd));
    const key = parallel ? (planned ? 'PLANNED' : 'NEW') : !ph.acknowledgedAt ? 'NEW' : !planned ? 'TO_PLAN' : 'PLANNED';
    all.push({
      order: { _id: so._id, number: so.number, customer: so.customer || null, customerPoNumber: so.customerPoNumber || null, deliveryDate: so.deliveryDate || null },
      tab: key, parallelDesign: parallel,
      handover: { at: ph.at, byName: ph.byName, note: ph.note || null, acknowledgedAt: ph.acknowledgedAt || null, acknowledgedByName: ph.acknowledgedByName || null },
      frozen: lc.freeze?.at ? { at: lc.freeze.at, byName: lc.freeze.byName } : null,
      planning: planned ? { at: lc.planning.at, byName: lc.planning.byName, workOrders: list.length } : null,
      workOrders: list,
      shopfloors: [...new Set(list.map((w) => w.shopfloorLabel))],
    });
  }
  const counts = Object.fromEntries(PRODUCTION_TABS.map((t) => [t.key, t.key === 'ALL' ? all.length : all.filter((r) => r.tab === t.key).length]));
  return { rows: tab === 'ALL' ? all : all.filter((r) => r.tab === tab), counts, tabs: PRODUCTION_TABS, floors: mine };
}

/** For the board: the journey stage of each order, and a filter on it. */
export async function withJourney(rows) {
  return rows.map((r) => ({ ...r, journey: journeyOf(r) }));
}

export default { DESIGN_TABS, designStepOf, designQueue, PRODUCTION_TABS, productionInbox, withJourney };

