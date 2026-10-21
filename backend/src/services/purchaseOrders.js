import mongoose from 'mongoose';
import { withTransaction } from '../config/db.js';
import { recordAudit } from './audit.js';
import { nextNumber } from './numberSeries.js';
import { resolvePurchaseTax } from './purchaseTax.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';
import { assertMapped } from './supplierItems.js';
import { withLock } from './locks.js';

/**
 * Purchase orders — consolidated, traceable, taxed from the Item Master.
 *
 * One PO can buy for several accepted purchase requisitions. Each PO line is
 * one item; its `allocations` say how much of the line is for which
 * requisition line ("MR/0008 line 2 × 6, MR/0011 line 1 × 4"), so the same item
 * on three PRs becomes one line of 10 without losing where it came from.
 * A buyer may take part of a requisition line (partial allocation); the rest
 * stays open on the PR.
 *
 * A manual PO (no requisition) needs a reason and is marked manual.
 *
 * Integrity, all in one transaction:
 *   - every requisition is accepted (APPROVED) and the allocated quantity is
 *     still open on its line — claimed with a conditional update, so two buyers
 *     ordering the same line cannot both succeed;
 *   - tax comes from the Item Master (services/purchaseTax.js), GST split by
 *     supplier vs delivery state; overrides need purchase.approve and a reason;
 *   - a `requestKey` makes a double click return the same PO.
 */
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const oid = (v) => new mongoose.Types.ObjectId(S(v));

