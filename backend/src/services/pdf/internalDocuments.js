import mongoose from 'mongoose';
import { createDocument, drawHeader, finalise, toBuffer, contentWidth, FONT, PALETTE, fmtDate, fmtQty, fmtMoney } from './letterhead.js';
import { kv, table, signatures, totals } from './blocks.js';
import { loadPlantLetterhead, pickPlant } from '../plantDocuments.js';

/**
 * Internal documents, printed in the quotation's design language.
 *
 *   Purchase requisition (PR) · Work order · Goods receipt note (GRN) ·
 *   Vendor bill · Store material requisition (SMR) · MRO issue slip (A5)
 *
 * Every one is described as data — facts, a table, totals, sign-offs — and
 * drawn by the same blocks as the gate pass and dispatch note: the plant's own
 * letterhead (logo, GSTIN, address), the navy/green/orange rule, navy table
 * band in Poppins, page "x / y" and the document number in the footer. Every
 * copy (printed, or attached to a mail sent from someone's Gmail) comes from
 * here, so they can never differ.
 */

const M = (n) => mongoose.models[n];
const nf = (v) => (v == null || v === '' ? '—' : fmtQty(v));
const notFound = (what) => Object.assign(new Error(`${what} not found.`), { status: 404, expose: true });
const fileName = (n) => `${String(n || 'document').replace(/[^A-Za-z0-9._-]/g, '-')}.pdf`;

/** Draws a spec. Exported for the notification attachment. */
export async function renderSpec(spec) {
  const lh = await loadPlantLetterhead({ plant: spec.plant, documentLabel: spec.number });
  const doc = await createDocument(lh, { title: `${spec.title} ${spec.number || ''}`.trim(), size: spec.size });
  const x = doc.page.margins.left;
  const w = contentWidth(doc);
  const top = () => drawHeader(doc, lh, { title: spec.title, subtitle: spec.number, copyLabel: spec.copyLabel });
  let y = top();
  if (spec.facts?.length) y = kv(doc, x, y, w, spec.facts);
  if (spec.intro) { doc.font(FONT.REG).fontSize(7.6).fillColor(PALETTE.text).text(spec.intro, x, y, { width: w }); y = doc.y + 10; }
  if (spec.columns && spec.rows) {
    const fixed = spec.columns.reduce((s, c) => s + (c.w || 0), 0);
    const flex = spec.columns.filter((c) => !c.w).length || 1;
    const cols = spec.columns.map((c) => ({ ...c, w: c.w || (w - fixed) / flex }));
    y = table(doc, x, y, w, cols, spec.rows, { onNewPage: top });
  }
  if (spec.totals?.length) y = totals(doc,x,y,w,spec.totals,{onNewPage:top});
  if (spec.note) {
    doc.font(FONT.REG).fontSize(7.2).fillColor(PALETTE.muted).text(spec.note, x, y + 4, { width: w });
    y = doc.y + 10;
  }
  if (spec.signatures?.length) signatures(doc,x,y+6,w,spec.signatures,{onNewPage:top});
  finalise(doc, lh, { documentNumber: spec.number });
  return { buffer: await toBuffer(doc), filename: fileName(spec.number) };
}

