import mongoose from 'mongoose';
import { withTransaction } from '../../config/db.js';
import { nextNumber } from '../numberSeries.js';
import { recordAudit } from '../audit.js';
import { withLock } from '../locks.js';
import { positionOf, reconcilePurchaseOrder, lineRate } from './poPosition.js';
import { badRequest, conflict, notFound } from '../../utils/errors.js';

/**
 * Service completion — the "receipt" of a service PO.
 *
 * Services (job work, installation, testing, transport …) are not received at the gate and never
 * go into stock. When the supplier has done the work, Purchase records how much of each service
 * line was completed, with the supplier's reference (job sheet / completion certificate). It is
 * kept as a posted receipt of kind SERVICE against the PO, so everything downstream works as for
 * goods: the PO's position (completed / pending), vendor bills built from receipts at the PO rate,
 * the PO–receipt–invoice match, payments and GR/IR — with no stock movement at all.
 *
 * Quantity is never more than what is still pending on the line; one completion at a time per PO
 * (a lock), and a request key makes a retried submit return the same completion.
 */
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const txt = (v, n = 300) => String(v ?? '').trim().slice(0, n);

async function warehouseFor(po) {
  if (po.warehouse) return po.warehouse?._id || po.warehouse;
  const onLine = (po.lines || []).find((l) => l.warehouse)?.warehouse;
  if (onLine) return onLine?._id || onLine;
  const Wh = M('Warehouse');
  const wh = (po.plant && await Wh.findOne({ plant: po.plant, isActive: { $ne: false } }).select('_id').lean()) || await Wh.findOne({ isActive: { $ne: false } }).select('_id').lean();
  if (!wh) throw conflict('No store is set up to file the completion under — add a warehouse in Plant setup.');
  return wh._id;
}

export async function recordServiceCompletion({ poId, lines, completedOn, reference, remarks, requestKey, actor }) {
  if (!mongoose.isValidObjectId(S(poId))) throw notFound('Purchase order not found.');
  const key = requestKey ? txt(requestKey, 80) : null;
  if (key) {
    const again = await M('Grn').findOne({ purchaseOrder: poId, requestKey: key }).lean();
    if (again) return { completion: again, duplicate: true };
  }
  return withLock(`service-completion:${S(poId)}`, async () => {
    const { po, position } = await positionOf(poId);
    if (po.poType !== 'SERVICE') throw conflict(`${po.number} is a material PO — goods are received at the gate, not completed here.`);
    if (!['APPROVED', 'PARTIAL'].includes(po.status)) throw conflict(`${po.number} is ${String(po.status).toLowerCase().replace(/_/g, ' ')} — only an approved service PO with work pending can be completed.`);
    const ref = txt(reference, 80);
    if (ref.length < 2) throw badRequest("Give the supplier's reference for the work (job sheet / completion certificate number).");
    const when = completedOn ? new Date(completedOn) : new Date();
    if (Number.isNaN(when.getTime())) throw badRequest('The completion date is not a date.');
    if (when.getTime() > Date.now() + 86400000) throw badRequest('The completion date is in the future.');
    if (!Array.isArray(lines) || !lines.length) throw badRequest('Enter the completed quantity on at least one line.');
    const posOf = new Map(position.lines.map((l) => [S(l._id), l]));
    const seen = new Set();
    const grnLines = [];
    for (const req of lines) {
      const id = S(req.line);
      const pl = (po.lines || []).find((l) => S(l._id) === id);
      if (!pl) throw badRequest('A completed line is not on this service PO — reload it.');
      if (seen.has(id)) throw badRequest('A line appears twice.');
      seen.add(id);
      const qty = r3(req.quantity);
      if (!(qty > 0)) continue;
      const pending = r3(posOf.get(id)?.pending ?? Math.max(0, Number(pl.quantity || 0) - Number(pl.receivedQty || 0) - Number(pl.cancelledQty || 0)));
      if (qty > pending + 1e-6) throw badRequest(`${pl.item?.sku || 'A line'}: ${qty} completed is more than the ${pending} still pending.`, { code: 'OVER_COMPLETE' });
      grnLines.push({ item: pl.item?._id || pl.item, purchaseOrderLine: pl._id, orderedQty: Number(pl.quantity || 0), receivedQty: qty, acceptedQty: qty, rejectedQty: 0, rate: lineRate(pl), inspectionRequired: false, remarks: txt(req.remarks, 200) || undefined });
    }
    if (!grnLines.length) throw badRequest('Enter the completed quantity on at least one line.');
    const warehouse = await warehouseFor(po);

    const completion = await withTransaction(async (session) => {
      const [grn] = await M('Grn').create([{
        number: await nextNumber('Grn'), kind: 'SERVICE', purchaseOrder: po._id, supplier: po.supplier?._id || po.supplier,
        salesOrder: po.salesOrder || undefined, workOrder: po.workOrder || undefined, job: po.job || undefined,
        date: when, completedOn: when, warehouse, serviceReference: ref, supplierDcNumber: ref,
        lines: grnLines, status: 'POSTED', qcStatus: 'NOT_REQUIRED', postedAt: new Date(), postedBy: actor?._id,
        remarks: txt(remarks, 500) || `Service completion against ${po.number}`, requestKey: key || undefined, createdBy: actor?._id,
      }], { session });
      await recordAudit({
        action: 'POST', module: 'purchase', entityType: 'Grn', entityId: grn._id, entityNumber: grn.number, actor,
        message: `Service completion on ${po.number} (ref ${ref}): ${grnLines.map((l) => `${l.receivedQty} × ${(po.lines.find((x) => S(x._id) === S(l.purchaseOrderLine))?.item?.sku) || 'service'}`).join(', ')} — no stock movement`,
      }, session);
      return grn.toObject();
    });
    await reconcilePurchaseOrder(po._id).catch((err) => console.error(`[service-completion] reconcile ${po.number}: ${err.message}`));
    const { announceAsync } = await import('../notificationCentre.js');
    announceAsync('Grn.serviceCompleted', { ...completion, poNumber: po.number }, { actor });
    return { completion, duplicate: false };
  }, { busyMessage: 'A completion for this service PO is being saved — wait a moment and reload.' });
}

