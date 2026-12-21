import {
  FONT, PALETTE, createDocument, drawHeader, finalise, toBuffer, contentWidth, bottomLimit,
  drawKeyValueGrid, drawTerms, drawNarrative, fmtMoney, fmtQty, amountInWords,
} from './letterhead.js';
import { placeholderValues } from './plantPlaceholders.js';
import {ruledRow,measuredHead} from './gridStyle.js';

/**
 * One layout for every commercial document that is "parties, lines, totals,
 * terms, signature": quotation, proforma, sales order, purchase order, RFQ.
 *
 * Each renderer (documentPdf.js, purchaseOrderPdf.js) maps its own document
 * onto a `spec` and calls renderCommercialDocument. The header, footer, logo,
 * accent and page numbers come from Company Settings via the letterhead kit —
 * so a change there reaches every one of these at once.
 *
 * The renderer never computes money. Totals are passed in exactly as the
 * document stored them, so the PDF cannot disagree with the record.
 *
 * spec = {
 *   title, number, subtitle, copyLabel,
 *   meta:    [[label, value], ...]                    — key/value grid
 *   parties: [{ heading, name, lines[], gstin, stateCode, contact }]  — 1 or 2
 *   lines:   [{ description, sku, hsn, qty, uom, rate, discountPct, taxRate, amount }]
 *   totals:  [[label, amount], ...]                   — above the grand total
 *   grandTotal, currency,
 *   terms:   { title, clauses: [{ heading, text }] }
 *   notes:   string
 *   bank:    { accountName, bankName, branch, accountNumber, ifsc, swift }
 *   signatory: { forName, name, designation }
 *   watermark: string | null                          — e.g. 'DRAFT', 'NOT APPROVED'
 * }
 */

const COLS = [
  { key: 'sno', label: '#', w: 20, align: 'center' },
  { key: 'description', label: 'Description', w: null, align: 'left' },
  { key: 'hsn', label: 'HSN/SAC', w: 50, align: 'center' },
  { key: 'qty', label: 'Qty', w: 44, align: 'right' },
  { key: 'uom', label: 'UOM', w: 34, align: 'center' },
  { key: 'rate', label: 'Rate', w: 66, align: 'right' },
  { key: 'disc', label: 'Disc%', w: 34, align: 'right' },
  { key: 'gst', label: 'GST%', w: 34, align: 'right' },
  { key: 'amount', label: 'Amount', w: 76, align: 'right' },
];

function layout(width,purchase=false,discounts=true,catalogues=false){
  const po = {
    description:{label:'Item description'}, gst:{label:'GST / Amount',w:68},
    amount:{label:'Total incl. GST',w:78}, qty:{label:'Qty / Unit',w:46}, rate:{label:'Unit rate',w:64},
    hsn:catalogues ? {label:'CAT No. / HSN',w:98,align:'left'} : {w:52}
  };
  const definitions=purchase ? COLS.filter(c=>c.key!=='uom' && (discounts || c.key!=='disc')).map(c=>({...c,...po[c.key]})) : COLS;
  const fixed=definitions.filter(c=>c.w).reduce((s,c)=>s+c.w,0);
  let x=0;
  return definitions.map(c=>{
    const w = c.w || width - fixed;
    const col = { ...c, w, x };
    x += w;
    return col;
  });
}

function tableHead(doc,lh,cols,x,y){return measuredHead(doc,x,y,cols,{pad:3,size:7.1});}

function party(doc, lh, x, y, w, p, purchase) {
  doc.font(FONT.BOLD).fontSize(7.4).fillColor(purchase ? "#087671" : lh.settings.accentColor)
    .text(String(p.heading || '').toUpperCase(), x + 6, y + 5, { width: w - 12, characterSpacing: 0.4 });
  doc.font(FONT.BOLD).fontSize(9.3).fillColor('#0E2557').text(p.name || '—', x + 6, doc.y + 2, { width: w - 12 });
  doc.font(FONT.REG).fontSize(8).fillColor('#3A4250');
  for (const l of p.lines || []) if (l) doc.text(l, { width: w - 12 });
  const reg = [p.gstin && `GSTIN: ${p.gstin}`, p.stateCode && `State code: ${p.stateCode}`].filter(Boolean).join('   ');
  if (reg) doc.font(FONT.BOLD).fontSize(7.5).fillColor('#0E2557').text(reg, { width: w - 12 });
  if (p.contact) doc.font(FONT.REG).fontSize(7.2).fillColor('#3A4250').text(p.contact, { width: w - 12 });
  return doc.y + 5;
}

