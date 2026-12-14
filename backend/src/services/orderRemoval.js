import mongoose from 'mongoose';
import { badRequest, conflict, notFound } from '../utils/errors.js';
import { recordAudit } from './audit.js';

/**
 * Deleting a sales order with its work orders (round 121) — an order punched by mistake, or punched
 * twice (the JST Nagpur BOQ went in as SO/2026/00008 and again as SO/2026/00014; 00008 and its 64
 * work orders had to go).
 *
 * "Delete" is what the ERP can undo and audit, never a hole in the records:
 *
 *   purchase requisitions   cancelled (procurementWorkflow.cancelRequisition), with the reason
 *   store requisitions      open ones cancelled (storeRequisition.cancelRequisition)
 *   work orders             CANCELLED, their stock reservations released
 *   the sales order         cancelled (orderService.cancelOrder: quotation, proforma, receipts and
 *                           handoffs let go) and archived — gone from every list (deletedAt)
 *   BOMs                    kept: an approved BOM is the panel's, not the order's, and another order
 *                           may be built to it (SO/2026/00014 takes 00008's — round 120)
 *
 * Nothing is done while anything real hangs on the order — it is named instead, for whoever owns it:
 * material issued to a work order (return it), panels produced, in finished goods or dispatched, a
 * purchase order raised on a requisition (cancel the PO), a challan, a shipment, an invoice.
 * The preview shows all of it before anything changes; the order number is typed to confirm.
 */
const M = (n) => mongoose.model(n);
const S = (x) => String(x?._id ?? x ?? '');
const isId = (x) => mongoose.isValidObjectId(x);
const num = (x) => Number(x) || 0;
const has = (name) => mongoose.modelNames().includes(name);

/** What stops a work order being cancelled: real work done against it. Pure. Tested. */
export function workOrderBlockers(w) {
  const out = [];
  const issued = (w.components || []).reduce((t, c) => t + Math.max(0, num(c.issuedQty) - num(c.returnedQty)), 0);
  if (issued > 1e-9) out.push(`material issued to it and not returned (${Math.round(issued * 1000) / 1000} unit(s)) — return it to the store first`);
  if (num(w.producedQty) > 0) out.push(`${num(w.producedQty)} panel(s) produced on it`);
  if (num(w.releasedToFgQty) > 0) out.push(`${num(w.releasedToFgQty)} in finished goods`);
  if (num(w.dispatchedQty) > 0) out.push(`${num(w.dispatchedQty)} dispatched`);
  if (['COMPLETED', 'CLOSED'].includes(w.status)) out.push(`it is ${w.status.toLowerCase()}`);
  return out;
}

/** A requisition's quantity already on purchase orders. Pure. */
export const orderedOn = (pr) => (pr.lines || []).filter((l) => l.status !== 'CANCELLED').reduce((t, l) => t + num(l.orderedQty), 0);