export const SPECS = {
  async MaterialRequest(id) {
    const d = await M('MaterialRequest').findById(id).populate('lines.item', 'sku name').populate('lines.uom', 'code')
      .populate('workOrder', 'number plant').populate('salesOrder', 'number').populate('warehouse', 'code name plant').populate('createdBy', 'name').lean();
    if (!d) throw notFound('Purchase requisition');
    return {
      title: 'Purchase Requisition', number: d.number, plant: pickPlant(d.plant, d.workOrder?.plant, d.warehouse?.plant),
      copyLabel: String(d.status || '').replace(/_/g, ' '),
      facts: [['Requisition', d.number], ['Raised', fmtDate(d.date)], ['Raised by', d.createdBy?.name], ['Work order', d.workOrder?.number || d.workOrderNumber], ['Sales order', d.salesOrder?.number], ['Needed by', fmtDate(d.requiredBy)], ['Priority', d.priority], ['Store', d.warehouse ? `${d.warehouse.code} — ${d.warehouse.name}` : ''], ['BOM', d.bomVersion ? `v${d.bomVersion}` : '']],
      columns: [{ key: 'n', label: '#', w: 24, align: 'center' }, { key: 'item', label: 'Item', bold: true }, { key: 'bom', label: 'BOM needs', w: 62, align: 'right' }, { key: 'free', label: 'Free stock', w: 62, align: 'right' }, { key: 'qty', label: 'Requested', w: 72, align: 'right' }, { key: 'ordered', label: 'Ordered', w: 56, align: 'right' }, { key: 'due', label: 'Needed by', w: 66, align: 'right' }],
      rows: (d.lines || []).map((l, i) => ({ n: i + 1, item: `${l.item?.sku || ''} — ${l.item?.name || l.description || ''}${l.remarks ? `\n${l.remarks}` : ''}`, bom: nf(l.bomQty), free: nf(l.availableQty), qty: `${fmtQty(l.quantity)} ${l.uom?.code || ''}`.trim(), ordered: nf(l.orderedQty || 0), due: fmtDate(l.requiredBy || d.requiredBy) || '—' })),
      /* A requisition is a request: no price on it (round 65) — the purchase team prices the order. */
      totals: [['Lines', String((d.lines || []).length), true]],
      note: d.remarks,
      signatures: ['Requested by', 'Checked by (stores)', 'Reviewed by (purchase)'],
    };
  },

  async WorkOrder(id) {
    const d = await M('WorkOrder').findById(id).populate('item', 'sku name').populate('components.item', 'sku name').populate('components.uom', 'code').populate('customer', 'name').lean();
    if (!d) throw notFound('Work order');
    return {
      title: 'Work Order', number: d.number, plant: pickPlant(d.plant), copyLabel: String(d.productionStage || d.status || '').replace(/_/g, ' '),
      facts: [['Work order', d.number], ['Product', `${d.item?.sku || ''} — ${d.item?.name || ''}`], ['Quantity', fmtQty(d.quantity)], ['Sales order', d.salesOrderNumber], ['Customer', d.customer?.name], ['Priority', d.priority], ['BOM', d.bomVersion ? `v${d.bomVersion}` : ''], ['Drawing', d.designRevisionNo], ['Needed by', fmtDate(d.requiredBy)]],
      columns: [{ key: 'n', label: '#', w: 24, align: 'center' }, { key: 'item', label: 'Component', bold: true }, { key: 'req', label: 'Required', w: 78, align: 'right' }, { key: 'iss', label: 'Issued', w: 64, align: 'right' }, { key: 'ret', label: 'Returned', w: 64, align: 'right' }, { key: 'bal', label: 'Balance', w: 64, align: 'right' }],
      rows: (d.components || []).map((c, i) => ({ n: i + 1, item: `${c.item?.sku || ''} — ${c.item?.name || ''}`, req: `${fmtQty(c.requiredQty)} ${c.uom?.code || ''}`.trim(), iss: fmtQty(c.issuedQty || 0), ret: fmtQty(c.returnedQty || 0), bal: fmtQty(Math.max(0, Number(c.requiredQty || 0) - Number(c.issuedQty || 0) + Number(c.returnedQty || 0))) })),
      note: 'Issued quantities are as recorded at the time of printing.',
      signatures: ['Planned by', 'Production in-charge', 'Store'],
    };
  },

  async Grn(id) {
    const d = await M('Grn').findById(id).populate('supplier', 'code name gstin').populate('warehouse', 'code name plant').populate('purchaseOrder', 'number').populate('lines.item', 'sku name').populate('postedBy', 'name').lean();
    if (!d) throw notFound('Goods receipt');
    const value = (d.lines || []).reduce((s, l) => s + Number(l.acceptedQty ?? l.receivedQty ?? 0) * Number(l.rate || 0), 0);
    return {
      title: 'Goods Receipt Note', number: d.number, plant: pickPlant(d.plant, d.warehouse?.plant), copyLabel: String(d.status || '').replace(/_/g, ' '),
      facts: [['GRN', d.number], ['Date', fmtDate(d.date)], ['Supplier', d.supplier ? `${d.supplier.name}${d.supplier.code ? ` (${d.supplier.code})` : ''}` : ''], ['Supplier GSTIN', d.supplier?.gstin], ['Purchase order', d.purchaseOrder?.number], ['Supplier DC / invoice', d.supplierDcNumber], ['Vehicle', d.vehicleNumber], ['Store', d.warehouse ? `${d.warehouse.code} — ${d.warehouse.name}` : ''], ['Incoming QC', String(d.qcStatus || '').replace(/_/g, ' ').toLowerCase()], ['Posted', d.postedAt ? `${fmtDate(d.postedAt)}${d.postedBy?.name ? ` by ${d.postedBy.name}` : ''}` : 'Not posted']],
      columns: [{ key: 'n', label: '#', w: 24, align: 'center' }, { key: 'item', label: 'Item', bold: true }, { key: 'ord', label: 'Ordered', w: 56, align: 'right' }, { key: 'rec', label: 'Received', w: 58, align: 'right' }, { key: 'acc', label: 'Accepted', w: 58, align: 'right' }, { key: 'rej', label: 'Rejected', w: 56, align: 'right' }, { key: 'rate', label: 'Rate', w: 62, align: 'right' }, { key: 'val', label: 'Value', w: 74, align: 'right' }],
      rows: (d.lines || []).map((l, i) => ({ n: i + 1, item: `${l.item?.sku || ''} — ${l.item?.name || ''}${l.batchNo ? `\nBatch ${l.batchNo}` : ''}${l.remarks ? `\n${l.remarks}` : ''}`, ord: nf(l.orderedQty), rec: fmtQty(l.receivedQty), acc: fmtQty(l.acceptedQty ?? l.receivedQty), rej: fmtQty(l.rejectedQty || 0), rate: fmtMoney(l.rate || 0), val: fmtMoney(Number(l.acceptedQty ?? l.receivedQty ?? 0) * Number(l.rate || 0)) })),
      totals: [['Accepted value (before tax)', fmtMoney(value), true]],
      note: d.remarks,
      signatures: ['Received by (stores)', 'Inspected by (QC)', 'Posted by'],
    };
  },

  async VendorBill(id) {
    const d = await M('VendorBill').findById(id).populate('supplier', 'code name gstin').populate('purchaseOrder', 'number').populate('grn', 'number').populate('lines.item', 'sku name').lean();
    if (!d) throw notFound('Vendor bill');
    return {
      title: 'Vendor Bill', number: d.number, plant: pickPlant(d.plant), copyLabel: String(d.status || '').replace(/_/g, ' '),
      facts: [['Bill', d.number], ['Booked', fmtDate(d.date)], ['Due', fmtDate(d.dueDate)], ['Supplier', d.supplier?.name], ['Supplier GSTIN', d.supplier?.gstin], ['Supplier invoice', `${d.supplierBillNo || '—'}${d.supplierBillDate ? ` dated ${fmtDate(d.supplierBillDate)}` : ''}`], ['Purchase order', d.purchaseOrder?.number], ['GRN', d.grn?.number], ['Status', String(d.status || '').toLowerCase()]],
      columns: [{ key: 'n', label: '#', w: 24, align: 'center' }, { key: 'item', label: 'Item', bold: true }, { key: 'qty', label: 'Qty', w: 54, align: 'right' }, { key: 'rate', label: 'Rate', w: 66, align: 'right' }, { key: 'tax', label: 'GST %', w: 44, align: 'right' }, { key: 'amt', label: 'Amount', w: 84, align: 'right' }],
      rows: (d.lines || []).map((l, i) => ({ n: i + 1, item: `${l.item?.sku || ''} — ${l.item?.name || l.description || ''}`, qty: fmtQty(l.quantity), rate: fmtMoney(l.rate || 0), tax: `${Number(l.taxRate || 0)}%`, amt: fmtMoney(l.lineTotal || Number(l.quantity || 0) * Number(l.rate || 0)) })),
      totals: [['Taxable value', fmtMoney(d.subTotal || 0)], ['GST', fmtMoney(d.taxTotal || 0)], ['Paid', fmtMoney(d.amountPaid || 0)], ['Bill total', fmtMoney(d.grandTotal || 0), true]],
      note: d.remarks,
      signatures: ['Prepared by (accounts)', 'Verified against GRN', 'Approved for payment'],
    };
  },

  async StoreRequisition(id) {
    const d = await M('StoreRequisition').findById(id).populate('warehouse', 'code name plant').populate('createdBy', 'name').lean();
    if (!d) throw notFound('Store requisition');
    return {
      title: 'Store Material Requisition', number: d.number, plant: pickPlant(d.plant, d.warehouse?.plant), copyLabel: String(d.status || '').replace(/_/g, ' '),
      facts: [['Requisition', d.number], ['Date', fmtDate(d.date)], ['Requested by', d.createdBy?.name], ...(d.mode === 'MANUAL' ? [['For department', d.departmentName || d.chargeTo]] : [['Work order', d.workOrderNumber], ['Sales order', d.salesOrderNumber]]), ['Purchase requisitions', (d.purchaseRequisitionNumbers || []).join(', ')], ['Needed by', fmtDate(d.requiredBy)], ['Store', d.warehouse ? `${d.warehouse.code} — ${d.warehouse.name}` : ''], ['Purpose', d.purpose], ['Issue slips', (d.issueNumbers || []).join(', ')]],
      columns: [{ key: 'n', label: '#', w: 24, align: 'center' }, { key: 'item', label: 'Item', bold: true }, { key: 'req', label: 'Requested', w: 74, align: 'right' }, { key: 'iss', label: 'Issued', w: 64, align: 'right' }, { key: 'open', label: 'Open', w: 60, align: 'right' }],
      rows: (d.lines || []).map((l, i) => ({ n: i + 1, item: `${l.sku || ''} — ${l.description || ''}${l.remarks ? `\n${l.remarks}` : ''}`, req: `${fmtQty(l.requestedQty)} ${l.uom || ''}`.trim(), iss: fmtQty(l.issuedQty || 0), open: fmtQty(Math.max(0, Number(l.requestedQty) - Number(l.issuedQty || 0))) })),
      note: [d.overrideReason && `Requested above the BOM because: ${d.overrideReason}`, d.remarks].filter(Boolean).join('\n'),
      signatures: ['Requested by', 'Approved by', 'Issued by (stores)', 'Received by'],
    };
  },
};

