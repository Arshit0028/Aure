import mongoose from 'mongoose';
import { createDocument, drawHeader, drawNarrative, finalise, toBuffer, contentWidth, bottomLimit, FONT, fmtDate, fmtQty, fmtMoney, PALETTE } from './letterhead.js';
import { narrativeFor } from './quotationContent.js';
import { placeholderValues, fillPlaceholders } from './plantPlaceholders.js';
import { loadPlantLetterhead } from '../plantDocuments.js';

/**
 * Printed store and dispatch documents in the corporate layout:
 *   Returnable / Non-returnable gate pass (RGP / NRGP)  and  Dispatch note.
 */
const M = (n) => mongoose.models[n];

import { kv, table, signatures } from './blocks.js';

/* A status stamp across the page: a draft or cancelled document says so where nobody can miss it. */
function stamp(doc, text, color = '#C0392B') {
  const cx = doc.page.width / 2; const cy = doc.page.height / 2;
  doc.save().opacity(0.16).rotate(-24, { origin: [cx, cy] })
    .font(FONT.HEAD_BOLD).fontSize(64).fillColor(color)
    .text(text, cx - 300, cy - 34, { width: 600, align: 'center', characterSpacing: 6, lineBreak: false })
    .restore();
}

/* "Name · 29 Oct 2026" for the authorisation block. */
const who = (name, at) => [name, at ? fmtDate(at) : null].filter(Boolean).join(' · ') || '—';
const addressOf = (a) => (typeof a === 'string' ? a : [a?.line1, a?.line2, a?.city, a?.state, a?.pincode].filter(Boolean).join(', '));

/** Authorisation: who prepared, approved, issued and let it out — names from the record, never blank lines alone. */
function authorisation(doc, x, y, w, rows) {
  const cw = w / rows.length;
  if (y + 40 > bottomLimit(doc) - 80) { doc.addPage(); y = doc.page.margins.top + 10; }
  doc.save().rect(x, y, w, 34).lineWidth(0.5).strokeColor(PALETTE.line).stroke().restore();
  rows.forEach(([label, value], i) => {
    const cx = x + i * cw;
    if (i) doc.save().moveTo(cx, y).lineTo(cx, y + 34).lineWidth(0.5).strokeColor(PALETTE.line).stroke().restore();
    doc.font(FONT.REG).fontSize(6.2).fillColor(PALETTE.muted).text(String(label).toUpperCase(), cx + 6, y + 5, { width: cw - 12, characterSpacing: 0.6, lineBreak: false, ellipsis: true });
    doc.font(FONT.BOLD).fontSize(7.6).fillColor(PALETTE.text).text(value || '—', cx + 6, y + 15, { width: cw - 12, height: 18, ellipsis: true });
  });
  return y + 44;
}

