import {ruledRow,measuredHead} from './gridStyle.js';
import {
  FONT, createDocument, drawHeader, finalise, toBuffer, contentWidth, bottomLimit,
  drawKeyValueGrid, drawTerms, drawNarrative, fmtMoney, fmtQty, fmtDate, fmtDateTime, amountInWords,
} from './letterhead.js';
import { placeholderValues, fillPlaceholders } from './plantPlaceholders.js';
import { narrativeFor } from './quotationContent.js';

/**
 * GST tax invoice.
 *
 * Pure renderer: it takes an already-computed view (see
 * workOrderBilling.invoiceView) and draws it. No database access, no tax
 * arithmetic — the numbers on the PDF are the numbers posted to the ledger,
 * because they come from the same object. A renderer that recomputes tax is a
 * renderer that can print a total the books do not hold.
 *
 * Contents follow CGST Rule 46: supplier and recipient GSTIN, invoice number
 * and date, place of supply with state code, HSN, taxable value, rate and
 * amount of each tax, reverse-charge flag, signature. Transport fields
 * (LR, vehicle, transporter, e-way bill) and the customer's PO reference sit in
 * the meta grid.
 */

const COLS = [
  { key: 'sno', label: '#', w: 18, align: 'center' },
  { key: 'description', label: 'Description of goods', w: 150, align: 'left' },
  { key: 'hsn', label: 'HSN/SAC', w: 46, align: 'center' },
  { key: 'qty', label: 'Qty', w: 40, align: 'right' },
  { key: 'uom', label: 'UOM', w: 30, align: 'center' },
  { key: 'rate', label: 'Rate', w: 56, align: 'right' },
  { key: 'disc', label: 'Disc%', w: 30, align: 'right' },
  { key: 'taxable', label: 'Taxable value', w: 64, align: 'right' },
  { key: 'gst', label: 'GST%', w: 30, align: 'right' },
  { key: 'total', label: 'Amount', w: null, align: 'right' }, // takes what is left
];

function layoutColumns(width) {
  const fixed = COLS.filter((c) => c.w).reduce((s, c) => s + c.w, 0);
  let x = 0;
  return COLS.map((c) => {
    const w = c.w || width - fixed;
    const col = { ...c, w, x };
    x += w;
    return col;
  });
}

function partyBlock(doc, lh, x, y, w, heading, p) {
  doc.font(FONT.BOLD).fontSize(6.5).fillColor(lh.settings.accentColor).text(heading.toUpperCase(), x + 6, y + 5, { width: w - 12, characterSpacing: 0.4 });
  doc.font(FONT.BOLD).fontSize(8.5).fillColor('#0E2557').text(p?.name || '—', x + 6, doc.y + 2, { width: w - 12 });
  doc.font(FONT.REG).fontSize(7.5).fillColor('#3A4250');
  for (const line of p?.addressLines || []) doc.text(line, { width: w - 12 });
  const reg = [
    p?.siteAddress ? null : (p?.gstin ? `GSTIN: ${p.gstin}` : 'GSTIN: Unregistered'),
    p?.stateCode && `State: ${p.stateName ? `${p.stateName} ` : ''}(${p.stateCode})`,
  ].filter(Boolean).join('   ');
  doc.font(FONT.BOLD).fontSize(7.5).fillColor('#0E2557').text(reg, { width: w - 12 });
  if (p?.contact) doc.font(FONT.REG).fontSize(7.2).fillColor('#3A4250').text(p.contact, { width: w - 12 });
  return doc.y + 5;
}

function drawTableHeader(doc,lh,cols,x,y){return measuredHead(doc,x,y,cols,{size:7,pad:3});}

function cellValues(line) {
  return {
    sno: String(line.sno),
    description: line.description,
    hsn: line.hsn || '—',
    qty: fmtQty(line.qty),
    uom: line.uom || '',
    rate: fmtMoney(line.rate, { symbol: false }),
    disc: line.discountPct ? `${fmtQty(line.discountPct)}` : '—',
    taxable: fmtMoney(line.taxable, { symbol: false }),
    gst: `${fmtQty(line.taxRate)}`,
    total: fmtMoney(line.total, { symbol: false }),
  };
}

