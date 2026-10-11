import mongoose from 'mongoose';
import { recordAudit } from './audit.js';

/**
 * Dispatch — the step between "sales released it" and "closed".
 *
 * Until now the work order went from released straight to "Close": the goods
 * left the gate with no dispatch record — no vehicle, LR, e-way bill, packages
 * or checklist in the ERP, and nothing for the invoice's transport block.
 *
 * dispatchWorkOrder():
 *   1. the same four gates as before (quality + PDI, stock released to FG,
 *      invoice raised, sales released) — refused with the reasons otherwise;
 *   2. checks the transport details (vehicle, transporter or own vehicle /
 *      customer pickup, LR number and date together, 12-digit e-way bill above
 *      the threshold or a reason) and that every checklist item is ticked;
 *   3. records a Shipment linked to the work order, sales order and invoice;
 *   4. completes the invoice's transport details where they are still blank
 *      (dispatch is the owner of the LR);
 *   5. closes the work order.
 */
const M = (n) => mongoose.models[n];
const E = (status, message, code, details) => Object.assign(new Error(message), { status, statusCode: status, expose: true, code, details });
const clean = (v, max = 120) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const EWAY_THRESHOLD = () => Number(process.env.EWAY_BILL_THRESHOLD || 50000);

export const DEFAULT_CHECKLIST = [
  'Tax invoice copies with the goods',
  'PDI / routine test report attached',
  'Packing list and nameplate checked against the order',
  'Accessories and loose items packed',
  'Goods secured on the vehicle; vehicle inspected',
  'Gate pass / security check-out done',
];

/** Pure: the transport details a dispatch needs. Tested. */
export function validateDispatch(body = {}, { invoiceTotal = 0, checklist = DEFAULT_CHECKLIST } = {}) {
  const mode = ['TRANSPORTER', 'OWN_VEHICLE', 'CUSTOMER_PICKUP'].includes(body.mode) ? body.mode : 'TRANSPORTER';
  const vehicleNumber = clean(body.vehicleNumber, 20).toUpperCase().replace(/\s+/g, '');
  if (!vehicleNumber) throw E(400, 'Enter the vehicle number.', 'VEHICLE');
  const transporter = clean(body.transporter);
  if (mode === 'TRANSPORTER' && !transporter) throw E(400, 'Enter the transporter, or choose own vehicle / customer pickup.', 'TRANSPORTER');
  const lrNumber = clean(body.lrNumber, 40);
  const lrDate = body.lrDate ? new Date(body.lrDate) : null;
  if (lrDate && Number.isNaN(lrDate.getTime())) throw E(400, 'The LR date is not a date.', 'LR');
  if (Boolean(lrNumber) !== Boolean(lrDate)) throw E(400, 'Enter the LR number and LR date together, or neither.', 'LR');
  if (mode === 'TRANSPORTER' && !lrNumber) throw E(400, 'A transporter dispatch needs the LR number and date.', 'LR');
  const eway = String(body.ewayBillNumber || '').replace(/\s+/g, '');
  if (eway && !/^\d{12}$/.test(eway)) throw E(400, 'An e-way bill number has 12 digits.', 'EWAY');
  const ewayReason = clean(body.ewayExemptReason, 200);
  if (!eway && invoiceTotal > EWAY_THRESHOLD() && ewayReason.length < 5) {
    throw E(400, `The invoice is above ₹${EWAY_THRESHOLD().toLocaleString('en-IN')} — enter the e-way bill number, or the reason none is needed.`, 'EWAY');
  }
  const ticked = new Set((body.checklist || []).filter((c) => c && c.done).map((c) => c.label));
  const missing = checklist.filter((l) => !ticked.has(l));
  if (missing.length) throw E(400, `Tick every dispatch check first: ${missing.join('; ')}.`, 'CHECKLIST', { missing });
  const packages = (Array.isArray(body.packages) ? body.packages : []).filter((p) => clean(p.packageNo || p.contents)).slice(0, 50)
    .map((p, i) => ({ packageNo: clean(p.packageNo, 30) || String(i + 1), weightKg: Number(p.weightKg) || undefined, dimensions: clean(p.dimensions, 60), contents: clean(p.contents, 200) }));
  return {
    mode, vehicleNumber, transporter: mode === 'TRANSPORTER' ? transporter : (transporter || (mode === 'OWN_VEHICLE' ? 'Own vehicle' : 'Customer pickup')),
    driverName: clean(body.driverName, 80), driverPhone: clean(body.driverPhone, 20), lrNumber: lrNumber || null, lrDate,
    ewayBillNumber: eway || null, ewayExemptReason: eway ? null : ewayReason || null, freightCost: Math.max(0, Number(body.freightCost) || 0),
    packages, remarks: clean(body.remarks, 500), checklistLabels: checklist,
  };
}