export async function renderGatePassPdf(id) {
  const gp = await M('GatePass').findById(id).populate('warehouse', 'code name plant').populate('lines.item', 'sku name hsnSac hsnCode').populate('lines.uom', 'code')
    .populate('party.supplier', 'name address billingAddress gstin').populate('party.customer', 'name address billingAddress gstin')
    .populate('createdBy', 'name').populate('postedBy', 'name').populate('approval.approvedBy', 'name').populate('cancelledBy', 'name')
    .populate('returns.receivedBy', 'name').populate('workOrder', 'number').populate('salesOrder', 'number').populate('purchaseOrder', 'number').lean();
  if (!gp) throw Object.assign(new Error('Gate pass not found.'), { status: 404, expose: true });
  const lh = await loadPlantLetterhead({ plant: gp.plant || gp.warehouse?.plant, documentLabel: gp.number });
  const rgp = gp.type === 'RGP';
  const title = rgp ? 'Returnable Gate Pass' : 'Non-Returnable Gate Pass';
  const doc = await createDocument(lh, { title: `${title} ${gp.number}` });
  const x = doc.page.margins.left; const w = contentWidth(doc);
  const marks = () => { if (gp.status === 'CANCELLED') stamp(doc, 'CANCELLED'); else if (['DRAFT', 'PENDING_APPROVAL', 'REJECTED'].includes(gp.status)) stamp(doc, 'NOT ISSUED', '#8A93A3'); };
  const top = () => { marks(); return drawHeader(doc, lh, { title: rgp ? 'RGP' : 'NRGP', subtitle: gp.number, copyLabel: title.toUpperCase() }); };
  let y = top();
  const party = gp.party?.supplier || gp.party?.customer || {};
  const { daysOverdue } = await import('../gatePassReminders.js');
  const late = rgp && gp.status === 'POSTED' && ['PENDING', 'PARTIAL'].includes(gp.returnStatus) && gp.expectedReturnDate ? daysOverdue(gp.expectedReturnDate) : 0;
  y = kv(doc, x, y, w, [
    ['Gate pass no.', gp.number], ['Date', fmtDate(gp.date)], ['Type', rgp ? 'Returnable (RGP)' : 'Non-returnable (NRGP)'],
    ['Purpose', String(gp.reason || '').replace(/_/g, ' ').toLowerCase()], ['From store', gp.warehouse ? `${gp.warehouse.code} — ${gp.warehouse.name}` : ''],
    ['Status', `${String(gp.status || '').toLowerCase().replace(/_/g, ' ')}${rgp && gp.status === 'POSTED' ? ` · ${String(gp.returnStatus || '').toLowerCase()}` : ''}`],
    ['Expected return', rgp ? `${fmtDate(gp.expectedReturnDate)}${late > 0 ? ` (overdue ${late} d)` : ''}` : 'Not returnable'],
    ['Delivery challan', gp.deliveryChallanNumber], ['Work order', gp.workOrder?.number], ['Sales order', gp.salesOrder?.number], ['Purchase order', gp.purchaseOrder?.number],
  ]);

  /* Consignee and transport, side by side. */
  const half = (w - 12) / 2;
  const boxTop = y;
  doc.font(FONT.BOLD).fontSize(6.8).fillColor(PALETTE.navy).text('ISSUED TO', x + 6, y + 5, { width: half - 12, characterSpacing: 0.6 });
  doc.font(FONT.BOLD).fontSize(8.6).fillColor(PALETTE.text).text(gp.party?.name || party.name || '—', x + 6, doc.y + 2, { width: half - 12 });
  const addr = gp.party?.address || addressOf(party.billingAddress || party.address);
  doc.font(FONT.REG).fontSize(7.4).fillColor(PALETTE.text);
  if (addr) doc.text(addr, x + 6, doc.y + 1, { width: half - 12 });
  if (gp.party?.gstin || party.gstin) doc.text(`GSTIN ${gp.party?.gstin || party.gstin}`, x + 6, doc.y + 1, { width: half - 12 });
  if (gp.party?.contact) doc.text(`Contact ${gp.party.contact}`, x + 6, doc.y + 1, { width: half - 12 });
  const leftBottom = doc.y;
  doc.font(FONT.BOLD).fontSize(6.8).fillColor(PALETTE.navy).text('TRANSPORT', x + half + 18, boxTop + 5, { width: half - 12, characterSpacing: 0.6 });
  doc.font(FONT.REG).fontSize(7.4).fillColor(PALETTE.text);
  const transport = [['Vehicle', gp.exitVehicle || gp.vehicleNumber], ['Driver', gp.driverName], ['Transporter', gp.transporter], ['Left the gate', gp.exitedAt ? fmtDate(gp.exitedAt) : null]].filter(([, v]) => v);
  if (!transport.length) doc.text('Not recorded yet — the gate records the vehicle when it leaves.', x + half + 18, doc.y + 2, { width: half - 12 });
  for (const [k, v] of transport) doc.text(`${k}: ${v}`, x + half + 18, doc.y + 2, { width: half - 12 });
  const boxBottom = Math.max(leftBottom, doc.y) + 6;
  doc.save().rect(x, boxTop, half, boxBottom - boxTop).rect(x + half + 12, boxTop, half, boxBottom - boxTop).lineWidth(0.5).strokeColor(PALETTE.line).stroke().restore();
  y = boxBottom + 10;
  if (gp.purposeNote) { doc.font(FONT.REG).fontSize(7.6).fillColor(PALETTE.text).text(gp.purposeNote, x, y, { width: w }); y = doc.y + 10; }

  const fixed = 26 + 50 + 48 + 38 + 72 + (rgp ? 62 + 62 : 0);
  const cols = [
    { key: 'n', label: '#', w: 26, align: 'center' }, { key: 'item', label: 'Item', w: w - fixed, bold: true },
    { key: 'hsn', label: 'HSN', w: 50 }, { key: 'qty', label: 'Qty', w: 48, align: 'right' }, { key: 'uom', label: 'UOM', w: 38 },
    ...(rgp ? [{ key: 'ret', label: 'Returned', w: 62, align: 'right' }, { key: 'out', label: 'Still out', w: 62, align: 'right' }] : []),
    { key: 'value', label: 'Value', w: 72, align: 'right' },
  ];
  y = table(doc, x, y, w, cols, (gp.lines || []).map((l, i) => {
    const batches = (l.allocations || []).filter((a) => a.batchNo).map((a) => `${a.batchNo} × ${fmtQty(a.quantity)}`).join(', ') || l.batchNo;
    return {
      n: i + 1, item: `${l.item?.sku || ''} — ${l.description || l.item?.name || ''}${batches ? `\nBatch ${batches}` : ''}${l.remarks ? `\n${l.remarks}` : ''}`,
      hsn: l.item?.hsnSac || l.item?.hsnCode || '', qty: fmtQty(l.quantity), uom: l.uom?.code || '', ret: fmtQty(l.returnedQty || 0),
      /* A cancelled pass never left (or was reversed): nothing is "still out" on it. */
      out: gp.status === 'CANCELLED' ? '—' : fmtQty(Math.max(0, Number(l.quantity || 0) - Number(l.returnedQty || 0))), value: fmtMoney(l.declaredValue || l.value || 0),
    };
  }), { onNewPage: top });
  const totalQty = (gp.lines || []).reduce((s, l) => s + Number(l.quantity || 0), 0);
  doc.font(FONT.BOLD).fontSize(8.4).fillColor(PALETTE.navy).text(`Total quantity ${fmtQty(totalQty)}   ·   Declared value ${fmtMoney(gp.totalDeclaredValue || gp.totalValue || 0)}`, x, y, { width: w, align: 'right' });
  y = doc.y + 10;

  if (rgp && (gp.returns || []).length) {
    const lineOf = new Map((gp.lines || []).map((l) => [String(l._id), l]));
    const rows = gp.returns.flatMap((r) => (r.lines || []).map((rl) => ({ date: fmtDate(r.date), doc: r.documentNo || '—', item: lineOf.get(String(rl.gatePassLine))?.item?.sku || '', qty: fmtQty(rl.quantity), cond: String(rl.condition || 'GOOD').toLowerCase(), by: r.receivedBy?.name || '' })));
    doc.font(FONT.BOLD).fontSize(8).fillColor(PALETTE.navy).text('Returns received', x, y, { width: w }); y = doc.y + 4;
    y = table(doc, x, y, w, [{ key: 'date', label: 'Date', w: 70 }, { key: 'doc', label: 'Party document', w: 100 }, { key: 'item', label: 'Item', w: w - 70 - 100 - 60 - 70 - 110 }, { key: 'qty', label: 'Qty', w: 60, align: 'right' }, { key: 'cond', label: 'Condition', w: 70 }, { key: 'by', label: 'Received by', w: 110 }], rows, { onNewPage: top });
  }

  const note = gp.status === 'CANCELLED'
    ? `Cancelled ${fmtDate(gp.cancelledAt)}${gp.cancelledBy?.name ? ` by ${gp.cancelledBy.name}` : ''}: ${gp.cancelReason || ''}. ${gp.reversedAt ? 'The stock movement was reversed.' : 'No stock moved.'} This pass is not valid for any movement.`
    : rgp ? `The material listed is sent for ${String(gp.reason || '').replace(/_/g, ' ').toLowerCase()} and remains the property of ${lh.company.legalName}. It must be returned by ${fmtDate(gp.expectedReturnDate)}, quoting this gate pass number; returns are received only against it.`
      : 'The material listed is not to be returned.';
  doc.font(FONT.REG).fontSize(7.2).fillColor(gp.status === 'CANCELLED' ? '#C0392B' : PALETTE.muted).text(note, x, y, { width: w }); y = doc.y + 10;

  y = authorisation(doc, x, y, w, [
    ['Prepared by', who(gp.createdBy?.name, gp.createdAt)],
    ['Approved by', gp.approval?.approvedBy?.name ? who(gp.approval.approvedBy.name, gp.approval.approvedAt) : (gp.approval?.status === 'NOT_REQUIRED' && !['DRAFT', 'PENDING_APPROVAL'].includes(gp.status) ? 'No approval required' : '—')],
    ['Issued (stock out)', gp.postedAt ? who(gp.postedBy?.name, gp.postedAt) : 'Not issued'],
    ['Gate out', gp.exitedAt ? who(gp.exitVehicle, gp.exitedAt) : '—'],
  ]);
  signatures(doc, x, y + 4, w, ['Prepared by (stores)', `Authorised signatory\nFor ${lh.company.legalName}`, 'Security (gate out)', "Receiver's signature, date & seal"]);
  finalise(doc, lh, { documentNumber: gp.number });
  return { buffer: await toBuffer(doc), filename: `${String(gp.number).replace(/\//g, '-')}.pdf`, number: gp.number };
}

