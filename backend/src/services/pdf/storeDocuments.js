import mongoose from 'mongoose';
import { createDocument, drawHeader, finalise, toBuffer, contentWidth, bottomLimit, FONT, fmtDate, fmtQty, fmtMoney, PALETTE } from './letterhead.js';
import { loadPlantLetterhead } from '../plantDocuments.js';

/**
 * Printed store and dispatch documents in the corporate layout:
 *   Returnable / Non-returnable gate pass (RGP / NRGP)  and  Dispatch note.
 */
const M = (n) => mongoose.models[n];

function kv(doc, x, y, w, pairs, cols = 3) {
  const cw = w / cols; let row = 0; let maxY = y;
  pairs.filter(([, v]) => v != null && v !== '').forEach(([k, val], i) => {
    const cx = x + (i % cols) * cw; const cy = y + Math.floor(i / cols) * 26; row = Math.floor(i / cols);
    doc.font(FONT.REG).fontSize(6.4).fillColor(PALETTE.muted).text(String(k).toUpperCase(), cx, cy, { width: cw - 8, characterSpacing: 0.8 });
    doc.font(FONT.BOLD).fontSize(8.4).fillColor(PALETTE.text).text(String(val), cx, cy + 9, { width: cw - 8, lineBreak: false, ellipsis: true });
    maxY = Math.max(maxY, cy + 24);
  });
  void row; return maxY + 4;
}

function table(doc, x, y, w, columns, rows, { onNewPage } = {}) {
  const head = () => {
    doc.save().roundedRect(x, y, w, 20, 3).fill(PALETTE.navy).restore();
    let cx = x;
    for (const c of columns) { doc.font(FONT.HEAD).fontSize(7).fillColor('#FFFFFF').text(c.label.toUpperCase(), cx + 6, y + 6.5, { width: c.w - 12, align: c.align || 'left', characterSpacing: 0.6 }); cx += c.w; }
    y += 20;
  };
  head();
  rows.forEach((r, i) => {
    const h = Math.max(18, ...columns.map((c) => doc.font(FONT.REG).fontSize(7.6).heightOfString(String(r[c.key] ?? ''), { width: c.w - 12 }) + 9));
    if (y + h > bottomLimit(doc) - 40) { doc.addPage(); y = onNewPage(); head(); }
    if (i % 2) doc.save().rect(x, y, w, h).fill(PALETTE.light).restore();
    let cx = x;
    for (const c of columns) { doc.font(c.bold ? FONT.BOLD : FONT.REG).fontSize(7.6).fillColor(PALETTE.text).text(String(r[c.key] ?? ''), cx + 6, y + 5, { width: c.w - 12, align: c.align || 'left' }); cx += c.w; }
    doc.save().moveTo(x, y + h).lineTo(x + w, y + h).lineWidth(0.4).strokeColor(PALETTE.line).stroke().restore();
    y += h;
  });
  return y + 8;
}

function signatures(doc, x, y, w, labels) {
  if (y + 70 > bottomLimit(doc)) { doc.addPage(); y = doc.page.margins.top + 10; }
  const sw = w / labels.length;
  labels.forEach((l, i) => {
    const sx = x + i * sw;
    doc.save().moveTo(sx + 8, y + 46).lineTo(sx + sw - 8, y + 46).lineWidth(0.6).strokeColor(PALETTE.muted).stroke().restore();
    doc.font(FONT.REG).fontSize(6.8).fillColor(PALETTE.muted).text(l, sx + 8, y + 50, { width: sw - 16, align: 'center' });
  });
  return y + 66;
}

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
  const lh = await loadPlantLetterhead({ plant: s.plant, documentLabel: s.number });
  const doc = await createDocument(lh, { title: `Dispatch note ${s.number}` });
  const x = doc.page.margins.left; const w = contentWidth(doc);
  const top = () => drawHeader(doc, lh, { title: 'Dispatch Note', subtitle: s.number });
  let y = top();
  y = kv(doc, x, y, w, [
    ['Dispatch no.', s.number], ['Dispatched', fmtDate(s.dispatchedAt || s.date)], ['Customer', s.customer?.name],
    ['Invoice', s.invoiceNumber], ['Sales order', s.salesOrderNumber], ['Work order', s.workOrderNumber],
    ['Mode', String(s.mode || 'TRANSPORTER').replace(/_/g, ' ').toLowerCase()], ['Transporter', s.transporter], ['Vehicle', s.vehicleNumber],
    ['LR no.', s.lrNumber], ['LR date', s.lrDate ? fmtDate(s.lrDate) : ''], ['E-way bill', s.ewayBillNumber || (s.ewayExemptReason ? `not required — ${s.ewayExemptReason}` : '')],
    ['Driver', [s.driverName, s.driverPhone].filter(Boolean).join(' · ')],
  ]);
  if (s.customer?.address) { doc.font(FONT.REG).fontSize(7.4).fillColor(PALETTE.muted).text(`Deliver to: ${s.customer.address}`, x, y, { width: w }); y = doc.y + 10; }
  y = table(doc, x, y, w, [{ key: 'what', label: 'Goods', w: w - 120, bold: true }, { key: 'qty', label: 'Quantity', w: 120, align: 'right' }],
    [{ what: `${s.product?.sku || ''} — ${s.product?.name || ''}`, qty: fmtQty(s.product?.quantity || 0) }], { onNewPage: top });
  if ((s.packages || []).length) {
    y = table(doc, x, y, w, [{ key: 'packageNo', label: 'Package', w: 70 }, { key: 'contents', label: 'Contents', w: w - 70 - 80 - 110 }, { key: 'dimensions', label: 'Dimensions', w: 110 }, { key: 'weight', label: 'Weight kg', w: 80, align: 'right' }],
      s.packages.map((p) => ({ ...p, weight: p.weightKg ? fmtQty(p.weightKg) : '' })), { onNewPage: top });
  }
  y = table(doc, x, y, w, [{ key: 'label', label: 'Dispatch check', w: w - 90 }, { key: 'done', label: 'Done', w: 90, align: 'center' }],
    (s.checklist || []).map((c) => ({ label: c.label, done: c.done ? `✓ ${fmtDate(c.at)}` : '—' })), { onNewPage: top });
  if (s.remarks) { doc.font(FONT.REG).fontSize(7.6).fillColor(PALETTE.text).text(s.remarks, x, y, { width: w }); y = doc.y + 8; }
  signatures(doc, x, y + 6, w, ['Dispatched by', 'Security (out)', 'Driver', 'Received by customer']);
  finalise(doc, lh, { documentNumber: s.number });
  return { buffer: await toBuffer(doc), filename: `${String(s.number).replace(/\//g, '-')}.pdf` };
}

export default { renderGatePassPdf, renderDispatchNotePdf };
