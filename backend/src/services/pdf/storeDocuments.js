import mongoose from 'mongoose';
import { createDocument, drawHeader, finalise, toBuffer, contentWidth, bottomLimit, FONT, fmtDate, fmtQty, fmtMoney, PALETTE } from './letterhead.js';
import { loadPlantLetterhead } from '../plantDocuments.js';

/**
 * Printed store and dispatch documents in the corporate layout:
 *   Returnable / Non-returnable gate pass (RGP / NRGP)  and  Dispatch note.
 */
const M = (n) => mongoose.models[n];

import { kv, table, signatures } from './blocks.js';

export async function renderGatePassPdf(id) {
  const gp = await M('GatePass').findById(id).populate('warehouse', 'code name plant').populate('lines.item', 'sku name').populate('lines.uom', 'code')
    .populate('party.supplier', 'name address gstin').populate('party.customer', 'name address gstin').lean();
  if (!gp) throw Object.assign(new Error('Gate pass not found.'), { status: 404, expose: true });
  const lh = await loadPlantLetterhead({ plant: gp.plant || gp.warehouse?.plant, documentLabel: gp.number });
  const rgp = gp.type === 'RGP';
  const title = rgp ? 'Returnable Gate Pass' : 'Non-Returnable Gate Pass';
  const doc = await createDocument(lh, { title: `${title} ${gp.number}` });
  const x = doc.page.margins.left; const w = contentWidth(doc);
  const top = () => drawHeader(doc, lh, { title: rgp ? 'RGP' : 'NRGP', subtitle: gp.number, copyLabel: title.toUpperCase() });
  let y = top();
  const party = gp.party?.supplier || gp.party?.customer || {};
  y = kv(doc, x, y, w, [
    ['Gate pass no.', gp.number], ['Date', fmtDate(gp.date)], ['Type', rgp ? 'Returnable (RGP)' : 'Non-returnable (NRGP)'],
    ['Issued to', gp.party?.name || party.name || '—'], ['GSTIN', gp.party?.gstin || party.gstin], ['From store', gp.warehouse ? `${gp.warehouse.code} — ${gp.warehouse.name}` : ''],
    ['Purpose', String(gp.reason || '').replace(/_/g, ' ').toLowerCase()], ['Expected return', rgp ? fmtDate(gp.expectedReturnDate) : 'Not returnable'], ['Status', String(gp.status || '').toLowerCase()],
    ['Vehicle', gp.vehicleNumber], ['Driver', gp.driverName], ['Transporter', gp.transporter],
  ]);
  if (gp.party?.address || party.address) { doc.font(FONT.REG).fontSize(7.4).fillColor(PALETTE.muted).text(`Address: ${gp.party?.address || party.address}`, x, y, { width: w }); y = doc.y + 8; }
  if (gp.purposeNote) { doc.font(FONT.REG).fontSize(7.6).fillColor(PALETTE.text).text(gp.purposeNote, x, y, { width: w }); y = doc.y + 10; }
  const cols = [
    { key: 'n', label: '#', w: 26, align: 'center' }, { key: 'item', label: 'Item', w: w - 26 - 60 - 50 - 90 - (rgp ? 60 : 0), bold: true },
    { key: 'qty', label: 'Qty', w: 60, align: 'right' }, { key: 'uom', label: 'UOM', w: 50 }, { key: 'value', label: 'Value', w: 90, align: 'right' },
    ...(rgp ? [{ key: 'ret', label: 'Returned', w: 60, align: 'right' }] : []),
  ];
  y = table(doc, x, y, w, cols, (gp.lines || []).map((l, i) => ({
    n: i + 1, item: `${l.item?.sku || ''} — ${l.description || l.item?.name || ''}${l.batchNo ? `\nBatch ${l.batchNo}` : ''}${l.remarks ? `\n${l.remarks}` : ''}`,
    qty: fmtQty(l.quantity), uom: l.uom?.code || '', value: fmtMoney(l.declaredValue || l.value || 0), ret: fmtQty(l.returnedQty || 0),
  })), { onNewPage: top });
  doc.font(FONT.BOLD).fontSize(8.6).fillColor(PALETTE.navy).text(`Total declared value: ${fmtMoney(gp.totalDeclaredValue || gp.totalValue || 0)}`, x, y, { width: w, align: 'right' });
  y = doc.y + 12;
  if (rgp) { doc.font(FONT.REG).fontSize(7.2).fillColor(PALETTE.muted).text('The material listed is sent for the purpose stated and must be returned by the expected date. Returns are received against this gate pass number.', x, y, { width: w }); y = doc.y + 10; }
  signatures(doc, x, y + 6, w, ['Prepared by (stores)', 'Approved by', 'Security (out)', 'Received by / carrier']);
  finalise(doc, lh, { documentNumber: gp.number });
  return { buffer: await toBuffer(doc), filename: `${String(gp.number).replace(/\//g, '-')}.pdf` };
}