export async function dispatchWorkOrder({ workOrderId, body, actor }) {
  const woh = await import('./workOrderHandoff.js');
  const readiness = await woh.dispatchReadiness(workOrderId);
  if (!readiness.canDispatch) throw E(409, `${readiness.workOrder.number} cannot be dispatched yet: ${readiness.blockers.join(' ')}`, 'NOT_READY', { blockers: readiness.blockers });
  const wo = await M('WorkOrder').findById(workOrderId).select('number item quantity salesOrder customer invoice invoiceNumber plant shipment productionStage').populate('item', 'sku name').lean();
  if (wo.shipment) throw E(409, `${wo.number} was already dispatched.`, 'ALREADY');
  const inv = wo.invoice ? await M('SalesInvoice').findById(wo.invoice).select('number grandTotal customer soBilling woBilling').lean()
    : await M('SalesInvoice').findOne({ number: wo.invoiceNumber }).select('number grandTotal customer soBilling woBilling').lean();
  const so = wo.salesOrder ? await M('SalesOrder').findById(wo.salesOrder).select('number customer').lean() : null;
  const v = validateDispatch(body, { invoiceTotal: Number(inv?.grandTotal || 0) });

  const { nextNumber } = await import('./numberSeries.js');
  const now = new Date();
  const shipment = await M('Shipment').create({
    number: await nextNumber('Shipment'), customer: inv?.customer || so?.customer || wo.customer, date: now,
    transporter: v.transporter, vehicleNumber: v.vehicleNumber, driverName: v.driverName, driverPhone: v.driverPhone,
    lrNumber: v.lrNumber, freightCost: v.freightCost, packages: v.packages,
    checklist: v.checklistLabels.map((label) => ({ label, done: true, by: actor?._id, at: now })),
    dispatchedAt: now, status: 'POSTED',
  });
  /* Links and fields the original schema does not carry. */
  await M('Shipment').collection.updateOne({ _id: shipment._id }, { $set: {
    workOrder: wo._id, workOrderNumber: wo.number, salesOrder: so?._id || null, salesOrderNumber: so?.number || null,
    salesInvoice: inv?._id || null, invoiceNumber: inv?.number || wo.invoiceNumber || null, plant: wo.plant || null,
    mode: v.mode, lrDate: v.lrDate, ewayBillNumber: v.ewayBillNumber, ewayExemptReason: v.ewayExemptReason, remarks: v.remarks,
    product: { sku: wo.item?.sku, name: wo.item?.name, quantity: wo.quantity }, dispatchedBy: actor?._id, dispatchedByName: actor?.name,
  } });

  if (inv) {
    const key = inv.soBilling ? 'soBilling' : inv.woBilling ? 'woBilling' : null;
    if (key) {
      const b = inv[key] || {};
      const $set = {};
      if (!b.lrNumber && v.lrNumber) { $set[`${key}.lrNumber`] = v.lrNumber; $set[`${key}.lrDate`] = v.lrDate; }
      if (!b.vehicleNumber) $set[`${key}.vehicleNumber`] = v.vehicleNumber;
      if (!b.transporter) $set[`${key}.transporter`] = v.transporter;
      if (!b.ewayBillNumber && v.ewayBillNumber) $set[`${key}.ewayBillNumber`] = v.ewayBillNumber;
      if (Object.keys($set).length) await M('SalesInvoice').collection.updateOne({ _id: inv._id }, { $set: { ...$set, [`${key}.transportUpdatedAt`]: now } });
    }
  }
  await M('WorkOrder').collection.updateOne({ _id: wo._id }, { $set: { shipment: shipment._id, shipmentNumber: shipment.number, dispatchedAt: now } });
  await woh.closeWorkOrder({ workOrder: wo._id, actor });
  await recordAudit({ action: 'POST', module: 'dispatch', entityType: 'Shipment', entityId: shipment._id, entityNumber: shipment.number, actor,
    message: `${wo.number} dispatched on ${v.vehicleNumber}${v.lrNumber ? `, LR ${v.lrNumber}` : ''}${v.ewayBillNumber ? `, e-way bill ${v.ewayBillNumber}` : ''} — invoice ${inv?.number || wo.invoiceNumber}` }).catch(() => {});
  return { shipment: { _id: shipment._id, number: shipment.number }, workOrder: wo.number, closed: true };
}

export async function shipmentFor(workOrderId) {
  const wo = await M('WorkOrder').findById(workOrderId).select('shipment').lean();
  if (!wo?.shipment) return null;
  return M('Shipment').findById(wo.shipment).lean();
}

export default { DEFAULT_CHECKLIST, validateDispatch, dispatchWorkOrder, shipmentFor };
