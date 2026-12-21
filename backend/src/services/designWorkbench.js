import mongoose from 'mongoose';
import { OrderInquiry } from '../models/orderInquiry.js';
import { OrderLifecycle } from '../models/orderLifecycle.js';
import { designQueue } from './o2c/queues.js';
import { parseQuery } from '../utils/http.js';
import { registerPage, withPartySearch } from './orderSearch.js';
import { designLinesFor, shopfloorLabel, shopfloorOf, shopfloorPlantIds } from './shopfloors.js';
import { canAssignDesign, workView } from './designWork.js';
import { forbidden } from '../utils/errors.js';

/**
 * The Design workbench — two desks over the same records.
 *
 *   head   the Design Head: what came in and is not assigned, each engineer's load, what is with
 *          the customer, revisions asked for, overdue and due this week, and what went to Production
 *   me     an engineer: the work assigned to them, by due date
 *
 * Read from the inquiries (OrderInquiry.design) and the orders on the design desk (designQueue,
 * OrderLifecycle.designWork): nothing here is stored or typed; every figure is a count of records.
 */

const S = (v) => String(v?._id ?? v ?? '');
const DAY = 864e5;
const INQ_OPEN = ['WITH_DESIGN', 'IN_DESIGN', 'CUSTOMER_REVIEW', 'REVISION', 'APPROVED'];
const STEP_WORD = { NEW: 'New from Sales', REVIEW: 'Technical review', BOM: 'BOM', DRAWINGS: 'Drawings', COSTING: 'Finalise cost', APPROVAL: 'Awaiting management approval', FREEZE: 'Freeze', HANDOVER: 'Hand over to Production', DONE: 'With Production' };
const INQ_WORD = { WITH_DESIGN: 'To assign', IN_DESIGN: 'In design', CUSTOMER_REVIEW: 'With the customer', REVISION: 'Revision asked', APPROVED: 'Approved — with Sales to convert' };

/** Pure: one workbench row's state words and flags. Tested. */
export function stateOf(row, now = Date.now()) {
  const due = row.dueDate ? new Date(row.dueDate).getTime() : null;
  const finished = row.kind === 'inquiry' ? row.status === 'APPROVED' : row.step === 'DONE';
  return {
    unassigned: !row.engineer,
    notStarted: Boolean(row.engineer && !row.startedAt),
    withCustomer: ['SENT', 'ON_HOLD'].includes(row.approvalStatus),
    onHold: row.approvalStatus === 'ON_HOLD',
    revision: row.approvalStatus === 'CHANGES_REQUESTED',
    overdue: Boolean(due && due < now && !finished),
    dueSoon: Boolean(due && due >= now && due < now + 7 * DAY && !finished),
    finished,
  };
}