const DC_PURPOSE = {
  SUPPLY: 'Supply of goods', JOB_WORK: 'Sent for job work', REPAIR: 'Sent for repair', SUPPLY_ON_APPROVAL: 'Supply on approval', STOCK_TRANSFER: 'Stock transfer',
  SAMPLE: 'Sample', EXHIBITION: 'Exhibition', RETURN_TO_PARTY: 'Return to party', OTHER: 'Other',
};

/**
 * Delivery challan raised in Finance (services/deliveryChallans.js). Printed in triplicate —
 * original for the consignee, duplicate for the transporter, triplicate for the consignor — as a
 * challan accompanying goods without an invoice is kept. `copies` = 1 prints the original only.
 */
export async function renderDeliveryChallanPdf(id, { copies = 3 } = {}) {
  const dc = await M('DeliveryChallan').findById(id).populate('postedBy', 'name').populate('createdBy', 'name').populate('cancelledBy', 'name').populate('warehouse', 'plant').lean();
  if (!dc) throw Object.assign(new Error('Delivery challan not found.'), { status: 404, expose: true });
  const plant = dc.plant || dc.warehouse?.plant;
  const lh = await loadPlantLetterhead({ plant, documentLabel: dc.number });
  const doc = await createDocument(lh, { title: `Delivery challan ${dc.number}` });
  const x = doc.page.margins.left; const w = contentWidth(doc);
  const n = Math.max(1, Math.min(3, Number(copies) || 3));
  const LABELS = ['ORIGINAL FOR CONSIGNEE', 'DUPLICATE FOR TRANSPORTER', 'TRIPLICATE FOR CONSIGNOR'];
  const company = lh.company || {};
  const total = (dc.lines || []).reduce((s, l) => s + Number(l.value || 0), 0);
  const totalQty = (dc.lines || []).reduce((s, l) => s + Number(l.quantity || 0), 0);
  const { amountInWords } = await import('./letterhead.js');
  /* The plant's own text, where Setup › Plant documents ticks it for delivery challans. */
  const story = narrativeFor(lh.quotationContent, 'DELIVERY_CHALLAN', (t) => fillPlaceholders(t, placeholderValues(lh, { number: dc.number, date: dc.date })));

  for (let c = 0; c < n; c += 1) {
    if (c) doc.addPage();
    const marks = () => { if (dc.status === 'CANCELLED') stamp(doc, 'CANCELLED'); else if (dc.status === 'DRAFT') stamp(doc, 'DRAFT', '#8A93A3'); };
    const top = () => { marks(); return drawHeader(doc, lh, { title: 'Delivery Challan', subtitle: dc.number, copyLabel: LABELS[c] }); };
    let y = top();
    y = kv(doc, x, y, w, [
      ['Challan no.', dc.number], ['Date', fmtDate(dc.date)], ['Purpose', DC_PURPOSE[dc.purpose] || dc.purpose],
      ['Returnable', dc.returnable ? `Yes — due back ${fmtDate(dc.expectedReturnDate)}` : 'No'], ['Place of supply', dc.party?.stateCode ? `State code ${dc.party.stateCode}` : (dc.party?.gstin ? `State code ${dc.party.gstin.slice(0, 2)}` : '')],
      ['Gate pass', dc.gatePassNumber], ['Sales order', dc.salesOrderNumber], ['Tax invoice', dc.salesInvoiceNumber], ['Dispatch', dc.shipmentNumber],
    ]);

    const half = (w - 12) / 2;
    const boxTop = y;
    const block = (bx, label, lines) => {
      doc.font(FONT.BOLD).fontSize(6.8).fillColor(PALETTE.navy).text(label, bx + 6, boxTop + 5, { width: half - 12, characterSpacing: 0.6 });
      lines.filter(Boolean).forEach(([t, bold], i) => doc.font(bold ? FONT.BOLD : FONT.REG).fontSize(bold ? 8.6 : 7.4).fillColor(PALETTE.text).text(t, bx + 6, doc.y + (i ? 1 : 2), { width: half - 12 }));
      return doc.y;
    };
    const l1 = block(x, 'CONSIGNOR', [[company.legalName, true], [addressOf(company.address)], company.gstin && [`GSTIN ${company.gstin}${company.address?.stateCode ? ` · State code ${company.address.stateCode}` : ''}`]]);
    const l2 = block(x + half + 12, 'CONSIGNEE', [[dc.party?.name || '—', true], dc.party?.address && [dc.party.address], dc.party?.gstin && [`GSTIN ${dc.party.gstin}${dc.party.stateCode ? ` · State code ${dc.party.stateCode}` : ''}`], dc.party?.contact && [`Contact ${dc.party.contact}`]]);
    const boxBottom = Math.max(l1, l2) + 6;
    doc.save().rect(x, boxTop, half, boxBottom - boxTop).rect(x + half + 12, boxTop, half, boxBottom - boxTop).lineWidth(0.5).strokeColor(PALETTE.line).stroke().restore();
    y = boxBottom + 10;
    y = drawNarrative(doc, lh, story.opening, y, { onNewPage: top });

    const fixed = 26 + 56 + 50 + 38 + 66 + 76;
    y = table(doc, x, y, w, [
      { key: 'n', label: '#', w: 26, align: 'center' }, { key: 'what', label: 'Description of goods', w: w - fixed, bold: true },
      { key: 'hsn', label: 'HSN', w: 56 }, { key: 'qty', label: 'Qty', w: 50, align: 'right' }, { key: 'uom', label: 'UOM', w: 38 },
      { key: 'rate', label: 'Rate', w: 66, align: 'right' }, { key: 'value', label: 'Value', w: 76, align: 'right' },
    ], (dc.lines || []).map((l, i) => ({
      n: i + 1, what: `${l.sku ? `${l.sku} — ` : ''}${l.description || ''}${l.batchNo ? `\nBatch ${l.batchNo}` : ''}${l.serialNo ? `\nSr. ${l.serialNo}` : ''}`,
      hsn: l.hsn || '', qty: fmtQty(l.quantity), uom: l.uom || '', rate: fmtMoney(l.rate || 0, { symbol: false }), value: fmtMoney(l.value || 0, { symbol: false }),
    })), { onNewPage: top });
    doc.font(FONT.BOLD).fontSize(8.6).fillColor(PALETTE.navy).text(`Total quantity ${fmtQty(totalQty)}   ·   Value ${fmtMoney(total)}`, x, y, { width: w, align: 'right' });
    doc.font(FONT.REG).fontSize(7).fillColor(PALETTE.muted).text(amountInWords(total), x, doc.y + 2, { width: w, align: 'right' });
    y = doc.y + 10;

    const transport = [['Vehicle', dc.vehicleNumber], ['Transporter', dc.transporter], ['LR no.', dc.lrNumber], ['LR date', dc.lrDate ? fmtDate(dc.lrDate) : ''], ['E-way bill', dc.ewayBillNumber]].filter(([, v]) => v);
    if (transport.length) { y = kv(doc, x, y, w, transport, 5); }
    const declaration = dc.status === 'CANCELLED'
      ? `Cancelled ${fmtDate(dc.cancelledAt)}${dc.cancelledBy?.name ? ` by ${dc.cancelledBy.name}` : ''}: ${dc.cancelReason || ''}. Not valid for the movement of goods.`
      : `This is a delivery challan, not a tax invoice. ${DC_PURPOSE[dc.purpose] || 'Goods'}${dc.returnable ? `; the goods remain the property of ${company.legalName} and are to be returned by ${fmtDate(dc.expectedReturnDate)} quoting this challan${dc.gatePassNumber ? ` and gate pass ${dc.gatePassNumber}` : ''}` : ''}. We certify that the particulars given above are true and correct.`;
    doc.font(FONT.REG).fontSize(7.2).fillColor(dc.status === 'CANCELLED' ? '#C0392B' : PALETTE.muted).text(declaration, x, y, { width: w }); y = doc.y + 8;
    if (dc.remarks) { doc.font(FONT.REG).fontSize(7.4).fillColor(PALETTE.text).text(`Remarks: ${dc.remarks}`, x, y, { width: w }); y = doc.y + 8; }
    y = drawNarrative(doc, lh, story.about, y, { onNewPage: top });
    y = drawNarrative(doc, lh, story.closing, y, { onNewPage: top });
    y = authorisation(doc, x, y, w, [['Prepared by', who(dc.createdBy?.name, dc.createdAt)], ['Issued by', dc.postedAt ? who(dc.postedBy?.name, dc.postedAt) : 'Not issued'], ['Status', dc.status === 'POSTED' ? 'Issued' : String(dc.status || '').toLowerCase()]]);
    signatures(doc, x, y + 4, w, ['Prepared by', `Authorised signatory\nFor ${company.legalName}`, 'Transporter / driver', 'Received in good condition:\nsignature, date & seal']);
  }
  finalise(doc, lh, { documentNumber: dc.number });
  return { buffer: await toBuffer(doc), filename: `${String(dc.number).replace(/\//g, '-')}.pdf`, number: dc.number };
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
  /* A dispatch that prints as the delivery challan carries the same text as one. */
  const story = dc ? narrativeFor(lh.quotationContent, 'DELIVERY_CHALLAN', (t) => fillPlaceholders(t, placeholderValues(lh, { number: docNo, date: s.dispatchedAt || s.date }))) : {};
  y = drawNarrative(doc, lh, story.opening, y, { onNewPage: top });
  const serials = s.productSerials?.length ? await M('ProductSerial').find({_id:{$in:s.productSerials},shipment:s._id}).select('number salesOrderLine').lean() : [];
  const goods = (s.lines || []).length
    ? s.lines.map((l, i) => ({ n: i + 1, what: `${l.sku || ''} — ${l.name || ''}`, from: (l.allocations || []).map((a) => `${a.workOrderNumber || ''} × ${fmtQty(a.quantity)}`).join(', '), qty: fmtQty(l.quantity) }))
    : [{ n: 1, what: `${s.product?.sku || ''} — ${s.product?.name || ''}`, from: s.workOrderNumber || '', qty: fmtQty(s.product?.quantity || 0) }];
  y = table(doc, x, y, w, [{ key: 'n', label: '#', w: 26, align: 'center' }, { key: 'what', label: 'Goods', w: w - 26 - 150 - 90, bold: true }, { key: 'from', label: 'Work order(s)', w: 150 }, { key: 'qty', label: 'Quantity', w: 90, align: 'right' }],
    goods, { onNewPage: top });
  if(serials.length)y=table(doc,x,y,w,[{key:'number',label:'Product serial',w:w*.64},{key:'product',label:'Product',w:w*.36}],serials.map(r=>({number:r.number,product:(s.lines||[]).find(l=>String(l.salesOrderLine)===String(r.salesOrderLine))?.name||''})),{onNewPage:top});
  if ((s.packages || []).length) {
    y = table(doc, x, y, w, [{ key: 'packageNo', label: 'Package', w: 70 }, { key: 'contents', label: 'Contents', w: w - 70 - 80 - 110 }, { key: 'dimensions', label: 'Dimensions', w: 110 }, { key: 'weight', label: 'Weight kg', w: 80, align: 'right' }],
      s.packages.map((p) => ({ ...p, weight: p.weightKg ? fmtQty(p.weightKg) : '' })), { onNewPage: top });
  }
  y = table(doc, x, y, w, [{ key: 'label', label: 'Dispatch check', w: w - 90 }, { key: 'done', label: 'Done', w: 90, align: 'center' }],
    (s.checklist || []).map((c) => ({ label: c.label, done: c.done ? `✓ ${fmtDate(c.at)}` : '—' })), { onNewPage: top });
  if (s.remarks) { doc.font(FONT.REG).fontSize(7.6).fillColor(PALETTE.text).text(s.remarks, x, y, { width: w }); y = doc.y + 8; }
  y = drawNarrative(doc, lh, story.about, y, { onNewPage: top });
  y = drawNarrative(doc, lh, story.closing, y, { onNewPage: top });
  signatures(doc, x, y + 6, w, ['Dispatched by', 'Security (out)', 'Driver', 'Received by customer']);
  finalise(doc, lh, { documentNumber: docNo });
  return { buffer: await toBuffer(doc), filename: `${String(docNo).replace(/\//g, '-')}.pdf`, number: docNo };
}

export default { renderGatePassPdf, renderDispatchNotePdf, renderDeliveryChallanPdf };