/** Everything the deletion would touch, and everything that stops it. Nothing is changed. */
export async function removalPlan(soId) {
  if (!isId(soId)) throw notFound('Sales order not found');
  const so = await M('SalesOrder').findById(soId)
    .select('number status confirmedAt invoiceStatus deletedAt customer lines._id lines.bom lines.description lines.quantity')
    .populate('customer', 'name code').lean();
  if (!so || so.deletedAt) throw notFound('Sales order not found');
  const lineNo = new Map((so.lines || []).map((l, i) => [S(l._id), i + 1]));
  const wos = await M('WorkOrder').find({ salesOrder: so._id })
    .select('number status salesOrderLine quantity producedQty releasedToFgQty dispatchedQty components.issuedQty components.returnedQty bom').sort({ createdAt: 1 }).lean();
  const woIds = wos.map((w) => w._id);
  const [prs, smrs, challans, shipments, invoices] = await Promise.all([
    M('MaterialRequest').find({ $or: [{ salesOrder: so._id }, ...(woIds.length ? [{ workOrder: { $in: woIds } }] : [])] })
      .select('number status workOrder workOrderNumber lines.orderedQty lines.status').lean(),
    has('StoreRequisition') && woIds.length ? M('StoreRequisition').find({ workOrder: { $in: woIds }, status: { $nin: ['CANCELLED', 'COMPLETED'] } }).select('number status workOrder').lean() : [],
    has('DeliveryChallan') ? M('DeliveryChallan').find({ salesOrder: so._id, status: { $nin: ['CANCELLED'] } }).select('number status').lean() : [],
    has('Shipment') ? M('Shipment').find({ salesOrder: so._id, status: { $nin: ['CANCELLED'] } }).select('number status').lean() : [],
    has('SalesInvoice') ? M('SalesInvoice').find({ salesOrder: so._id, status: { $nin: ['CANCELLED', 'VOID'] } }).select('number status').lean() : [],
  ]);

  const blockers = [];
  if (so.invoiceStatus && so.invoiceStatus !== 'NOT_INVOICED') blockers.push(`${so.number} has been invoiced — an invoiced order is not deleted; raise a credit note or a sales return.`);
  for (const i of invoices) blockers.push(`Invoice ${i.number} is on the order — cancel it first.`);
  for (const c of challans) blockers.push(`Delivery challan ${c.number} is on the order — cancel it first.`);
  for (const s of shipments) blockers.push(`Shipment ${s.number || ''} is on the order — cancel it first.`.replace('  ', ' '));
  const workOrders = wos.map((w) => {
    const why = w.status === 'CANCELLED' ? [] : workOrderBlockers(w);
    for (const b of why) blockers.push(`${w.number}: ${b}.`);
    return { _id: w._id, number: w.number, status: w.status, lineNo: lineNo.get(S(w.salesOrderLine)) || null, quantity: num(w.quantity), blockers: why, cancelled: w.status === 'CANCELLED' };
  });
  const woNumber = new Map(wos.map((w) => [S(w._id), w.number]));
  const requisitions = prs.map((pr) => {
    const ordered = pr.status === 'CANCELLED' ? 0 : orderedOn(pr);
    if (ordered > 0) blockers.push(`${pr.number}: ${ordered} unit(s) already on purchase orders — cancel those purchase orders first.`);
    return { _id: pr._id, number: pr.number, status: pr.status, workOrder: pr.workOrderNumber || woNumber.get(S(pr.workOrder)) || null, ordered, cancelled: pr.status === 'CANCELLED' };
  });

  /* The BOMs stay; say which other orders are built to them. */
  const bomIds = [...new Set([...(so.lines || []).map((l) => l.bom), ...wos.map((w) => w.bom)].filter(Boolean).map(S))];
  const [boms, others] = bomIds.length ? await Promise.all([
    M('Bom').find({ _id: { $in: bomIds } }).select('number code version status').lean(),
    M('SalesOrder').find({ _id: { $ne: so._id }, deletedAt: null, status: { $ne: 'CANCELLED' }, 'lines.bom': { $in: bomIds } }).select('number lines.bom').lean(),
  ]) : [[], []];
  const usedBy = new Map();
  for (const o of others) for (const l of o.lines || []) if (l.bom && bomIds.includes(S(l.bom))) usedBy.set(S(l.bom), [...new Set([...(usedBy.get(S(l.bom)) || []), o.number])]);

  const live = workOrders.filter((w) => !w.cancelled);
  return {
    order: { _id: so._id, number: so.number, status: so.status, customer: so.customer?.name || null, confirmed: Boolean(so.confirmedAt), invoiceStatus: so.invoiceStatus || 'NOT_INVOICED', lines: (so.lines || []).length },
    workOrders, requisitions,
    storeRequisitions: smrs.map((r) => ({ _id: r._id, number: r.number, status: r.status, workOrder: woNumber.get(S(r.workOrder)) || null })),
    boms: boms.map((b) => ({ _id: b._id, label: `${b.number || b.code} v${b.version}`, status: b.status, usedBy: usedBy.get(S(b._id)) || [] })),
    blockers,
    summary: {
      workOrders: live.length, workOrdersAlreadyCancelled: workOrders.length - live.length,
      requisitions: requisitions.filter((r) => !r.cancelled).length, storeRequisitions: smrs.length, boms: boms.length,
      bomsUsedElsewhere: boms.filter((b) => usedBy.has(S(b._id))).length,
    },
    canDelete: blockers.length === 0,
  };
}