export async function workbench({ user, view = 'me', see = {} }) {
  const head = canAssignDesign(user);
  if (view === 'head' && !head) throw forbidden('The Design Head\'s workbench is for authorized Design Heads, coordinators and management.');
  if (!user?.permissionSet?.has?.('design.read')) throw forbidden('The design workbench is for Design (design.read).');
  const mineOnly = view !== 'head';
  const lines = designLinesFor(user);

  /* Inquiries with Design */
  const iq = { deletedAt: null, status: { $in: INQ_OPEN } };
  if (lines) iq.productLine = { $in: lines };
  if (mineOnly) iq['design.engineer'] = user._id;
  const inquiries = await OrderInquiry.find(iq).sort({ createdAt: -1 }).limit(400)
    .select('number title status priority customerName productLine design createdAt sentToDesignAt').lean();

  /* Orders on the design desk */
  const orders = await designQueue({ user, see, engineer: mineOnly ? 'me' : undefined });

  const rows = [];
  for (const i of inquiries) {
    const w = workView(i.design);
    rows.push({
      kind: 'inquiry', _id: i._id, number: i.number, title: i.title, customer: i.customerName || null, priority: i.priority,
      lines: i.productLine ? [shopfloorLabel(i.productLine)] : [], status: i.status, stage: INQ_WORD[i.status] || i.status,
      engineer: w.engineer, dueDate: w.dueDate, startedAt: w.startedAt, approvalStatus: w.approvalStatus, rounds: w.rounds.length,
      revisions: w.rounds.filter((r) => r.decision === 'CHANGES_REQUESTED').length, receivedAt: i.sentToDesignAt || i.createdAt,
      link: `/design/inquiries/${i._id}`,
    });
  }
  for (const o of orders.rows) {
    rows.push({
      kind: 'order', _id: o.order._id, number: o.order.number, title: o.order.customerPoNumber ? `PO ${o.order.customerPoNumber}` : null, customer: o.order.customer?.name || null,
      lines: (o.lines || []).map((l) => l.label), step: o.step, stage: STEP_WORD[o.step] || o.step,
      engineer: o.work?.engineer || null, dueDate: o.work?.dueDate || null, startedAt: o.work?.startedAt || null, approvalStatus: o.work?.approvalStatus || 'NONE',
      rounds: o.work?.rounds || 0, revisions: null, receivedAt: o.handover?.at || null, fromInquiry: o.work?.fromInquiry?.number || null, directForward: o.directForward,
      link: `/design/orders/${o.order._id}`,
    });
  }
  const now = Date.now();
  for (const r of rows) r.flags = stateOf(r, now);
  const open = rows.filter((r) => !r.flags.finished);
  const kpis = {
    total: open.length,
    unassigned: open.filter((r) => r.flags.unassigned).length,
    notStarted: open.filter((r) => r.flags.notStarted).length,
    inProgress: open.filter((r) => r.engineer && r.startedAt && !r.flags.withCustomer).length,
    withCustomer: open.filter((r) => r.flags.withCustomer).length,
    revisions: open.filter((r) => r.flags.revision).length,
    overdue: open.filter((r) => r.flags.overdue).length,
    dueThisWeek: open.filter((r) => r.flags.dueSoon).length,
    toConvert: rows.filter((r) => r.kind === 'inquiry' && r.status === 'APPROVED').length,
  };

  /* Handed to Production in the last 30 days (orders), by whom */
  const since = new Date(now - 30 * DAY);
  const hq = { 'productionHandover.at': { $gte: since } };
  if (mineOnly) hq['designWork.engineer'] = user._id;
  const handed = await OrderLifecycle.find(hq).sort({ 'productionHandover.at': -1 }).limit(200)
    .select('salesOrder soNumber productionHandover.at productionHandover.byName designWork.engineer designWork.engineerName directForward.at').lean();
  const visible = new Set((await mongoose.models.SalesOrder.find({ _id: { $in: handed.map((h) => h.salesOrder) } }).select('_id').lean()).map((s) => S(s._id)));
  const handovers = handed.filter((h) => visible.has(S(h.salesOrder))).map((h) => ({
    _id: h.salesOrder, number: h.soNumber, at: h.productionHandover.at, byName: h.productionHandover.byName || null,
    engineer: h.designWork?.engineerName || null, direct: Boolean(h.directForward?.at), link: `/design/orders/${h.salesOrder}`,
  }));
  kpis.handedOver30d = handovers.length;

  /* Each engineer's load (the head's desk) */
  let engineers = [];
  if (!mineOnly) {
    const by = new Map();
    const row = (id, name) => { const k = S(id); if (!by.has(k)) by.set(k, { _id: id, name, open: 0, notStarted: 0, withCustomer: 0, revisions: 0, overdue: 0, dueThisWeek: 0, handedOver30d: 0 }); return by.get(k); };
    for (const r of open) {
      if (!r.engineer) continue;
      const e = row(r.engineer._id, r.engineer.name);
      e.open += 1;
      if (r.flags.notStarted) e.notStarted += 1;
      if (r.flags.withCustomer) e.withCustomer += 1;
      if (r.flags.revision) e.revisions += 1;
      if (r.flags.overdue) e.overdue += 1;
      if (r.flags.dueSoon) e.dueThisWeek += 1;
    }
    for (const h of handed) if (h.designWork?.engineer && visible.has(S(h.salesOrder))) row(h.designWork.engineer, h.designWork.engineerName).handedOver30d += 1;
    engineers = [...by.values()].sort((a, b) => b.overdue - a.overdue || b.open - a.open || String(a.name).localeCompare(String(b.name)));
  }

  const rank = (r) => (r.flags.overdue ? 0 : r.flags.unassigned ? 1 : r.flags.revision ? 2 : r.flags.withCustomer ? 4 : 3);
  const items = rows.sort((a, b) => rank(a) - rank(b)
    || (a.dueDate ? new Date(a.dueDate).getTime() : Infinity) - (b.dueDate ? new Date(b.dueDate).getTime() : Infinity)
    || new Date(b.receivedAt || 0) - new Date(a.receivedAt || 0));

  return { view: mineOnly ? 'me' : 'head', scope: { head, lines: lines ? lines.map(shopfloorLabel) : null }, kpis, engineers, items, handovers: handovers.slice(0, 50) };
}

export default { workbench, stateOf };

// The work queue derives active steps only. Browse the underlying orders
// independently of confirmation, handover, workflow step and queue limits.
export async function designRegister(user, { q, page }) {
  if (!user?.permissionSet?.has?.('design.read')) throw forbidden('Design access required.');
  const { SalesOrder, Item, Customer } = mongoose.models;
  const search = parseQuery({ query: { q: String(q || '').trim() } }, { searchable: ['number', 'customerPoNumber'] });
  const filter = await withPartySearch({ deletedAt: null, status: { $ne: 'CANCELLED' }, ...search.filter }, 'customer', Customer);
  // Match the workbench's personal desk and shop-floor restrictions before counting.
  if (!canAssignDesign(user)) {
    const mine = await OrderLifecycle.find({ 'designWork.engineer': user._id }).select('salesOrder').lean();
    filter._id = { $in: mine.map(row => row.salesOrder) };
  }
  const lines = designLinesFor(user);
  if (lines) {
    const national = await shopfloorPlantIds();
    const visible = [];
    let offset = 0;
    for (;;) {
      const batch = await SalesOrder.find(filter).sort({ _id: 1 }).skip(offset).limit(200).select('lines.item').lean();
      if (!batch.length) break;
      const ids = [...new Set(batch.flatMap(o => (o.lines || []).map(l => S(l.item))).filter(Boolean))];
      const items = await Item.find({ _id: { $in: ids } }).select('plant category subCategory specSheet').lean();
      const byId = new Map(items.map(i => [S(i), i]));
      for (const o of batch) {
        if (!o.lines?.length || o.lines.some(l => lines.includes(shopfloorOf(byId.get(S(l.item)), national).key))) visible.push(o._id);
      }
      if (batch.length < 200) break;
      offset += batch.length;
    }
    filter._id = { $in: visible };
  }
  return registerPage(SalesOrder, filter, page);
}