const PURPOSE = { BREAKDOWN: 'Breakdown repair', PREVENTIVE: 'Preventive maintenance', CONSUMABLE: 'Consumable', TOOLING: 'Tooling', SAFETY: 'Safety equipment', HOUSEKEEPING: 'Housekeeping', OTHER: 'Other' };

/** MRO issue slip — A5, the size a storekeeper hands over the counter with the material. */
SPECS.MroIssue = async (id) => {
  const d = await M('MroIssue').findById(id).populate('warehouse', 'code name plant').populate('machine', 'code name').populate('department', 'code name')
    .populate('lines.item', 'sku name').populate('lines.uom', 'code').populate('createdBy', 'name').populate('postedBy', 'name').lean();
  if (!d) throw notFound('MRO issue');
  const charged = d.machine ? `Machine ${d.machine.code} — ${d.machine.name}` : d.department ? `Dept ${d.department.code} — ${d.department.name}` : d.costCentre ? `Cost centre ${d.costCentre}` : '—';
  return {
    size: 'A5', title: 'MRO Issue Slip', number: d.number, plant: pickPlant(d.plant, d.warehouse?.plant), copyLabel: String(d.status || '').replace(/_/g, ' '),
    facts: [['Slip', d.number], ['Date', fmtDate(d.date)], ['Purpose', PURPOSE[d.purpose] || d.purpose], ['Charged to', charged], ['From store', d.warehouse ? `${d.warehouse.code} — ${d.warehouse.name}` : ''], ['Issued to', d.issuedToName || ''], ['Raised by', d.createdBy?.name], ['Issued', d.postedAt ? `${fmtDate(d.postedAt)}${d.postedBy?.name ? ` by ${d.postedBy.name}` : ''}` : 'Not issued yet']],
    columns: [{ key: 'n', label: '#', w: 18, align: 'center' }, { key: 'item', label: 'Item', bold: true }, { key: 'qty', label: 'Qty', w: 58, align: 'right' }, { key: 'val', label: 'Value', w: 62, align: 'right' }],
    rows: (d.lines || []).map((l, i) => ({ n: i + 1, item: `${l.item?.name || l.description || ''}\n${l.item?.sku || ''}${l.batchNo ? ` · batch ${l.batchNo}` : ''}${l.remarks ? ` · ${l.remarks}` : ''}`, qty: `${fmtQty(l.quantity)} ${l.uom?.code || ''}`.trim(), val: d.status === 'POSTED' ? fmtMoney(l.value || 0) : '—' })),
    totals: d.status === 'POSTED' ? [['Issue value', fmtMoney(d.totalValue || 0), true]] : [],
    note: d.remarks,
    signatures: ['Requested by', 'Approved by', 'Issued by (stores)', 'Received by'],
  };
};

export async function renderInternal(entityType, id) {
  const build = SPECS[entityType];
  if (!build) throw Object.assign(new Error('No printed form for this document.'), { status: 404, expose: true });
  return renderSpec(await build(id));
}

export default { renderSpec, renderInternal, SPECS };