const MODE_LABEL = { TRANSPORTER: 'By road — transporter', OWN_VEHICLE: 'By road — own vehicle', CUSTOMER_PICKUP: 'Customer pickup' };
const FREIGHT_LABEL = { PAID: 'paid', TO_PAY: 'to pay', INCLUDED: 'included in price' };

/** Every dispatch detail the invoice goes with — the shipment, challan, transport, LR, e-way bill. */
export function dispatchRows(v) {
  const eway = v.ewayBillNumber
    ? `${v.ewayBillNumber}${v.ewayBillDate ? ` · ${fmtDate(v.ewayBillDate)}` : ''}`
    : v.ewayExemptReason ? `Not required — ${v.ewayExemptReason}` : null;
  const pk = v.packages;
  const rows = [
    ['Shipment no.', v.shipmentNumber],
    ['Delivery challan no.', v.challanNumber],
    ['Dispatch date & time', v.dispatchedAt ? fmtDateTime(v.dispatchedAt) : null],
    ['Mode of transport', MODE_LABEL[v.transportMode] || v.transportMode],
    ['Transporter', [v.transporter, v.transporterGstin ? `ID ${v.transporterGstin}` : null].filter(Boolean).join(' · ') || null],
    ['Vehicle no.', v.vehicleNumber],
    ['LR no.', v.lrNumber],
    ['LR date & time', v.lrDate ? fmtDateTime(v.lrDate) : null],
    ['E-way bill no. & date', eway],
  ];
  const optional = [
    ['Driver', [v.driverName, v.driverPhone].filter(Boolean).join(' · ') || null],
    ['Packages', pk?.count ? `${pk.count}${pk.weightKg ? ` · ${fmtQty(pk.weightKg)} kg` : ''}${pk.packingListNo ? ` · packing list ${pk.packingListNo}` : ''}` : null],
    ['Freight', v.freightCost != null && v.freightCost !== '' ? `${fmtMoney(v.freightCost)}${v.freightTerms ? ` (${FREIGHT_LABEL[v.freightTerms] || v.freightTerms})` : ''}` : v.freightTerms ? FREIGHT_LABEL[v.freightTerms] : null],
    ['Destination', v.destination],
    ['Gate pass no.', v.gatePassNumber],
  ].filter(([, val]) => val);
  return [...rows, ...optional];
}

function drawDispatch(doc, lh, v, x, y, w) {
  const rows = dispatchRows(v);
  if (!rows.some(([, val]) => val)) return y;
  doc.font(FONT.BOLD).fontSize(6.8).fillColor(lh.settings.accentColor).text('DISPATCH DETAILS', x + 6, y, { width: w - 12, characterSpacing: 0.4 });
  return drawKeyValueGrid(doc, x, doc.y + 2, w, rows, { columns: 3 }) + 4;
}

