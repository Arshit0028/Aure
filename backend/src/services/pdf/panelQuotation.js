import { drawWatermark, watermarkLogo } from './letterhead.js';
import {brandAsset,isNemr} from './officialBrand.js';
import { PALETTE, kit } from './nemrQuotation.js';
import { computeSheet, normalizeSheet } from '../costSheet/engine.js';

/**
 * The HT / LT panel quotation (round 100) — the Q26566 layout in the plant's own letterhead.
 *
 *   Cover            QUOTATION · subject · up to three product photographs with captions ·
 *                    quotation details beside the offer snapshot · enclosures
 *   Offer summary    S.No · description · qty · UOM · rate each · gross; taxes, grand total, in
 *                    words; then the general terms and the account details (the commercial
 *                    offer — always printed)
 *   Bill of material one per panel line: feeder description and rating, then A Enclosure,
 *                    B Busbar and the sheet's item groups — S.No · item description · qty · UOM ·
 *                    make. Quantities are the cost sheet's own (per unit × group count × sections),
 *                    worked out with the costing engine, so the BOM and the price agree.
 *   Technical        product specifications of the lines that are not panels (a transformer)
 *   Annexures        attached Excel sheets drawn here; attached PDFs merged in after
 *
 * Pure renderer, like nemrQuotation.js: handed a prepared view (documentPdf.quotationView) and
 * the pages chosen in the download dialog.
 */

const { F, M, HEADER_H, FOOTER_H, registerFonts, header, footer, hairline, label, pageTitle, sectionHeading, para, limit, cur, has, fmtDay, titleCase, sectionStart, quotationFooterHeight } = kit;
const BAND = '#EAF1F8';
const RULE = '#C9D3E0';
const qtyText = (n) => Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 3 });
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/* -------------------------------------------------------------------------- *
 * A bordered table that breaks across pages and repeats its header
 * -------------------------------------------------------------------------- */

function gridTable(doc,startY,cols,{headRow,rows,size=8,tailHeight=0}) {
  const W = doc.page.width;
  let cx = M;
  const fixed = cols.reduce((t, c) => t + (c.w || 0), 0);
  for (const c of cols) { c.w = c.w || W - 2 * M - fixed; c.x = cx; cx += c.w; }
  let y = startY;
  const cellH = (row, font, fs) => Math.max(16, ...cols.map((c, i) => {
    const t = row.cells?.[i];
    if (t == null || t === '') return 0;
    return doc.font(font).fontSize(fs).heightOfString(String(t), { width: c.w - 8, lineGap: 1 }) + 7;
  }));
  const drawRow=(row,last=false)=>{
    const isHead = row === headRow;
    const font = isHead || row.band ? F.TB : F.T;
    const fs = isHead ? size - 0.4 : size;
    if (row.band) {
      /* A section heading row: letter + title across the table. */
      const h = Math.max(17, doc.font(F.TB).fontSize(size + 0.4).heightOfString(row.band, { width: W - 2 * M - cols[0].w - 8 }) + 7);
      if (y + h > limit(doc)) { doc.addPage(); y = HEADER_H + 24; drawRow(headRow); }
      doc.save().rect(M, y, W - 2 * M, h).fill(BAND).restore();
      doc.save().rect(M, y, W - 2 * M, h).lineWidth(0.5).strokeColor(RULE).stroke().restore();
      doc.font(F.TB).fontSize(size + 0.4).fillColor(PALETTE.navy).text(row.letter || '', cols[0].x, y + 4, { width: cols[0].w, align: 'center', lineBreak: false });
      doc.font(F.TB).fontSize(size + 0.4).fillColor(PALETTE.navy).text(row.band, cols[1].x + 4, y + 4, { width: W - 2 * M - cols[0].w - 8 });
      y += h;
      return;
    }
    const h = cellH(row, font, fs);
    const fresh=limit(doc)-HEADER_H-24-cellH(headRow,F.TB,size-.4);
    if(y+h>limit(doc)||(last&&h+tailHeight<=fresh&&y+h+tailHeight>limit(doc))){doc.addPage();y=HEADER_H+24;if(!isHead)drawRow(headRow);}
    if (isHead) doc.save().rect(M, y, W - 2 * M, h).fill(PALETTE.navy).restore();
    cols.forEach((c, i) => {
      doc.save().rect(c.x, y, c.w, h).lineWidth(0.5).strokeColor(RULE).stroke().restore();
      const t = row.cells?.[i];
      if (t == null || t === '') return;
      doc.font(row.strong && i > 0 ? F.TB : font).fontSize(fs).fillColor(isHead ? '#FFFFFF' : row.muted ? PALETTE.muted : PALETTE.ink)
        .text(String(t), c.x + 4, y + 4, { width: c.w - 8, align: isHead ? (c.align === 'right' ? 'right' : c.align || 'left') : c.align || 'left', lineGap: 1 });
    });
    y += h;
  };
  drawRow(headRow);
  rows.forEach((r,i)=>drawRow(r,i===rows.length-1));
  doc.y=y;
  return y;
}