export async function renderDispatchNotePdf(id) {
  const s = await M('Shipment').findById(id).populate('customer', 'name address gstin').lean();
  if (!s) throw Object.assign(new Error('Dispatch not found.'), { status: 404, expose: true });
  if (!['POSTED', 'COMPLETED'].includes(s.status) && !s.dispatchedAt) {
    throw Object.assign(new Error(`${s.number} has not been dispatched yet — the dispatch note prints once the goods leave.`), { status: 409, expose: true });
  }
  /* The plant heads the note: the shipment's own, else its work order's, order's or store's. */
  const plant = s.plant
    || (s.workOrder && (await M('WorkOrder').findById(s.workOrder).select('plant').lean())?.plant)
    || (s.salesOrder && (await M('SalesOrder').findById(s.salesOrder).select('plant').lean())?.plant)
    || (s.warehouse && (await M('Warehouse').findById(s.warehouse).select('plant').lean())?.plant);
  /* A shipment posted with a challan number prints as the delivery challan (O2C-602); older ones keep the dispatch note. */
  const dc = s.challanNumber || null;
  const docNo = dc || s.number;
  const lh = await loadPlantLetterhead({ plant, documentLabel: docNo });
  const doc = await createDocument(lh, { title: `${dc ? 'Delivery challan' : 'Dispatch note'} ${docNo}` });
  const x = doc.page.margins.left; const w = contentWidth(doc);
  const top = () => drawHeader(doc, lh, { title: dc ? 'Delivery Challan' : 'Dispatch Note', subtitle: docNo });
  let y = top();
  y = kv(doc, x, y, w, [
    ...(dc ? [['Challan no.', dc], ['Gate pass', s.gatePass?.number]] : []),
    ['Dispatch no.', s.number], ['Dispatched', fmtDate(s.dispatchedAt || s.date)], ['Customer', s.customer?.name],
    ['Customer GSTIN', s.customer?.gstin], ['Packing list', s.packing?.packingListNo],
    ['Invoice', s.salesInvoiceNumber || s.invoiceNumber], ['Sales order', s.salesOrderNumber], ['Work order', s.workOrderNumber],
    ['Mode', String(s.mode || 'TRANSPORTER').replace(/_/g, ' ').toLowerCase()], ['Transporter', s.transporter], ['Vehicle', s.vehicleNumber],
    ['LR no.', s.lrNumber], ['LR date', s.lrDate ? fmtDate(s.lrDate) : ''], ['E-way bill', s.ewayBillNumber || (s.ewayExemptReason ? `not required — ${s.ewayExemptReason}` : '')],
    ['Driver', [s.driverName, s.driverPhone].filter(Boolean).join(' · ')],
  ]);
  if (s.customer?.address) { doc.font(FONT.REG).fontSize(7.4).fillColor(PALETTE.muted).text(`Deliver to: ${s.customer.address}`, x, y, { width: w }); y = doc.y + 10; }
  const goods = (s.lines || []).length
    ? s.lines.map((l, i) => ({ n: i + 1, what: `${l.sku || ''} — ${l.name || ''}`, from: (l.allocations || []).map((a) => `${a.workOrderNumber || ''} × ${fmtQty(a.quantity)}`).join(', '), qty: fmtQty(l.quantity) }))
    : [{ n: 1, what: `${s.product?.sku || ''} — ${s.product?.name || ''}`, from: s.workOrderNumber || '', qty: fmtQty(s.product?.quantity || 0) }];
  y = table(doc, x, y, w, [{ key: 'n', label: '#', w: 26, align: 'center' }, { key: 'what', label: 'Goods', w: w - 26 - 150 - 90, bold: true }, { key: 'from', label: 'Work order(s)', w: 150 }, { key: 'qty', label: 'Quantity', w: 90, align: 'right' }],
    goods, { onNewPage: top });
  if ((s.packages || []).length) {
    y = table(doc, x, y, w, [{ key: 'packageNo', label: 'Package', w: 70 }, { key: 'contents', label: 'Contents', w: w - 70 - 80 - 110 }, { key: 'dimensions', label: 'Dimensions', w: 110 }, { key: 'weight', label: 'Weight kg', w: 80, align: 'right' }],
      s.packages.map((p) => ({ ...p, weight: p.weightKg ? fmtQty(p.weightKg) : '' })), { onNewPage: top });
  }
  y = table(doc, x, y, w, [{ key: 'label', label: 'Dispatch check', w: w - 90 }, { key: 'done', label: 'Done', w: 90, align: 'center' }],
    (s.checklist || []).map((c) => ({ label: c.label, done: c.done ? `✓ ${fmtDate(c.at)}` : '—' })), { onNewPage: top });
  if (s.remarks) { doc.font(FONT.REG).fontSize(7.6).fillColor(PALETTE.text).text(s.remarks, x, y, { width: w }); y = doc.y + 8; }
  signatures(doc, x, y + 6, w, ['Dispatched by', 'Security (out)', 'Driver', 'Received by customer']);
  finalise(doc, lh, { documentNumber: docNo });
  return { buffer: await toBuffer(doc), filename: `${String(docNo).replace(/\//g, '-')}.pdf` };
}

export default { renderGatePassPdf, renderDispatchNotePdf };