function renderCopy(doc, lh, v, copyLabel, isFirst) {
  if (!isFirst) doc.addPage();
  const x = doc.page.margins.left;
  const w = contentWidth(doc);
  const title = lh.settings.titles?.SALES_INVOICE || 'TAX INVOICE';
  const header = () => drawHeader(doc, lh, { title, copyLabel, subtitle: v.number });

  let y = header();

  /* ---------------------------------------------------------------- meta */
  y = drawKeyValueGrid(doc, x, y, w, [
    ['Invoice no.', v.number],
    ['Invoice date & time', fmtDateTime(v.date)],
    ['Place of supply', v.placeOfSupply ? `${v.placeOfSupply.name || ''} (${v.placeOfSupply.code})` : '—'],
    ['Customer PO no.', v.customerPoNumber],
    ['PO date', v.customerPoDate ? fmtDate(v.customerPoDate) : '—'],
    ['Reverse charge', v.reverseCharge ? 'Yes' : 'No'],
    ['Sales order', v.salesOrderNumber],
    ...(v.workOrderNumber ? [['Work order', v.workOrderNumber]] : []),
  ],{columns:3,onNewPage:header});

  /* ------------------------------------------------------------ dispatch */
  y = drawDispatch(doc, lh, v, x, y + 4, w);

  /* ------------------------------------------------------------- parties */
  const half = w / 2;
  const top = y;
  const leftEnd = partyBlock(doc, lh, x, top, half, 'Billed to', v.billTo);
  const rightEnd = partyBlock(doc, lh, x + half, top, half, 'Shipped to', v.shipTo || v.billTo);
  const partyBottom = Math.max(leftEnd, rightEnd);
  doc.save().rect(x, top, half, partyBottom - top).rect(x + half, top, half, partyBottom - top)
    .lineWidth(0.5).strokeColor('#E3E8EF').stroke().restore();
  y = partyBottom + 8;

  /* The plant's own text, where Setup › Plant documents ticks it for tax invoices. */
  const story = narrativeFor(lh.quotationContent, 'SALES_INVOICE', (t) => fillPlaceholders(t, placeholderValues(lh, { number: v.number, date: v.date })));
  y = drawNarrative(doc, lh, story.opening, y, { onNewPage: header });

  /* --------------------------------------------------------------- lines */
  const cols = layoutColumns(w);
  if(y+55>bottomLimit(doc)){doc.addPage();y=header();}
  y=drawTableHeader(doc,lh,cols,x,y);

  v.lines.forEach((line, idx) => {
    const cells = cellValues(line);
    /* Measured in the font it is drawn in — bold runs wider than regular. */
    const descH = doc.font(FONT.BOLD).fontSize(7.4).heightOfString(cells.description, { width: cols[1].w - 6 });
    const subH = line.sku ? doc.font(FONT.REG).fontSize(6.4).heightOfString(line.sku, { width: cols[1].w - 6 }) : 0;
    const rowH=Math.max(21,descH+subH+9,...cols.filter(c=>c.key!=='description').map(c=>doc.font(FONT.REG).fontSize(7.4).heightOfString(String(cells[c.key]??''),{width:c.w-6})+9));

    if (y + rowH > bottomLimit(doc) - 10) {
      doc.addPage();
      y = header();
      doc.font(FONT.REG).fontSize(7).fillColor('#8A93A3').text(`${v.number} — continued`, x, y, { width: w });
      y = drawTableHeader(doc, lh, cols, x, doc.y + 3);
    }

    ruledRow(doc,x,y,w,rowH,cols,{alternate:idx%2===1});
    doc.fillColor('#0E2557').font(FONT.REG).fontSize(7.4);
    for (const c of cols) {
      if (c.key === 'description') {
        doc.font(FONT.BOLD).text(cells.description, x + c.x + 3, y + 4, { width: c.w - 6 });
        if (line.sku) doc.font(FONT.REG).fontSize(6.4).fillColor('#8A93A3').text(line.sku, { width: c.w - 6 });
        doc.font(FONT.REG).fontSize(7.4).fillColor('#0E2557');
      } else {
        doc.text(cells[c.key], x + c.x + 3, y + 4, {width:c.w-6,align:c.align});
      }
    }
    doc.save().moveTo(x, y + rowH).lineTo(x + w, y + rowH).lineWidth(0.4).strokeColor('#E3E8EF').stroke().restore();
    y += rowH;
  });

  /* -------------------------------------------------------------- totals */
  const t = v.totals;
  const totalRows = [
    ['Taxable value', t.taxable],
    ...(v.supplyType === 'INTER'
      ? [['IGST', t.igst]]
      : [['CGST', t.cgst], ['SGST / UTGST', t.sgst]]),
    ...(t.roundOff ? [['Round off', t.roundOff]] : []),
  ];
  const advances = (v.advances || []).filter((a) => Number(a.amount) > 0);
  const advanceTotal = Math.round(advances.reduce((s, a) => s + Number(a.amount || 0), 0) * 100) / 100;
  const blockH = totalRows.length * 13 + 24 + 30 + (advances.length ? advances.length * 13 + 26 : 0);
  if (y + blockH > bottomLimit(doc)) { doc.addPage(); y = header(); }

  const tw = 210;
  const tx = x + w - tw;
  y += 6;
  const wordsTop = y;
  for (const [label, amount] of totalRows) {
    doc.font(FONT.REG).fontSize(7.8).fillColor('#3A4250').text(label, tx, y, { width: 110 });
    doc.text(fmtMoney(amount), tx + 110, y, { width: tw - 110, align: 'right' });
    y += 13;
  }
  doc.save().rect(tx, y, tw, 20).fill(lh.settings.accentColor).restore();
  doc.font(FONT.BOLD).fontSize(9).fillColor('#FFFFFF').text('Grand total', tx + 6, y + 5.5, { width: 100 });
  doc.text(fmtMoney(t.grandTotal), tx + 100, y + 5.5, { width: tw - 106, align: 'right' });
  y += 26;
  /* Advances received before the invoice, adjusted against it. The invoice value (and its
     GST) is the grand total above; this is only what is left for the customer to pay. */
  if (advances.length) {
    for (const a of advances) {
      const d = a.date ? new Date(a.date).toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: '2-digit' }) : '';
      doc.font(FONT.REG).fontSize(7).fillColor('#3A4250');
      /* One line: the date goes only if it fits beside the receipt number. */
      const label = d && doc.widthOfString(`Less: advance ${a.number} · ${d}`) <= tw - 70 ? `Less: advance ${a.number} · ${d}` : `Less: advance ${a.number}`;
      doc.text(label, tx, y, { lineBreak: false });
      doc.text(`- ${fmtMoney(a.amount)}`, tx + tw - 66, y, { width: 66, align: 'right', lineBreak: false });
      y += 13;
    }
    doc.save().rect(tx, y, tw, 18).lineWidth(0.8).strokeColor(lh.settings.accentColor).stroke().restore();
    doc.font(FONT.BOLD).fontSize(8.6).fillColor('#0E2557').text('Net amount payable', tx + 6, y + 5, { width: 110 });
    doc.text(fmtMoney(Math.round((t.grandTotal - advanceTotal) * 100) / 100), tx + 110, y + 5, { width: tw - 116, align: 'right' });
    y += 24;
  }

  /* Words and totals share a band: words on the left. */
  doc.font(FONT.REG).fontSize(6.5).fillColor('#8A93A3').text('AMOUNT IN WORDS', x, wordsTop, { width: w - tw - 16 });
  doc.font(FONT.BOLD).fontSize(8).fillColor('#0E2557').text(amountInWords(t.grandTotal), x, doc.y + 1, { width: w - tw - 16 });
  doc.font(FONT.REG).fontSize(6.5).fillColor('#8A93A3').text('TAX AMOUNT IN WORDS', x, doc.y + 5, { width: w - tw - 16 });
  doc.font(FONT.REG).fontSize(7.5).fillColor('#0E2557').text(amountInWords(t.taxTotal), x, doc.y + 1, { width: w - tw - 16 });
  y = Math.max(y, doc.y + 8);

  /* --------------------------------------------------------- HSN summary */
  if (lh.settings.showHsnSummary !== false && v.hsnSummary?.length) {
    const inter = v.supplyType === 'INTER';
    const hc = inter
      ? [['HSN/SAC', 110, 'left'], ['Taxable value', 110, 'right'], ['IGST rate', 70, 'right'], ['IGST amount', 110, 'right'], ['Total tax', null, 'right']]
      : [['HSN/SAC', 90, 'left'], ['Taxable value', 90, 'right'], ['CGST rate', 55, 'right'], ['CGST amount', 80, 'right'], ['SGST rate', 55, 'right'], ['SGST amount', 80, 'right'], ['Total tax', null, 'right']];
    const fixed = hc.filter((c) => c[1]).reduce((s, c) => s + c[1], 0);
    const need = 16 + (v.hsnSummary.length + 1) * 13 + 8;
    if (y + need > bottomLimit(doc)) { doc.addPage(); y = header(); }

    let cx = x;
    doc.save().rect(x, y, w, 14).fill('#F1F5FB').restore();
    doc.font(FONT.BOLD).fontSize(6.8).fillColor('#3A4250');
    for (const [label, cw, al] of hc) { const ww = cw || w - fixed; doc.text(label, cx + 3, y + 4, { width: ww - 6, align: al }); cx += ww; }
    y += 14;
    const rows = [...v.hsnSummary, { hsn: 'Total', ...v.totals, taxable: v.totals.taxable, tax: v.totals.taxTotal, bold: true }];
    for (const r of rows) {
      cx = x;
      const vals = inter
        ? [r.hsn, fmtMoney(r.taxable, { symbol: false }), r.bold ? '' : `${fmtQty(r.rate)}%`, fmtMoney(r.igst, { symbol: false }), fmtMoney(r.tax, { symbol: false })]
        : [r.hsn, fmtMoney(r.taxable, { symbol: false }), r.bold ? '' : `${fmtQty(r.rate / 2)}%`, fmtMoney(r.cgst, { symbol: false }),
          r.bold ? '' : `${fmtQty(r.rate / 2)}%`, fmtMoney(r.sgst, { symbol: false }), fmtMoney(r.tax, { symbol: false })];
      doc.font(r.bold ? FONT.BOLD : FONT.REG).fontSize(7.2).fillColor('#0E2557');
      hc.forEach(([, cw, al], i) => { const ww = cw || w - fixed; doc.text(vals[i] ?? '', cx + 3, y + 3, { width: ww - 6, align: al, lineBreak: false }); cx += ww; });
      doc.save().moveTo(x, y + 13).lineTo(x + w, y + 13).lineWidth(0.4).strokeColor('#E3E8EF').stroke().restore();
      y += 13;
    }
    y += 8;
  }

  /* The closing sits just above the signature. */
  y = drawNarrative(doc, lh, story.closing, y, { onNewPage: header });

  /* ------------------------------------------------ bank + signature band */
  const bank = lh.company.bank;
  const bandH = 86;
  if (y + bandH > bottomLimit(doc)) { doc.addPage(); y = header(); }
  const bandTop = y;
  const bw = w * 0.55;

  if (lh.settings.showBankOnInvoice !== false && bank) {
    doc.font(FONT.BOLD).fontSize(6.8).fillColor(lh.settings.accentColor).text('BANK DETAILS', x + 6, y + 5, { width: bw - 12, characterSpacing: 0.4 });
    doc.font(FONT.REG).fontSize(7.4).fillColor('#0E2557');
    [
      ['Account name', bank.accountName || lh.company.legalName],
      ['Bank / branch', [bank.bankName, bank.branch].filter(Boolean).join(', ')],
      ['Account no.', bank.accountNumber],
      ['IFSC', bank.ifsc],
    ].forEach(([k, val]) => {
      if (!val) return;
      doc.font(FONT.REG).fillColor('#8A93A3').text(`${k}: `, x + 6, doc.y + 1, { continued: true, width: bw - 12 });
      doc.font(FONT.BOLD).fillColor('#0E2557').text(val);
    });
  }
  if (lh.settings.invoiceDeclaration) {
    doc.font(FONT.REG).fontSize(6.6).fillColor('#3A4250').text(`Declaration: ${lh.settings.invoiceDeclaration}`, x + 6, doc.y + 4, { width: bw - 12 });
  }
  const leftBottom = doc.y + 5;

  const sx = x + bw;
  const sw = w - bw;
  doc.font(FONT.BOLD).fontSize(7.8).fillColor('#0E2557').text(`For ${lh.company.legalName}`, sx + 6, bandTop + 5, { width: sw - 12, align: 'right' });
  if (lh.settings.showSignature !== false && (lh.signature || lh.stamp)) {
    try {
      if (lh.stamp) doc.image(lh.stamp, sx + 10, bandTop + 18, { fit: [54, 54] });
      if (lh.signature) doc.image(lh.signature, sx + sw - 116, bandTop + 22, { fit: [110, 38], align: 'right' });
    } catch { /* image failures never cost the document */ }
  }
  const sigLineY = bandTop + bandH - 22;
  doc.font(FONT.BOLD).fontSize(7.4).fillColor('#0E2557')
    .text(lh.company.signatoryName || 'Authorised signatory', sx + 6, sigLineY, { width: sw - 12, align: 'right' });
  doc.font(FONT.REG).fontSize(6.8).fillColor('#8A93A3')
    .text(lh.company.signatoryDesignation || 'Authorised signatory', sx + 6, doc.y, { width: sw - 12, align: 'right' });

  const bandBottom = Math.max(leftBottom, bandTop + bandH);
  doc.save().rect(x, bandTop, bw, bandBottom - bandTop).rect(sx, bandTop, sw, bandBottom - bandTop)
    .lineWidth(0.5).strokeColor('#E3E8EF').stroke().restore();
  y = bandBottom + 10;

  /* --------------------------------------------------------------- terms */
  y = drawTerms(doc, lh, v.terms, y, { onNewPage: header, values: placeholderValues(lh, { number: v.number, date: v.date }) });
  y = drawNarrative(doc, lh, story.about, y, { onNewPage: header });

  if(v.productSerials?.length){
    if(y+42>bottomLimit(doc)){doc.addPage();y=header();}
    doc.font(FONT.BOLD).fontSize(9).fillColor('#0E2557').text('Product serial numbers — invoice allocation',x,y,{width:w});y=doc.y+5;
    for(const r of v.productSerials){const label=r.number+' — '+(r.productName||'');const height=doc.font(FONT.REG).fontSize(7.5).heightOfString(label,{width:w})+4;if(y+height>bottomLimit(doc)){doc.addPage();y=header();}doc.font(FONT.REG).fontSize(7.5).fillColor('#3A4250').text(label,x,y,{width:w});y=doc.y+4;}
  }
  if (v.remarks) {
    if (y + 24 > bottomLimit(doc)) { doc.addPage(); y = header(); }
    doc.font(FONT.REG).fontSize(7).fillColor('#3A4250').text(`Remarks: ${v.remarks}`, x, y, { width: w });
  }
}