/**
 * Reverse a completion recorded by mistake. Nothing moved in stock, so it is only allowed while no
 * vendor bill or invoice match uses it; after that the correction is a debit note on the bill.
 */
export async function reverseServiceCompletion({ grnId, reason, actor }) {
  const why = txt(reason, 500);
  if (why.length < 5) throw badRequest('Say why this completion is reversed (at least 5 characters).');
  if (!mongoose.isValidObjectId(S(grnId))) throw notFound('Service completion not found.');
  const found = await M('Grn').findById(grnId).select('number kind status purchaseOrder').lean();
  if (!found || found.kind !== 'SERVICE') throw notFound('Service completion not found.');
  return withLock(`service-completion:${S(found.purchaseOrder)}`, async () => {
    const grn = await M('Grn').findById(grnId).select('number kind status purchaseOrder').lean();
    if (grn.status === 'CANCELLED') throw conflict(`${grn.number} is already reversed.`);
    const id = grn._id;
    const bill = await M('VendorBill').collection.findOne({ status: { $ne: 'CANCELLED' }, $or: [{ grn: id }, { grns: id }, { 'grnLinks.grn': id }] }, { projection: { number: 1 } });
    if (bill) throw conflict(`${grn.number} is billed on ${bill.number}. Cancel that bill first, or raise a debit note against it.`);
    const match = M('SupplierInvoiceMatch') && await M('SupplierInvoiceMatch').collection.findOne({ status: { $ne: 'CANCELLED' }, 'lines.allocations.grn': id }, { projection: { number: 1 } });
    if (match) throw conflict(`${grn.number} is matched on supplier invoice ${match.number}. Cancel that match first.`);
    const res = await M('Grn').collection.updateOne({ _id: id, status: 'POSTED', kind: 'SERVICE' }, { $set: { status: 'CANCELLED', cancelReason: why, cancelledAt: new Date(), cancelledBy: actor?._id || null } });
    if (!res.modifiedCount) throw conflict(`${grn.number} changed meanwhile — reload it.`);
    await recordAudit({ action: 'REVERSE', module: 'purchase', entityType: 'Grn', entityId: id, entityNumber: grn.number, actor, message: `Service completion reversed (unbilled, no stock movement) — ${why}` });
    if (grn.purchaseOrder) await reconcilePurchaseOrder(grn.purchaseOrder).catch((err) => console.error(`[service-completion] reconcile after reversal: ${err.message}`));
    return { ok: true, number: grn.number };
  }, { busyMessage: 'A completion for this service PO is being saved — wait a moment and reload.' });
}

export async function serviceCompletions(poId) {
  if (!mongoose.isValidObjectId(S(poId))) throw notFound('Purchase order not found.');
  return M('Grn').find({ purchaseOrder: poId, kind: 'SERVICE' }).select('number date completedOn serviceReference status lines remarks postedAt createdBy cancelReason cancelledAt')
    .populate('lines.item', 'sku name').populate('createdBy', 'name').sort({ date: 1 }).lean();
}

export default { recordServiceCompletion, reverseServiceCompletion, serviceCompletions };