/** Accepted requisitions' open lines, for the "build a PO" screen. Grouped by item. */
export async function openRequisitionLines({ item, q } = {}) {
  const filter = { status: 'APPROVED', procurementStatus: { $ne: 'CLOSED' } };
  if (q) filter.number = { $regex: String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  const mrs = await M('MaterialRequest').find(filter).select('number date requiredBy workOrderNumber priority lines warehouse').sort({ date: 1 }).limit(300).lean();
  const rows = [];
  for (const mr of mrs) {
    for (const l of mr.lines || []) {
      if (l.status === 'CANCELLED') continue;
      if (item && S(l.item) !== S(item)) continue;
      const open = r3(Number(l.quantity || 0) - Number(l.orderedQty || 0));
      if (!(open > 0)) continue;
      rows.push({
        materialRequest: mr._id, materialRequestNumber: mr.number, materialRequestLine: l._id,
        item: l.item, description: l.description, quantity: l.quantity, orderedQty: l.orderedQty || 0, open,
        estimatedRate: l.estimatedRate || 0, requiredBy: l.requiredBy || mr.requiredBy, workOrderNumber: mr.workOrderNumber || null,
        priority: mr.priority, warehouse: mr.warehouse,
      });
    }
  }
  const items = await M('Item').find({ _id: { $in: [...new Set(rows.map((r) => S(r.item)))] } })
    .select('sku name uom hsnSac tax lastPurchaseRate movingAverageCost approvedSuppliers preferredSupplier')
    .populate('uom', 'code').populate('tax', 'code rate type').lean();
  const itemOf = new Map(items.map((i) => [S(i._id), i]));
  const groups = new Map();
  for (const r of rows) {
    const i = itemOf.get(S(r.item));
    const g = groups.get(S(r.item)) || {
      item: { _id: r.item, sku: i?.sku, name: i?.name, uom: i?.uom?.code, hsnSac: i?.hsnSac || null },
      taxRate: i?.tax ? (i.tax.type === 'NONE' ? 0 : i.tax.rate) : null,
      lastPurchaseRate: i?.lastPurchaseRate || 0,
      approvedSuppliers: (i?.approvedSuppliers || []).map((a) => S(a.supplier)),
      open: 0, lines: [],
    };
    g.open = r3(g.open + r.open);
    g.lines.push(r);
    groups.set(S(r.item), g);
  }
  return [...groups.values()].sort((a, b) => String(a.item.sku).localeCompare(String(b.item.sku)));
}

/**
 * Creates a PO. lines: [{
 *   item, rate, discountPct?, description?, taxOverride?: { rate, reason },
 *   allocations?: [{ materialRequest, materialRequestLine, quantity }],   // from PRs
 *   quantity?                                                            // manual line
 * }]
 */
export async function createPurchaseOrder(args = {}) {
  /* The same request (requestKey) saved twice at once — a double click, a retry — makes one PO:
     the second waits, then finds the first. The key check alone ran outside any lock. */
  if (!args.requestKey) return createPurchaseOrderUnlocked(args);
  return withLock(`po:create:${String(args.requestKey).slice(0, 80)}`, () => createPurchaseOrderUnlocked(args), {
    busyMessage: 'This purchase order is already being saved — wait a moment and reload.',
  });
}

async function createPurchaseOrderUnlocked({ supplier, lines = [], manualReason, expectedDate, warehouse, plant, remarks, paymentTermDays, freight = 0,
  supplierQuotation, rfq, requestKey, actor, session: outer }) {
  if (requestKey) {
    const again = await M('PurchaseOrder').findOne({ requestKey: String(requestKey) }).lean();
    if (again) return again;
  }
  if (!mongoose.isValidObjectId(S(supplier))) throw badRequest('Choose the supplier.');
  const sup = await M('Supplier').findById(supplier).select('code name gstin stateCode paymentTermDays isActive').lean();
  if (!sup) throw notFound('Supplier not found.');
  if (sup.isActive === false) throw conflict(`${sup.name} is inactive.`);
  if (!Array.isArray(lines) || !lines.length) throw badRequest('Add at least one line.');

  /* One line per item: duplicate items are consolidated into one line, its allocations kept. */
  const seen = new Set();
  for (const l of lines) {
    if (!mongoose.isValidObjectId(S(l.item))) throw badRequest('Every line needs an item from the Item Master.');
    if (seen.has(S(l.item))) throw badRequest('An item appears on two lines — put it on one line; its requisitions stay listed as allocations.');
    seen.add(S(l.item));
  }
  /* Every line, requisition or manual: only items approved for (mapped to) this supplier. */
  await assertMapped(lines.map((l) => ({ item: l.item, supplier: sup._id })));
  const anyManual = lines.some((l) => !(l.allocations || []).length);
  if (anyManual && String(manualReason || '').trim().length < 5) {
    throw badRequest('A line without a purchase requisition makes this a manual PO — give the reason (at least 5 characters).');
  }

  const run = async (session) => {
    const mrIds = [...new Set(lines.flatMap((l) => (l.allocations || []).map((a) => S(a.materialRequest))))];
    const mrs = mrIds.length ? await M('MaterialRequest').find({ _id: { $in: mrIds.map(oid) } }).session(session).lean() : [];
    const mrOf = new Map(mrs.map((m) => [S(m._id), m]));

    const built = lines.map((l) => {
      const allocations = (l.allocations || []).filter((a) => Number(a.quantity) > 0).map((a) => {
        const mr = mrOf.get(S(a.materialRequest));
        if (!mr) throw notFound('A requisition on this PO no longer exists.');
        if (mr.status !== 'APPROVED') throw conflict(`${mr.number} is ${String(mr.status).toLowerCase().replace(/_/g, ' ')} — only an accepted requisition can be ordered.`);
        const ml = (mr.lines || []).find((x) => S(x._id) === S(a.materialRequestLine));
        if (!ml || ml.status === 'CANCELLED') throw badRequest(`A line of ${mr.number} is not open.`);
        if (S(ml.item) !== S(l.item)) throw badRequest(`${mr.number}: that requisition line is for a different item.`);
        const open = r3(Number(ml.quantity || 0) - Number(ml.orderedQty || 0));
        const qty = r3(a.quantity);
        if (qty > open) throw conflict(`${mr.number}: ${qty} asked, ${open} still open on that line.`, { code: 'OVER_ORDER' });
        return { materialRequest: mr._id, materialRequestNumber: mr.number, materialRequestLine: ml._id, quantity: qty, releasedQty: 0, _ml: ml, _mr: mr };
      });
      const quantity = allocations.length ? r3(allocations.reduce((t, a) => t + a.quantity, 0)) : r3(l.quantity);
      if (!(quantity > 0)) throw badRequest('Every line needs a quantity above zero.');
      const rate = Number(l.rate);
      if (!(rate > 0)) throw badRequest('Every line needs a rate above zero.');
      return {
        item: l.item, description: l.description || allocations[0]?._ml?.description, quantity, rate,
        discountPct: Math.min(100, Math.max(0, Number(l.discountPct || 0))), taxOverride: l.taxOverride,
        uom: allocations[0]?._ml?.uom, requiredBy: allocations[0]?._ml?.requiredBy || allocations[0]?._mr?.requiredBy,
        warehouse: warehouse || allocations[0]?._mr?.warehouse,
        materialRequestLine: allocations.length === 1 ? allocations[0].materialRequestLine : undefined,
        allocations,
      };
    });

    const whId = warehouse || built.find((b) => b.warehouse)?.warehouse;
    const tax = await resolvePurchaseTax({ lines: built, supplier: sup, plant, warehouse: whId, actor, freight });
    const firstMr = mrs[0];
    const doc = {
      number: await nextNumber('PurchaseOrder'),
      supplier: sup._id, supplierQuotation, rfq,
      materialRequest: firstMr?._id, materialRequests: mrs.map((m) => m._id),
      manual: !mrs.length, manualReason: anyManual ? String(manualReason).trim().slice(0, 300) : undefined,
      workOrder: mrs.length === 1 ? firstMr.workOrder : undefined, salesOrder: mrs.length === 1 ? firstMr.salesOrder : undefined,
      date: new Date(), expectedDate: expectedDate ? new Date(expectedDate) : firstMr?.requiredBy, warehouse: whId,
      paymentTermDays: Number(paymentTermDays || sup.paymentTermDays || 30),
      lines: tax.lines.map(({ taxOverride, ...l }) => ({ ...l, allocations: (l.allocations || []).map(({ _ml, _mr, ...a }) => a) })), // eslint-disable-line no-unused-vars
      subTotal: tax.subTotal, discountTotal: tax.discountTotal, taxTotal: tax.taxTotal, roundOff: tax.roundOff, grandTotal: tax.grandTotal, freight,
      supplyType: tax.supplyType, supplierStateCode: tax.supplierStateCode, deliveryStateCode: tax.deliveryStateCode,
      cgstTotal: tax.cgstTotal, sgstTotal: tax.sgstTotal, igstTotal: tax.igstTotal,
      status: 'DRAFT', requestKey: requestKey ? String(requestKey).slice(0, 80) : undefined,
      remarks: remarks || (mrs.length ? `Against ${mrs.map((m) => m.number).join(', ')}` : `Manual PO — ${String(manualReason).trim()}`),
      createdBy: actor?._id,
    };
    const [po] = await M('PurchaseOrder').create([doc], { session });

    /* Claim each allocation on its requisition line: only if it is still open. */
    for (const b of built) {
      for (const a of b.allocations) {
        const maxBefore = r3(Number(a._ml.quantity || 0) - a.quantity);
        const res = await M('MaterialRequest').updateOne(
          { _id: a.materialRequest, status: 'APPROVED' },
          { $inc: { 'lines.$[l].orderedQty': a.quantity } },
          { session, arrayFilters: [{ 'l._id': a.materialRequestLine, 'l.orderedQty': { $lte: maxBefore + 1e-9 } }] },
        );
        if (res.modifiedCount !== 1) throw conflict(`${a.materialRequestNumber} was ordered by someone else a moment ago — reload.`, { code: 'OVER_ORDER' });
      }
    }
    for (const mrId of mrIds) await refreshRequisition(mrId, { addPo: po._id, session });
    for (const m of mrs) if (m.workOrder) await M('WorkOrder').updateOne({ _id: m.workOrder }, { $addToSet: { materialRequests: m._id } }, { session });

    const overrides = tax.lines.filter((l) => l.taxSource === 'OVERRIDE');
    await recordAudit({
      action: 'CREATE', module: 'purchase', entityType: 'PurchaseOrder', entityId: po._id, entityNumber: po.number, actor,
      message: `${po.manual ? `Manual PO (${doc.manualReason})` : `Against ${mrs.map((m) => m.number).join(', ')}`} — ${po.lines.length} line(s), ${tax.supplyType === 'INTRA' ? 'CGST+SGST' : tax.supplyType === 'INTER' ? 'IGST' : 'GST'} ${tax.taxTotal}, total ${tax.grandTotal}`
        + (overrides.length ? `. Tax overridden: ${overrides.map((o) => `${o.hsnSac || ''} ${o.itemTaxRate ?? '—'}% → ${o.taxRate}% (${o.taxOverrideReason})`).join('; ')}` : ''),
    }, session);
    return po.toObject();
  };
  return outer ? run(outer) : withTransaction(run);
}

/** Re-derives a requisition's line statuses and procurement status from its quantities. */
export async function refreshRequisition(mrId, { addPo, removePo, session } = {}) {
  const read = M('MaterialRequest').findById(mrId);
  const mr = await (session ? read.session(session) : read);
  if (!mr) return null;
  for (const l of mr.lines) {
    if (l.status === 'CANCELLED') continue;
    const o = Number(l.orderedQty || 0);
    l.status = o <= 0 ? 'OPEN' : o >= Number(l.quantity || 0) ? 'ORDERED' : 'PARTIAL';
  }
  if (addPo) mr.purchaseOrders = [...new Set([...(mr.purchaseOrders || []).map(String), S(addPo)])];
  if (removePo) mr.purchaseOrders = (mr.purchaseOrders || []).filter((x) => S(x) !== S(removePo));
  const active = mr.lines.filter((l) => l.status !== 'CANCELLED');
  mr.procurementStatus = active.length && active.every((l) => l.status === 'ORDERED') ? 'ORDERED'
    : active.some((l) => Number(l.orderedQty || 0) > 0) ? 'PARTIALLY_ORDERED' : (mr.rfqs?.length ? 'RFQ_SENT' : 'NOT_STARTED');
  await mr.save({ session });
  return mr;
}

/**
 * Gives open (unreceived, uncancelled) quantity of a PO line back to the
 * requisitions it was allocated from — latest allocation first — so the store's
 * need is open again and can be ordered from another supplier.
 * Returns what was released per requisition.
 */
export async function releaseLineToRequisitions(po, line, qty, session) {
  let left = r3(qty);
  const released = [];
  const allocs = (line.allocations || []).length
    ? line.allocations
    : (line.materialRequestLine && po.materialRequest ? [{ materialRequest: po.materialRequest, materialRequestLine: line.materialRequestLine, quantity: line.quantity, releasedQty: 0 }] : []);
  for (let i = allocs.length - 1; i >= 0 && left > 0; i -= 1) {
    const a = allocs[i];
    const room = r3(Number(a.quantity || 0) - Number(a.releasedQty || 0));
    const take = r3(Math.min(room, left));
    if (!(take > 0)) continue;
    await M('MaterialRequest').updateOne({ _id: a.materialRequest }, { $inc: { 'lines.$[l].orderedQty': -take } }, { session, arrayFilters: [{ 'l._id': a.materialRequestLine }] });
    a.releasedQty = r3(Number(a.releasedQty || 0) + take);
    left = r3(left - take);
    released.push({ materialRequest: a.materialRequest, materialRequestNumber: a.materialRequestNumber, quantity: take });
  }
  for (const id of new Set(released.map((r) => S(r.materialRequest)))) await refreshRequisition(id, { session });
  return released;
}

/**
 * The reverse of releaseLineToRequisitions, for a re-opened cancellation:
 * takes the quantity back onto the requisitions it was released from — only
 * where the requisition line still has it open (it may have been ordered from
 * another supplier meanwhile, which is refused rather than double-ordered).
 */
export async function reclaimLineFromRequisitions(po, line, qty, session) {
  let left = r3(qty);
  const allocs = line.allocations || [];
  for (const a of allocs) {
    if (!(left > 0)) break;
    const take = r3(Math.min(Number(a.releasedQty || 0), left));
    if (!(take > 0)) continue;
    const mr = await M('MaterialRequest').findById(a.materialRequest).select('number lines').session(session || null).lean();
    const ml = (mr?.lines || []).find((x) => S(x._id) === S(a.materialRequestLine));
    const maxBefore = r3(Number(ml?.quantity || 0) - take);
    const res = await M('MaterialRequest').updateOne({ _id: a.materialRequest }, { $inc: { 'lines.$[l].orderedQty': take } },
      { session, arrayFilters: [{ 'l._id': a.materialRequestLine, 'l.orderedQty': { $lte: maxBefore + 1e-9 } }] });
    if (res.modifiedCount !== 1) throw conflict(`${mr?.number || 'The requisition'} has since been ordered elsewhere — the cancelled quantity cannot be re-opened on this PO.`);
    a.releasedQty = r3(Number(a.releasedQty) - take);
    left = r3(left - take);
    await refreshRequisition(a.materialRequest, { session });
  }
  return r3(qty - left);
}

export default { openRequisitionLines, createPurchaseOrder, refreshRequisition, releaseLineToRequisitions, reclaimLineFromRequisitions };