/* -------------------------------------------------------------------------- *
 * Cover
 * -------------------------------------------------------------------------- */

function cover(doc, v, enclosures) {
  doc.addPage();
  const W = doc.page.width;
  let y = HEADER_H + 22;
  doc.font(F.HB).fontSize(24).fillColor(PALETTE.navy).text(titleCase(v.title).toUpperCase(), M, y, { width: W - 2 * M, align: 'center', characterSpacing: 1.5 });
  y = doc.y + 2;
  hairline(doc, W / 2 - 90, y, W / 2 + 90, PALETTE.orange, 1.6);
  y += 10;
  const subject = has(v.cover.subject) ? v.cover.subject : v.lines.map((l) => l.title).filter(Boolean).slice(0, 3).join('\nand\n');
  if (has(subject)) {
    doc.font(F.H).fontSize(11.5).fillColor(PALETTE.orange).text(subject, M + 30, y, { width: W - 2 * M - 60, align: 'center', lineGap: 2 });
    y = doc.y + 14;
  }

  /* Product photographs, as many as there are (up to three), each with its caption. */
  const imgs = (v.images || []).slice(0, 3);
  if (imgs.length) {
    const gap = 14;
    const bw = (W - 2 * M - gap * (imgs.length - 1)) / imgs.length;
    const bh = imgs.length === 1 ? 170 : 150;
    imgs.forEach((im, i) => {
      const x = M + i * (bw + gap);
      try { doc.image(im.buffer, x + 6, y, { fit: [bw - 12, bh], align: 'center', valign: 'bottom' }); } catch { /* an unreadable image costs only itself */ }
      const capH = Math.max(26, doc.font(F.TB).fontSize(8.4).heightOfString(im.caption || '', { width: bw - 12 }) + 12);
      doc.save().rect(x, y + bh + 8, bw, capH).fill(BAND).restore();
      doc.font(F.TB).fontSize(8.4).fillColor(PALETTE.navy).text(im.caption || '', x + 6, y + bh + 14, { width: bw - 12, align: 'center' });
    });
    y += bh + 8 + 40;
  }

  /* Quotation details | Offer snapshot */
  const cw = (W - 2 * M - 16) / 2;
  const block = (x, heading, pairs) => {
    doc.save().rect(x, y, cw, 18).fill(BAND).restore();
    doc.font(F.H).fontSize(8.6).fillColor(PALETTE.navy).text(heading, x, y + 5, { width: cw, align: 'center', lineBreak: false });
    let py = y + 24;
    for (const [k, val] of pairs) {
      if (!has(val)) continue;
      const vh = doc.font(F.T).fontSize(8.2).heightOfString(String(val), { width: cw * 0.56 });
      doc.font(F.TB).fontSize(8.2).fillColor(PALETTE.navy).text(k, x + 2, py, { width: cw * 0.42 - 4 });
      doc.font(F.T).fontSize(8.2).fillColor(PALETTE.ink).text(String(val), x + cw * 0.44, py, { width: cw * 0.56 });
      py += Math.max(13, vh + 4);
    }
    return py;
  };
  const leftEnd = block(M, 'QUOTATION DETAILS', [
    ['Quotation number', v.number], ['Date', fmtDay(v.date)], ['Valid till', fmtDay(v.validUntil)],
    ['Client', v.customer.name], ['Kind attention', v.customer.attention], ['Address', v.customer.address],
  ]);
  const snap = v.cover.snapshot?.length
    ? v.cover.snapshot.map((r) => [r.label, r.value])
    : v.lines.slice(0, 6).map((l) => [l.title, l.qtyText]);
  const rightEnd = block(M + cw + 16, 'OFFER SNAPSHOT', snap);
  y = Math.max(leftEnd, rightEnd) + 10;

  const intro = [
    'Thank you for your valuable enquiry.',
    'With reference to your enquiry, we are pleased to enclose our techno-commercial offer for your kind consideration. Please find the following enclosed for your reference:',
  ];
  for (const p of intro) {
    if (y + 30 > limit(doc)) { doc.addPage(); y = HEADER_H + 24; }
    y = para(doc, p, y, { size: 8.8 });
  }
  if (enclosures.length) {
    if(y+45>limit(doc)){doc.addPage();y=HEADER_H+10;}
    doc.save().rect(M, y, W - 2 * M, 18).fill(BAND).restore();
    doc.font(F.H).fontSize(8.6).fillColor(PALETTE.navy).text('ENCLOSURES', M + 8, y + 5, { lineBreak: false });
    y += 24;
    enclosures.forEach((t,i)=>{
      const h=doc.font(F.T).fontSize(8.8).heightOfString(`${i+1}.  ${t}`,{width:W-2*M-16})+4;
      if(y+h>limit(doc)){doc.addPage();y=HEADER_H+10;}
      doc.font(F.T).fontSize(8.8).fillColor(PALETTE.ink).text(`${i + 1}.  ${t}`, M + 8, y, { width: W - 2 * M - 16 });
      y=doc.y+4;
    });
  }
  doc.y=y;
}