/** CGST Rule 48: the original for the recipient, the duplicate for the transporter, the triplicate for the supplier. */
export const DEFAULT_COPIES = ['ORIGINAL FOR RECIPIENT', 'DUPLICATE FOR TRANSPORTER', 'TRIPLICATE FOR SUPPLIER'];

/**
 * @param {object} lh    from companySettings.loadLetterhead()
 * @param {object} view  from workOrderBilling.invoiceView()
 * @param {object} opts  { copies: number } — how many of the plant's copies (Setup › Plant documents;
 *                       the three Rule 48 copies by default). Omitted: all of them, one after the other.
 */
export async function renderTaxInvoice(lh, view, { copies } = {}) {
  const labels = lh.settings.invoiceCopies?.length ? lh.settings.invoiceCopies : DEFAULT_COPIES;
  const n = copies == null || copies === '' || Number.isNaN(Number(copies)) ? labels.length : Math.min(Math.max(Number(copies), 1), labels.length);
  const doc = await createDocument(lh, { title: `Tax invoice ${view.number}` });
  for (let i = 0; i < n; i += 1) renderCopy(doc, lh, view, labels[i], i === 0);
  finalise(doc, lh, { documentNumber: view.number });
  return toBuffer(doc);
}

export default { renderTaxInvoice, dispatchRows, DEFAULT_COPIES };