function watermark(doc, text, purchase) {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i += 1) {
    doc.switchToPage(i);
    const { width, height } = doc.page;
    const savedBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.save()
      .rotate(-35, { origin: [width / 2, height / 2] })
      .font(FONT.BOLD).fontSize(purchase ? 48 : 68).fillColor('#DC2626').opacity(purchase ? 0.065 : 0.08)
      .text(text, 0, height / 2 - 40, { width, align: 'center', lineBreak: false })
      .restore();
    doc.opacity(1);
    doc.page.margins.bottom = savedBottom;
  }
}

export function wordsFor(amount, currency = 'INR') {
  if (!currency || currency === 'INR') return amountInWords(amount);
  const n = Math.round((Number(amount) || 0) * 100) / 100;
  return `${currency} ${n.toLocaleString('en-US', { minimumFractionDigits: 2 })} only`;
}

export async function renderCommercialDocument(lh, spec) {
  const compactPurchase=Boolean(spec.purchaseLayout);
  const doc=await createDocument(lh,{title:`${spec.title} ${spec.number||''}`.trim(),compactPurchase});
  const x = doc.page.margins.left;
  const w = contentWidth(doc);
  const money = (n) => (spec.currency && spec.currency !== 'INR'
    ? `${spec.currency} ${fmtMoney(n, { symbol: false })}`
    : fmtMoney(n));
  let firstHeaderEnd;
  const header = () => {
    const end = drawHeader(doc, lh, {title:spec.title, subtitle:spec.number, copyLabel:spec.copyLabel, compactPurchase});
    firstHeaderEnd ??= end;
    return end;
  };

  let y = header();

  /* Meta */
  if(spec.meta?.length&&!spec.purchaseLayout)y=drawKeyValueGrid(doc,x,y,w,spec.meta,{columns:3,onNewPage:header})+6;

  /* Parties */
  const parties = (spec.parties || []).filter(Boolean);
  if (parties.length) {
    const pw = w / parties.length;
    const top = y;
    const bottoms = parties.map((p, i) => party(doc, lh, x + i * pw, top, pw, p,compactPurchase));
    const bottom = Math.max(...bottoms);
    if (compactPurchase) {
      for (let i=1;i<parties.length;i++) doc.save().moveTo(x+i*pw,top+4).lineTo(x+i*pw,bottom-4).lineWidth(.6).strokeColor(PALETTE.line).stroke().restore();
    } else parties.forEach((_, i) => doc.save().rect(x + i * pw, top, pw, bottom - top).lineWidth(0.5).strokeColor('#E3E8EF').stroke().restore());
    y=bottom+(compactPurchase?5:8);
  }

  if(compactPurchase&&spec.meta?.length)y=drawKeyValueGrid(doc,x,y,w,spec.meta,{columns:spec.meta.length<=4?spec.meta.length:3,onNewPage:header,compactPurchase:true})+6;

  /* The plant's opening letter, when it is ticked for this document (Setup › Plant documents › Document text). */
  y = drawNarrative(doc, lh, spec.narrative?.opening, y, { onNewPage: header });

  /* Lines */
  const catalogues=compactPurchase && (spec.lines||[]).some(l=>l.catalogueNo);
  const cols=layout(w,compactPurchase,(spec.lines||[]).some(l=>Number(l.discountPct)),catalogues);
  if(y+55>bottomLimit(doc)){doc.addPage();y=header();}
  y=tableHead(doc,lh,cols,x,y);
  let previousLot = '';
  const hasLots = compactPurchase && (spec.lines || []).some(l => l.lotHeading);
  // These columns have a fixed font, width and line gap for this document.
  // Repeated quantities, tax cells and rates need measuring only once.
  const columns = cols.filter(c => c.key !== 'description');
  const heights = new Map(columns.map(c => [c.key, new Map()]));
  function cellHeight(column, value) {
    const known = heights.get(column.key);
    if (known.has(value)) return known.get(value);
    const height = doc.font(FONT.REG).fontSize(7.6).heightOfString(value, { width: column.w - 6, lineGap: 1 });
    if (compactPurchase && known.size < 256) known.set(value, height);
    return height;
  }
  // Drawing many rows is synchronous. Give ready sockets and timers a turn
  // between short slices without changing pagination or sharing a PDFKit doc.
  let resumeAt = performance.now() + 12;
  for (const [idx, l] of (spec.lines || []).entries()) {
    if (idx && performance.now() >= resumeAt) {
      await new Promise(resolve => setImmediate(resolve));
      resumeAt = performance.now() + 12;
    }
    const descW=cols[1].w-6;
    const extra=compactPurchase ? [l.detail,l.sku].filter(Boolean).join('   ·   ') : [l.sku,l.detail].filter(Boolean).join(' · ');
    const cells={
      sno:String(idx+1),hsn:l.hsn||'—',qty:fmtQty(l.qty),uom:l.uom||'—',
      rate:fmtMoney(l.rate,{symbol:false}),disc:l.discountPct?fmtQty(l.discountPct):'—',
      gst:l.taxRate!=null?fmtQty(l.taxRate)+(spec.purchaseLayout&&l.taxAmount!=null?`%\n${fmtMoney(l.taxAmount,{symbol:false})}`:''):'—',
      amount:fmtMoney(l.amount,{symbol:false})
    };
    if (compactPurchase) {
      cells.qty += '\n' + cells.uom;
      if (catalogues) cells.hsn = (l.catalogueNo || '—') + '\n' + cells.hsn;
    }
    const descH=doc.font(FONT.BOLD).fontSize(8).heightOfString(l.description||'—',{width:descW,lineGap:1});
    const extraH=extra?doc.font(FONT.REG).fontSize(6.9).heightOfString(extra,{width:descW,lineGap:1}):0;
    const otherH = Math.max(...columns.map(c => cellHeight(c, cells[c.key] || '—')));
    const rowH=Math.max(23,descH+extraH+10,otherH+10);
    // A section is a full-width printed heading, not an order line. Keep it
    // with the next item and repeat it when a lot continues onto a new page.
    const lot = hasLots ? String(l.lotHeading || 'Ungrouped items').trim() : '';
    const changed = hasLots && lot !== previousLot;
    const headingH = lot ? Math.max(19, doc.font(FONT.BOLD).fontSize(8).heightOfString(lot,{width:w-12,lineGap:1})+8) : 0;
    let newPage = false;
    if(y+rowH+(changed?headingH:0)>bottomLimit(doc)-8){doc.addPage();y=header();y=tableHead(doc,lh,cols,x,y);newPage=true;}
    if(lot && (changed || newPage)){
      doc.save().rect(x,y,w,headingH).fill('#EEF2F7').restore();
      doc.font(FONT.BOLD).fontSize(8).fillColor(PALETTE.navy).text(lot,x+6,y+4,{width:w-12,lineGap:1});
      y+=headingH;
    }
    previousLot=lot;
    if (compactPurchase) {
      doc.save();
      if (idx%2) doc.rect(x,y,w,rowH).fill('#F5F8FB');
      doc.moveTo(x,y+rowH).lineTo(x+w,y+rowH).strokeColor('#DBE3EC').lineWidth(.45).stroke().restore();
    } else ruledRow(doc,x,y,w,rowH,cols,{alternate:idx%2===1});
    for(const c of cols){
      if(c.key==='description'){
        doc.font(FONT.BOLD).fontSize(8).fillColor(PALETTE.navy).text(l.description||'—',x+c.x+3,y+5,{width:descW,lineGap:1});
        if(extra)doc.font(FONT.REG).fontSize(6.9).fillColor(compactPurchase && l.detail ? "#00695F" : PALETTE.muted).text(extra,x+c.x+3,doc.y,{width:descW,lineGap:1});
      } else if (catalogues && c.key==='hsn') {
        const opts={width:c.w-6,lineGap:1};
        doc.font(FONT.REG).fontSize(7.6).fillColor('#006962').text(l.catalogueNo||'—',x+c.x+3,y+5,opts);
        doc.fillColor(PALETTE.muted).text(l.hsn||'—',x+c.x+3,doc.y,opts);
      } else doc.font(FONT.REG).fontSize(7.6).fillColor(PALETTE.text).text(cells[c.key],x+c.x+3,y+5,{width:c.w-6,align:c.align,lineGap:1});
    }
    y += rowH;
  }

  if(spec.unitNote){const h=doc.font(FONT.REG).fontSize(7.5).heightOfString(spec.unitNote,{width:w});if(y+h+10>bottomLimit(doc)){doc.addPage();y=header();}doc.fillColor(PALETTE.text).text(spec.unitNote,x,y+5,{width:w});y=doc.y+5;}
  /* Totals + words */
  const rows = (spec.totals || []).filter(([, v]) => Number(v));
  const tw=235;
  const wordsHeight=doc.font(FONT.BOLD).fontSize(8).heightOfString(wordsFor(spec.grandTotal,spec.currency),{width:w-tw-16});
  const totalNeed=compactPurchase?Math.max(30+wordsHeight,rows.length*15+32+(spec.afterTotal?.length||0)*16):rows.length*15+72+(spec.afterTotal?.length||0)*16;
  if(y+totalNeed>bottomLimit(doc)){doc.addPage();y=header();}
  const tx = x + w - tw;
  y += 6;
  const wordsTop = y;
  for (const [label, amount] of rows) {
    doc.font(FONT.REG).fontSize(7.8).fillColor('#3A4250').text(label, tx, y, { width: 120 });
    doc.text(money(amount),tx+120,y,{width:tw-120,align:'right'});
    doc.save().moveTo(tx,y+13).lineTo(tx+tw,y+13).lineWidth(.4).strokeColor(PALETTE.line).stroke().restore();
    y+=15;
  }
  if (compactPurchase) doc.save().roundedRect(tx,y,tw,20,4).fill(PALETTE.navy).restore();
  else doc.save().rect(tx, y, tw, 20).fill(lh.settings.accentColor).restore();
  if (!compactPurchase) doc.save().rect(tx, y, 3, 20).fill(PALETTE.orange).restore();
  doc.font(FONT.BOLD).fontSize(9).fillColor('#FFFFFF').text('Grand total', tx + 6, y + 5.5, { width: 100 });
  doc.text(money(spec.grandTotal), tx + 100, y + 5.5, { width: tw - 106, align: 'right' });
  y += 26;
  /* Optional lines after the total — a proforma's advance payable now, what is received, what is left. */
  for (const [label, amount, strong] of (spec.afterTotal || []).filter(([, v]) => v != null)) {
    doc.font(strong ? FONT.BOLD : FONT.REG).fontSize(strong ? 8.6 : 7.8).fillColor(strong ? '#0E2557' : '#3A4250').text(label, tx, y, { width: 130 });
    doc.text(money(amount), tx + 120, y, { width: tw - 120, align: 'right' });
    y += strong ? 15 : 13;
  }
  if (spec.afterTotal?.length) y += 4;
  doc.font(FONT.REG).fontSize(6.5).fillColor('#8A93A3').text('AMOUNT IN WORDS', x, wordsTop, { width: w - tw - 16 });
  doc.font(FONT.BOLD).fontSize(8).fillColor('#0E2557').text(wordsFor(spec.grandTotal, spec.currency), x, doc.y + 1, { width: w - tw - 16 });
  y = Math.max(y, doc.y + 8);

  /* Notes */
  if (spec.notes) {
    const h = doc.font(FONT.REG).fontSize(7.4).heightOfString(spec.notes, { width: w });
    if (y + h + 14 > bottomLimit(doc)) { doc.addPage(); y = header(); }
    doc.font(FONT.BOLD).fontSize(8).fillColor(lh.settings.accentColor).text('Notes', x, y, { width: w });
    doc.font(FONT.REG).fontSize(7.4).fillColor('#3A4250').text(spec.notes, x, doc.y + 2, { width: w });
    y = doc.y + 8;
  }

  /* Measure the signature band using the actual names and designation. No fixed
     94pt empty box for a short PO, and no signature overlapping the footer. */
  const sig=spec.signatory||{};
  const bw=w*.55,sw=w-bw,b=spec.bank;
  const signText=`For ${sig.forName||lh.company.legalName}`;
  const signName=sig.name||lh.company.signatoryName||(compactPurchase && sig.designation ? '' : 'Authorised signatory');
  const signDesignation=sig.designation||lh.company.signatoryDesignation||'Authorised signatory';
  const imageAllowed=!spec.watermark&&lh.settings.showSignature!==false&&lh.signature;
  const signHeadH=doc.font(FONT.BOLD).fontSize(7.8).heightOfString(signText,{width:sw-12,align:'right'});
  const signNameH=doc.font(FONT.BOLD).fontSize(7.4).heightOfString(signName,{width:sw-12,align:'right'});
  const signDesignationH=doc.font(FONT.REG).fontSize(6.8).heightOfString(signDesignation,{width:sw-12,align:'right'});
  const ackH=doc.font(FONT.BOLD).fontSize(8).heightOfString('Supplier acknowledgement',{width:bw-16})+doc.font(FONT.REG).fontSize(7.6).heightOfString('Accepted as per the order and its terms.',{width:bw-16});
  const bandH=compactPurchase&&!b?Math.max(62,Math.ceil(12+signHeadH+(imageAllowed?27:12)+signNameH+signDesignationH+4),Math.ceil(ackH+38)):compactPurchase?94:80;
  const reserveAfter=compactPurchase&&!spec.narrative?.about&&!spec.narrative?.closing?bandH+4:0;
  /* Terms */
  y=drawTerms(doc,lh,spec.terms,y,{onNewPage:header,values:placeholderValues(lh,{number:spec.number,date:spec.date,validUntil:spec.validUntil}),compactPurchase,reserveAfter,freshPageTop:firstHeaderEnd+32});

  /* About the company, then the closing, just above the signature. */
  y = drawNarrative(doc, lh, spec.narrative?.about, y, { onNewPage: header });
  y = drawNarrative(doc, lh, spec.narrative?.closing, y, { onNewPage: header });

  /* Bank + signature band */
  if(y+bandH+2>bottomLimit(doc)){doc.addPage();y=header();}
  const top=y;
  if (b && (b.accountNumber || b.bankName)) {
    doc.font(FONT.BOLD).fontSize(6.8).fillColor(lh.settings.accentColor).text('BANK DETAILS', x + 6, y + 5, { width: bw - 12, characterSpacing: 0.4 });
    [
      ['Account name', b.accountName], ['Bank / branch', [b.bankName, b.branch].filter(Boolean).join(', ')],
      ['Account no.', b.accountNumber], ['IFSC', b.ifsc], ['SWIFT', b.swift],
    ].forEach(([k, v]) => {
      if (!v) return;
      doc.font(FONT.REG).fontSize(7.4).fillColor('#8A93A3').text(`${k}: `, x + 6, doc.y + 1, { continued: true, width: bw - 12 });
      doc.font(FONT.BOLD).fillColor('#0E2557').text(v);
    });
  }
  if(spec.purchaseLayout&&!b){
    doc.font(FONT.BOLD).fontSize(8).fillColor(PALETTE.navy).text('Supplier acknowledgement',x+8,top+7,{width:bw-16});
    doc.font(FONT.REG).fontSize(7.6).fillColor(PALETTE.text).text('Accepted as per the order and its terms.',x+8,doc.y+3,{width:bw-16});
    doc.save().moveTo(x+8,top+bandH-24).lineTo(x+bw-8,top+bandH-24).lineWidth(.5).strokeColor(PALETTE.muted).stroke().restore();
    doc.font(FONT.REG).fontSize(7).text('Name / signature / date',x+8,top+bandH-20,{width:bw-16});
  }
  const sx = x + bw;
  doc.font(FONT.BOLD).fontSize(7.8).fillColor('#0E2557').text(signText,sx+6,top+5,{width:sw-12,align:'right'});
  const nameY=compactPurchase&&!b?top+bandH-5-signNameH-signDesignationH:top+bandH-22;
  if(imageAllowed){
    const imgY=compactPurchase&&!b?top+5+signHeadH+2:top+20;
    try{doc.image(lh.signature,sx+sw-116,imgY,{fit:[110,compactPurchase&&!b?24:36]});}catch{}
  }
  doc.font(FONT.BOLD).fontSize(7.4).fillColor('#0E2557')
    .text(signName,sx+6,nameY,{width:sw-12,align:'right'});
  doc.font(FONT.REG).fontSize(6.8).fillColor('#8A93A3')
    .text(signDesignation,sx+6,doc.y,{width:sw-12,align:'right'});
  const bottom=Math.max(doc.y+5,top+bandH);
  doc.save().rect(x, top, bw, bottom - top).rect(sx, top, sw, bottom - top).lineWidth(0.5).strokeColor('#E3E8EF').stroke().restore();

  if (spec.watermark) watermark(doc, spec.watermark, compactPurchase);
  finalise(doc, lh, { documentNumber: spec.number });

  const pages = doc.bufferedPageRange().count; // read before end() flushes the page buffer
  const buf = await toBuffer(doc);
  /* Callers that store a page count read it off the buffer; callers that
     only want bytes never notice it is there. */
  Object.defineProperty(buf, 'pageCount', { value: pages, enumerable: false });
  return buf;
}

export default { renderCommercialDocument, wordsFor };