/**
 * The other services the deletion hands over to, looked up when used; tests put stand-ins here.
 */
export const seams = {
  cancelPr: async (args) => (await import('./procurementWorkflow.js')).cancelRequisition(args),
  cancelSmr: async (args) => (await import('./storeRequisition.js')).cancelRequisition(args),
  releaseReservation: async (type, id) => (await import('./stockService.js')).releaseReservation(type, id),
  cancelOrder: async (args) => (await import('./orderService.js')).cancelOrder(args),
  audit: (payload) => recordAudit(payload),
};

/**
 * Deletes the order as removalPlan describes — only when nothing stops it and `confirm` is the order
 * number. Step by step, each safe to repeat: run again after a failure, it carries on where it
 * stopped (what is already cancelled is passed over).
 */
export async function removeOrder({ soId, confirm, reason, actor }) {
  const why = String(reason || '').trim();
  if (why.length < 10) throw badRequest('Say why the order is deleted (at least 10 characters) — it stays in the audit trail.');
  const plan = await removalPlan(soId);
  if (String(confirm || '').trim().toUpperCase() !== plan.order.number.toUpperCase()) throw badRequest(`Type the order number, ${plan.order.number}, to confirm.`);
  if (!plan.canDelete) throw conflict(`${plan.order.number} cannot be deleted yet:\n  · ${plan.blockers.join('\n  · ')}`, { blockers: plan.blockers });
  const note = `${plan.order.number} deleted: ${why}`;
  const done = { requisitions: [], storeRequisitions: [], workOrders: [], reservationsReleased: 0 };

  for (const pr of plan.requisitions.filter((r) => !r.cancelled)) {
    try { await seams.cancelPr({ id: pr._id, reason: note, actor }); done.requisitions.push(pr.number); }
    catch (e) { throw conflict(`Stopped at ${pr.number}: ${e.message} Nothing after it was changed; ${done.requisitions.length} requisition(s) were cancelled — run the deletion again once it is settled.`); }
  }
  for (const r of plan.storeRequisitions) {
    try { await seams.cancelSmr({ id: r._id, reason: note, actor }); done.storeRequisitions.push(r.number); }
    catch (e) { if (!/already (cancelled|completed)/i.test(e.message)) throw conflict(`Stopped at store requisition ${r.number}: ${e.message}`); }
  }
  for (const w of plan.workOrders.filter((x) => !x.cancelled)) {
    /* Only a work order still with no work on it: the plan's check, made again by the write itself. */
    const res = await M('WorkOrder').updateOne(
      { _id: w._id, status: { $nin: ['CANCELLED', 'COMPLETED', 'CLOSED'] }, producedQty: { $in: [0, null] }, dispatchedQty: { $in: [0, null] } },
      { $set: { status: 'CANCELLED' } },
    );
    if (!res.modifiedCount) throw conflict(`${w.number} changed while the order was being deleted — read the preview again.`);
    done.reservationsReleased += await seams.releaseReservation('WorkOrder', w._id).catch(() => 0) || 0;
    done.workOrders.push(w.number);
    await seams.audit({ action: 'CANCEL', module: 'production', entityType: 'WorkOrder', entityId: w._id, entityNumber: w.number, actor, message: note }).catch(() => {});
  }

  const so = await M('SalesOrder').findById(plan.order._id);
  if (so.status !== 'CANCELLED') await seams.cancelOrder({ order: so, reason: note, actor });
  await M('SalesOrder').updateOne({ _id: so._id }, { $set: { deletedAt: new Date(), deletedBy: actor?._id } });
  await seams.audit({ action: 'DELETE', module: 'sales', entityType: 'SalesOrder', entityId: so._id, entityNumber: so.number, actor,
    message: `${note} — ${done.workOrders.length} work order(s) cancelled, ${done.requisitions.length} purchase requisition(s) and ${done.storeRequisitions.length} store requisition(s) cancelled; ${plan.boms.length} BOM(s) kept` }).catch(() => {});
  return { order: plan.order.number, done, kept: { boms: plan.boms } };
}

export default { removalPlan, removeOrder, workOrderBlockers, orderedOn };