/* -------------------------------------------------------------------------- *
 * Offer summary — the commercial offer, terms and account details
 * -------------------------------------------------------------------------- */

function summary(doc,v,{withTerms}){
  const startY=sectionStart(doc,150);
  const W=doc.page.width;
  let y=pageTitle(doc,'Offer summary',{eyebrow:'Commercial offer',size:15,startY});
  const cols = [
    { label: 'S.No', w: 34, align: 'center' },
    { label: 'Description', w: null },
    { label: 'Qty', w: 40, align: 'right' },
    { label: 'UOM', w: 42, align: 'center' },
    { label: 'Rate each', w: 82, align: 'right' },
    { label: 'Gross', w: 90, align: 'right' },
  ];
  const headRow = { cells: cols.map((c) => c.label) };
  const rows = v.lines.map((l, i) => ({
    cells: [String(i + 1), [l.summaryText, l.detail].filter(has).join('\n'), qtyText(l.qty), l.uom || 'Nos', cur(v, l.rate), cur(v, l.amount)],
  }));
  /* Totals beneath the Gross column. */
  const t = v.totals;
  const tot = [['Taxable value', cur(v, t.taxable)]];
  if (t.igst > 0) tot.push(['IGST', cur(v, t.igst)]);
  else if (t.cgst > 0 || t.sgst > 0) tot.push(['CGST', cur(v, t.cgst)], ['SGST', cur(v, t.sgst)]);
  else tot.push(['GST', 'Extra as applicable']);
  if (t.freight) tot.push(['Freight', cur(v, t.freight)]);
  if (t.roundOff) tot.push(['Round off', cur(v, t.roundOff)]);
  const tw=214;
  const tx=W-M-tw;
  const wordsH=t.amountInWords?doc.font(F.TB).fontSize(8.4).heightOfString('In words: '+t.amountInWords,{width:W-2*M-16})+24:0;
  y=gridTable(doc,y,cols,{headRow,rows,size:8.2,tailHeight:tot.length*16+30+wordsH});
  if(y+tot.length*16+60>limit(doc)){doc.addPage();y=pageTitle(doc,'Offer summary (continued)',{size:13,startY:HEADER_H+10});}
  for (const [k, val] of tot) {
    doc.save().rect(tx, y, tw, 16).lineWidth(0.5).strokeColor(RULE).stroke().restore();
    doc.font(F.T).fontSize(8.2).fillColor(PALETTE.muted).text(k, tx + 6, y + 4, { width: tw - 110, lineBreak: false });
    doc.font(F.T).fontSize(8.2).fillColor(PALETTE.ink).text(val, tx + tw - 104, y + 4, { width: 98, align: 'right', lineBreak: false });
    y += 16;
  }
  doc.save().rect(M, y, W - 2 * M, 20).fill(BAND).restore();
  doc.save().rect(M, y, W - 2 * M, 20).lineWidth(0.6).strokeColor(RULE).stroke().restore();
  doc.font(F.H).fontSize(9.4).fillColor(PALETTE.navy).text('Grand total', M + 8, y + 5.5, { lineBreak: false });
  doc.font(F.H).fontSize(10.5).fillColor(PALETTE.navy).text(cur(v, t.grand), tx, y + 4.5, { width: tw - 6, align: 'right', lineBreak: false });
  y += 26;
  if (t.amountInWords) {
    const h = doc.font(F.TB).fontSize(8.4).heightOfString(`In words: ${t.amountInWords}`, { width: W - 2 * M - 16 }) + 10;
    doc.save().rect(M, y, W - 2 * M, h).lineWidth(0.6).strokeColor(RULE).stroke().restore();
    doc.font(F.TB).fontSize(8.4).fillColor(PALETTE.ink).text(`In words: ${t.amountInWords}`, M + 8, y + 5, { width: W - 2 * M - 16 });
    y += h + 14;
  }

  /* General terms: "Heading :" then the clause, as the sales team writes them. */
  const block = (heading, body) => {
    const hh = has(heading) ? doc.font(F.TB).fontSize(8.6).heightOfString(`${heading} :`, { width: W - 2 * M }) + 1 : 0;
    const bh = doc.font(F.T).fontSize(8.4).heightOfString(body, { width: W - 2 * M, lineGap: 1.6 });
    if (y + hh + Math.min(bh, 40) > limit(doc)) { doc.addPage(); y = HEADER_H + 24; }
    if (hh) { doc.font(F.TB).fontSize(8.6).fillColor(PALETTE.navy).text(`${heading} :`, M, y, { width: W - 2 * M }); y = doc.y + 1; }
    doc.font(F.T).fontSize(8.4).fillColor(PALETTE.text).text(body, M, y, { width: W - 2 * M, lineGap: 1.6 });
    y = doc.y + 7;
  };
  if (withTerms && (v.terms.length || has(v.notes))) {
    if (y + 40 > limit(doc)) { doc.addPage(); y = HEADER_H + 24; }
    y = sectionHeading(doc, `General terms & conditions${v.termsRef ? `  ·  ${v.termsRef}` : ''}`, y);
    for (const term of v.terms) block(term.heading, term.text);
    if (has(v.notes)) block('Special notes', v.notes);
  }
  if (v.bank) {
    const b = v.bank;
    const body = [
      b.accountName && `Account name: ${b.accountName}`,
      [b.bankName && `Bank: ${b.bankName}`, b.branch && `Branch: ${b.branch}`].filter(Boolean).join(', '),
      [b.accountNumber && `Account no.: ${b.accountNumber}`, b.ifsc && `IFSC: ${b.ifsc}`, b.swift && `SWIFT: ${b.swift}`].filter(Boolean).join(', '),
    ].filter(Boolean).join('\n');
    if (has(body)) block('Account details', body);
  }

  /* Signatory */
  y += 14;
  if (y + 90 > limit(doc)) { doc.addPage(); y = HEADER_H + 30; }
  doc.font(F.HM).fontSize(8.6).fillColor(PALETTE.navy).text(`For ${v.company.name}`, M, y);
  y = doc.y + 8;
  if (v.signature) { try { doc.image(v.signature, M, y, { fit: [120, 38] }); } catch { /* ignore */ } y += 44; } else y += 26;
  hairline(doc, M, y, M + 180);
  doc.font(F.H).fontSize(10).fillColor(PALETTE.ink).text(v.rep.name || v.company.signatory || '', M, y + 8);
  if (v.rep.email || v.rep.phone) doc.font(F.T).fontSize(8).fillColor(PALETTE.muted).text([v.rep.email, v.rep.phone].filter(Boolean).join('  ·  '), M, doc.y + 1);
  doc.y+=5;
}

/* -------------------------------------------------------------------------- *
 * Bill of material — one per panel line
 * -------------------------------------------------------------------------- */

/** The printable sections of a panel sheet, with the cost sheet's own quantities. */
export function bomSections(panel) {
  const sheet = normalizeSheet(panel?.sheet || {});
  const res = computeSheet(sheet, { quantity: 1 });
  const out = [];
  const enc = sheet.enclosure;
  if (enc.include && (has(enc.description) || enc.sections.length)) {
    const size = [enc.height && `${enc.height} mm high`, enc.depth && `${enc.depth} mm deep`].filter(Boolean).join(', ');
    const desc = has(enc.description) ? enc.description : `Panel enclosure${size ? `, ${size}` : ''}, ${enc.sections.length} vertical section${enc.sections.length === 1 ? '' : 's'}`;
    out.push({ title: 'Enclosure', rows: [{ description: desc, qty: 1, uom: 'Set', make: enc.make }] });
  }
  if (sheet.busbars.include) {
    const rows = sheet.busbars.lines.map((b, i) => ({ description: res.busbars.lines[i]?.description || b.label, qty: b.qty, uom: 'Set', make: b.make })).filter((r) => r.qty > 0);
    if (rows.length) out.push({ title: 'Busbar', rows });
  }
  sheet.groups.forEach((g, gi) => {
    if (g.include === false) return;
    const rows = g.lines.map((l, li) => ({ description: l.description || l.itemKey, qty: res.groups[gi]?.lines[li]?.qty || 0, uom: l.uom, make: l.make }))
      .filter((r) => r.qty > 0 && has(r.description));
    if (rows.length) out.push({ title: g.title, rows });
  });
  return out.map((s, i) => ({ ...s, letter: LETTERS[i] || String(i + 1) }));
}

function bom(doc,v,p){
  const startY=sectionStart(doc,150);
  const W=doc.page.width;
  let y=pageTitle(doc,p.title||'Panel',{eyebrow:`Bill of material${p.lineNo?` · Item ${p.lineNo} of the offer`:''}`,size:15,startY});
  if (has(p.feederDescription) || has(p.feederRating)) {
    const rows = [['Feeder description', p.feederDescription], ['Feeder rating', p.feederRating]].filter(([, x]) => has(x));
    for (const [k, val] of rows) {
      doc.save().rect(M, y, 170, 17).fill(BAND).restore();
      doc.save().rect(M, y, W - 2 * M, 17).lineWidth(0.5).strokeColor(RULE).stroke().restore();
      doc.font(F.TB).fontSize(8.4).fillColor(PALETTE.navy).text(k.toUpperCase(), M + 6, y + 4.5, { width: 160, lineBreak: false, characterSpacing: 0.4 });
      doc.font(F.TB).fontSize(8.6).fillColor(PALETTE.ink).text(val, M + 178, y + 4.5, { width: W - 2 * M - 186, lineBreak: false });
      y += 17;
    }
    y += 10;
  }
  const cols = [
    { label: 'S.No', w: 34, align: 'center' },
    { label: 'Item description', w: null },
    { label: 'Qty', w: 44, align: 'right' },
    { label: 'UOM', w: 46, align: 'center' },
    { label: 'Make', w: 112, align: 'center' },
  ];
  const rows = [];
  for (const s of p.sections) {
    rows.push({ band: s.title, letter: s.letter });
    s.rows.forEach((r, i) => rows.push({ cells: [String(i + 1), r.description, qtyText(r.qty), r.uom || 'Nos', r.make || ''] }));
  }
  if (!rows.length) {
    doc.font(F.T).fontSize(9).fillColor(PALETTE.muted).text('This panel’s cost sheet has no counted lines yet.', M, y);
    return;
  }
  doc.y=gridTable(doc,y,cols,{headRow:{cells:cols.map(c=>c.label)},rows,size:8});
}

/* -------------------------------------------------------------------------- *
 * Technical (non-panel lines) and attached sheets
 * -------------------------------------------------------------------------- */

function technical(doc, v) {
  if (!v.technical.length) return;
  const startY=sectionStart(doc,110);
  const W=doc.page.width;
  let y=pageTitle(doc,'Technical specifications',{size:15,startY});
  for (const b of v.technical) {
    if (b.title) { if (y + 40 > limit(doc)) { doc.addPage(); y = HEADER_H + 24; } y = sectionHeading(doc, b.title, y); }
    if (has(b.text)) {
      const h = doc.font(F.T).fontSize(8.6).heightOfString(b.text, { width: W - 2 * M, lineGap: 2 });
      if (y + Math.min(h, 60) > limit(doc)) { doc.addPage(); y = HEADER_H + 24; }
      doc.font(F.T).fontSize(8.6).fillColor(PALETTE.text).text(b.text, M, y, { width: W - 2 * M, lineGap: 2 });
      y = doc.y + 8;
    }
    if (b.rows?.length) {
      const cols = [{ label: 'Parameter', w: 190 }, { label: 'Value', w: null }];
      y = gridTable(doc, y, cols, { headRow: { cells: ['Parameter', 'Value'] }, rows: b.rows.map(([k, val]) => ({ cells: [k, String(val)] })), size: 8.2 }) + 14;
    }
  }
  doc.y=y;
}

function sheetAnnexure(doc, v, a) {
  for (const sheet of a.sheets) {
    const startY=sectionStart(doc,120);
    const W=doc.page.width;
    const y=pageTitle(doc,a.title,{eyebrow:`Annexure${a.sheets.length>1?` · ${sheet.name}`:''}`,size:15,startY});
    const n = Math.max(1, ...sheet.rows.map((r) => r.length));
    const cols = Array.from({ length: n }, () => ({ w: (W - 2 * M) / n }));
    const [first, ...rest] = sheet.rows;
    gridTable(doc, y, cols, { headRow: { cells: (first || []).map((c) => String(c ?? '')) }, rows: rest.map((r) => ({ cells: r.map((c) => String(c ?? '')) })), size: n > 8 ? 6.4 : n > 5 ? 7.2 : 8 });
  }
}

/* -------------------------------------------------------------------------- *
 * Entry
 * -------------------------------------------------------------------------- */

/**
 * @param {object} view   documentPdf.quotationView() with format PANEL (panels, images, cover, bank)
 * @param {object} opts   insertPages: attached PDF pages merged in after (for "x / y");
 *                        include: the chosen page keys, null = all
 */
export async function renderPanelQuotation(view, { insertPages = 0, include = null } = {}) {
  const wants = (k) => !include || include.has(k);
  const { default: PDFDocument } = await import('pdfkit');
  const doc = new PDFDocument({
    size: 'A4',
    autoFirstPage: false,
    margins: { top: HEADER_H + 10, left: M, right: M, bottom: FOOTER_H + 14 },
    bufferPages: true,
    info: { Title: `Quotation ${view.number}`, Author: view.company.name, Subject: `Quotation for ${view.customer.name || ''}`, Creator: 'Aure ERP' },
  });
  registerFonts(doc);
  const markLogo=(isNemr(view.company.name)&&brandAsset('logo'))||await watermarkLogo(view.logo);
  let footerReserve;
  doc.on('pageAdded',()=>{footerReserve??=quotationFooterHeight(doc,view)+14;doc.page.margins.bottom=footerReserve;drawWatermark(doc,markLogo);header(doc,view);});

  const withTerms = wants('terms');
  const boms = view.panels.filter((p) => wants(p.key));
  const enclosures = [
    withTerms && (view.terms.length || has(view.notes)) ? 'Offer summary with general terms & conditions' : 'Offer summary',
    ...boms.map((p) => `Bill of material — ${p.title}`),
    ...(wants('technical') && view.technical.length ? ['Technical specifications'] : []),
    ...view.annexures.filter((a) => a.kind === 'sheet' || a.kind === 'pdf').map((a) => a.title),
  ];
  if (wants('cover')) cover(doc, view, enclosures);
  summary(doc, view, { withTerms });
  for (const p of boms) bom(doc, view, p);
  if (wants('technical')) technical(doc, view);
  for (const a of view.annexures.filter((x) => x.kind === 'sheet')) sheetAnnexure(doc, view, a);

  const range = doc.bufferedPageRange();
  const total = range.count + insertPages;
  for (let i = 0; i < range.count; i += 1) { doc.switchToPage(i); footer(doc, view, i + 1, total); }
  const buffer = await new Promise((resolve, reject) => {
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.end();
  });
  /* Attached PDFs go at the end: there is no closing page in this layout. */
  return { buffer, closingIndex: range.count, pages: range.count, total };
}

export default { renderPanelQuotation, bomSections };
