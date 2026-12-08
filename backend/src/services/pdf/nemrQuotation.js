import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveFonts, drawWatermark, watermarkLogo } from './letterhead.js';
import {brandAsset,officialHeader,correctTagline,isNemr,footerDetails,BRAND_TEAL} from './officialBrand.js';
import {cleanPrintText} from './printLayout.js';

/**
 * The NEMR quotation, as the sales team sends it.
 *
 *   1  Cover        header · QUOTATION · To / Sales representative · Greetings ·
 *                   Commercial summary (index of annexures)
 *   2  About        company profile and key capabilities
 *   3  Annexure A   Commercials — lines, taxes, grand total, signatory
 *   4  Annexure B   Terms & conditions — numbered table, special notes
 *   5  Annexure C   Technical / product specifications
 *      Annexure D… attached Excel sheets rendered here; attached PDFs are merged
 *                   in by annexureMerge.js at this point
 *   n  Closing      thanks and regards
 *
 * Every page carries the plant's header (logo, name, tagline, quotation ref,
 * GSTIN) and the footer (legal name, address, page x / y, quotation ref).
 *
 * Design: quiet and easy to read. One hairline under the header and over the
 * footer, no colour bars, no watermark, no decorative dashes. Navy for the
 * company's headings, one warm accent used once (the document number), grey
 * for labels. Tables are open — hairline rows, no filled header bands — and
 * the grand total is one clear line rather than a dark block. Amounts in ₹.
 *
 * Pure renderer: it is handed a prepared `view` and draws it. Empty sections
 * are left out rather than printed as "0" — the defect in the earlier
 * template, where an unset field printed a literal zero under Special Notes
 * and Technical Specifications.
 *
 * Fonts: Poppins (headings) and Lato (text), SIL Open Font Licence, shipped in
 * backend/assets/fonts. Falls back to the letterhead font if they are absent.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const FONT_DIR = path.resolve(here, '../../../assets/fonts');

export const PALETTE = {
  navy: '#0E2557', orange: '#F26522', green: '#6CB33F',
  ink: '#1F2937', text: '#374151', muted: '#6B7280', faint: '#9CA3AF',
  light: '#F7F9FC', line: '#E5E7EB',
};
const F = { H: 'q-head', HB: 'q-head-bold', HM: 'q-head-medium', T: 'q-text', TB: 'q-text-bold' };

function registerFonts(doc) {
  const fb = resolveFonts();
  const pick = (name, fallback) => {
    const p = path.join(FONT_DIR, name);
    return fs.existsSync(p) ? p : fallback;
  };
  doc.registerFont(F.H, pick('Poppins-SemiBold.ttf', fb.bold || 'Helvetica-Bold'));
  doc.registerFont(F.HB, pick('Poppins-Bold.ttf', fb.bold || 'Helvetica-Bold'));
  doc.registerFont(F.HM, pick('Poppins-Medium.ttf', fb.regular || 'Helvetica'));
  doc.registerFont(F.T, pick('Lato-Regular.ttf', fb.regular || 'Helvetica'));
  doc.registerFont(F.TB, pick('Lato-Bold.ttf', fb.bold || 'Helvetica-Bold'));
}

const M = 50; // side margin
const HEADER_H = 112;
const FOOTER_H = 70;
export const CLASSIC_LAYOUT_REVISION = 'nemr-classic-20';
function quotationFooterHeight(doc,v){
 const w=595.28-2*M;
 let h=doc.font(F.TB).fontSize(7.5).heightOfString(v.company.name||'',{width:w});
 for(const line of footerDetails(v.company,v.presentation||{}))h+=doc.font(F.T).fontSize(7).heightOfString(line,{width:w,lineGap:.6})+1;
 return Math.max(FOOTER_H,Math.ceil(h+38));
}
const inr = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = (n) => inr.format(Math.round((Number(n) || 0) * 100) / 100);
const has = (v) => v != null && String(v).trim() !== '' && String(v).trim() !== '0';
const sym = (v) => (v.currency === 'INR' ? '₹' : `${v.currency} `);
const cur = (v, n) => `${sym(v)}${money(n)}`;
const fmtDay = (d) => (d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '');

/* -------------------------------------------------------------------------- *
 * Page furniture
 * -------------------------------------------------------------------------- */

function hairline(doc, x1, y, x2, color = PALETTE.line, width = 0.6) {
  doc.save().moveTo(x1, y).lineTo(x2, y).lineWidth(width).strokeColor(color).stroke().restore();
}

/** Small grey capitals: the label above a value or a section. */
function label(doc, t, x, y, opts = {}) {
  doc.font(F.HM).fontSize(opts.size || 6.4).fillColor(opts.color || PALETTE.faint)
    .text(String(t).toUpperCase(), x, y, { characterSpacing: 1.2, lineBreak: false, ...opts });
}

function header(doc,v){
 const W=doc.page.width,w=W-2*M,top=20;
 const end=v.presentation?.showLogo===false?null:officialHeader(doc,v.company.name,M,top,w,67);
 if(end==null){
  let tx=M;
  if(v.presentation?.showLogo!==false&&v.logo){try{doc.image(v.logo,M,top,{fit:[48,48]});tx+=58;}catch{}}
  doc.font(F.H).fontSize(15).fillColor(PALETTE.navy).text(v.company.name,tx,top,{width:W-M-tx});
  doc.font(F.T).fontSize(8).fillColor(PALETTE.muted).text(correctTagline(v.company.tagline),tx,doc.y+2,{width:W-M-tx});
 }
 const y=HEADER_H-20;
 doc.font(F.TB).fontSize(8).fillColor(PALETTE.navy).text([v.refLabel,v.number].filter(Boolean).join('  ·  '),M,y,{width:w*.6});
 if(v.company.gstin)doc.font(F.T).fontSize(7).fillColor(PALETTE.muted).text('GSTIN '+v.company.gstin,M+w*.61,y,{width:w*.39,align:'right'});
 hairline(doc,M,HEADER_H-5,W-M,BRAND_TEAL,0.9);
 doc.x=M;doc.y=doc.page.margins.top;
}
function footer(doc,v,pageNo,total){
 const W=doc.page.width,w=W-2*M,y=doc.page.height-doc.page.margins.bottom+14;
 const saved=doc.page.margins.bottom;doc.page.margins.bottom=0;
 hairline(doc,M,y,W-M,BRAND_TEAL,.9);
 doc.font(F.TB).fontSize(7.5).fillColor(PALETTE.navy).text(v.company.name,M,y+6,{width:w});
 const lines=footerDetails(v.company,v.presentation||{});
 doc.font(F.T).fontSize(7).fillColor(PALETTE.muted);
 for(const line of lines)doc.text(line,M,doc.y+1,{width:w,lineGap:.6});
 const refY=Math.max(doc.y+4,y+37);
 doc.font(F.T).fontSize(6.8).fillColor(PALETTE.muted).text(v.refLabel+' '+v.number,M,refY,{width:w*.75,lineBreak:false});
 if(v.presentation?.showPageNumbers!==false)doc.font(F.TB).fontSize(7).fillColor(PALETTE.navy).text('Page '+pageNo+' / '+total,M+w*.76,refY,{width:w*.24,align:'right',lineBreak:false});
 doc.page.margins.bottom=saved;
}
/** Left-aligned page title: a grey eyebrow, then the title. */
function pageTitle(doc, title, { eyebrow, size = 18 } = {}) {
  const W = doc.page.width;
  let y = HEADER_H + 22;
  if (eyebrow) { label(doc, eyebrow, M, y, { color: PALETTE.orange, size: 6.8 }); y += 13; }
  doc.font(F.H).fontSize(size).fillColor(PALETTE.navy).text(title, M, y, { width: W - 2 * M });
  return doc.y + 16;
}

function sectionHeading(doc, t, y) {
  doc.font(F.H).fontSize(10.5).fillColor(PALETTE.navy).text(t, M, y);
  return doc.y + 7;
}

function para(doc, t, y, opts = {}) {
  doc.font(F.T).fontSize(opts.size || 9).fillColor(PALETTE.text)
    .text(cleanPrintText(t), M, y, { width: doc.page.width - 2 * M, lineGap: 3.4, ...opts });
  return doc.y + 8;
}

const limit=doc=>doc.page.height-doc.page.margins.bottom-4;
/* The document's own title reads as a word, not a shout ("QUOTATION" → "Quotation"); names and headings are left as written. */
const titleCase = (t) => { const s = String(t || ''); return s === s.toUpperCase() ? s.charAt(0) + s.slice(1).toLowerCase() : s; };

/* -------------------------------------------------------------------------- *
 * Pages
 * -------------------------------------------------------------------------- */

function cover(doc, v) {
  doc.addPage();
  const W = doc.page.width;
  let y = HEADER_H + 26;
  doc.font(F.H).fontSize(26).fillColor(PALETTE.navy).text(titleCase(v.title), M, y, { width: W - 2 * M });
  y = doc.y + 2;
  const sub = [v.number, v.date && `Dated ${fmtDay(v.date)}`, v.validUntil && `Valid till ${fmtDay(v.validUntil)}`].filter(Boolean).join('   ·   ');
  doc.font(F.T).fontSize(9).fillColor(PALETTE.muted).text(sub, M, y, { width: W - 2 * M });
  y = doc.y + 22;

  /* Prepared for / prepared by — two open columns between hairlines */
  const cw = (W - 2 * M - 30) / 2;
  hairline(doc, M, y, W - M);
  const top = y + 16;
  const block = (x, heading, name, sub2, pairs) => {
    label(doc, heading, x, top);
    doc.font(F.H).fontSize(12).fillColor(PALETTE.ink).text(name || '—', x, top + 12, { width: cw });
    let py = doc.y + 2;
    if (sub2) { doc.font(F.T).fontSize(8.2).fillColor(PALETTE.text).text(sub2, x, py, { width: cw, lineGap: 1.5 }); py = doc.y; }
    py += 8;
    for (const [k, val, strong] of pairs) {
      if (!has(val)) continue;
      doc.font(F.T).fontSize(7.8).fillColor(PALETTE.faint).text(k, x, py, { width: 74, lineBreak: false });
      doc.font(strong ? F.TB : F.T).fontSize(8).fillColor(strong ? PALETTE.navy : PALETTE.ink).text(String(val),x+76,py,{width:cw-76});
      py=Math.max(py+13,doc.y+3);
    }
    return py;
  };
  const leftEnd = block(M, 'Prepared for', v.customer.name, v.customer.address, [
    ['Attention', v.customer.attention], ['Email', v.customer.email], ['Phone', v.customer.phone], ['GSTIN', v.customer.gstin],
  ]);
  const rightEnd=block(M+cw+30,'Presented by',v.company.name,v.company.tagline,[['GSTIN',v.company.gstin],['Reference',v.number,true],['Date',fmtDay(v.date)],['Valid till',fmtDay(v.validUntil),true]]);
  y = Math.max(leftEnd, rightEnd) + 10;
  hairline(doc, M, y, W - M);
  y += 26;

  /* Greetings */
  if (v.content.greetingTitle || v.content.greeting?.length) {
    y = sectionHeading(doc, v.content.greetingTitle || 'Greetings', y);
    for (const p of v.content.greeting || []) y = para(doc, p, y);
    y += 8;
  }

  /* What is enclosed */
  y = sectionHeading(doc, 'Commercial summary', y);
  if (v.content.summary) y = para(doc, v.content.summary, y);
  y += 4;
  for (const a of v.annexures) {
    const rh = 22;
    if(y+rh>limit(doc)){doc.addPage();y=HEADER_H+24;}
    label(doc, `Annexure ${a.letter}`, M, y + 7, { color: PALETTE.muted, size: 6.6 });
    doc.font(F.T).fontSize(9).fillColor(PALETTE.ink).text(a.title, M + 92, y + 5.5, { width: W - 2 * M - 92, lineBreak: false });
    hairline(doc, M, y + rh, W - M);
    y += rh;
  }
}

function about(doc, v) {
  const c = v.content;
  if (!c.about?.length && !c.capabilities?.length) return false;
  doc.addPage();
  let y = pageTitle(doc, c.aboutTitle || 'About us', { size: 20 });
  for (const p of c.about || []) y = para(doc, p, y);
  if (c.capabilities?.length) {
    y += 10;
    y = sectionHeading(doc, (c.capabilitiesTitle || 'Key capabilities').replace(/:$/, ''), y);
    const W = doc.page.width;
    for (const raw of c.capabilities) {
      const cap=cleanPrintText(raw);if(!cap)continue;
      const h = doc.font(F.T).fontSize(9).heightOfString(cap, { width: W - 2 * M - 18 });
      if (y + h + 8 > limit(doc)) { doc.addPage(); y = HEADER_H + 24; }
      doc.save().circle(M + 3, y + 5.5, 1.8).fill(PALETTE.navy).restore();
      doc.font(F.T).fontSize(9).fillColor(PALETTE.text).text(cap, M + 16, y, { width: W - 2 * M - 18 });
      y = doc.y + 6;
    }
  }
  return true;
}

function commercials(doc, v, letter) {
  doc.addPage();
  const W = doc.page.width;
  let y = pageTitle(doc, 'Commercial offer', { eyebrow: `Annexure ${letter}`, size: 20 });
  const cols = [
    { k: 'sno', label: '#', w: 26, align: 'left' },
    { k: 'part', label: 'Particulars', w: null, align: 'left' },
    { k: 'qty', label: 'Qty', w: 60, align: 'right' },
    { k: 'rate', label: 'Unit rate', w: 96, align: 'right' },
    { k: 'amt', label: 'Taxable amount', w: 104, align: 'right' },
  ];
  const fixed = cols.reduce((sum, c) => sum + (c.w || 0), 0);
  let cx = M;
  for (const c of cols) { c.w = c.w || W - 2 * M - fixed; c.x = cx; cx += c.w; }

  const head = () => {
    for (const c of cols) label(doc, c.label, c.x + (c.align === 'right' ? 0 : 0), y, { width: c.w - (c.align === 'right' ? 0 : 8), align: c.align, size: 6.4 });
    y += 13;
    hairline(doc, M, y, W - M, PALETTE.navy, 0.8);
    y += 1;
  };
  head();

  v.lines.forEach((l, i) => {
    const pw = cols[1].w - 16;
    const titleH = doc.font(F.HM).fontSize(9.6).heightOfString(l.title || '—', { width: pw });
    const descH = has(l.description) ? doc.font(F.T).fontSize(7.8).heightOfString(l.description, { width: pw, lineGap: 1.6 }) + 3 : 0;
    const rh = Math.max(34, titleH + descH + 22);
    if (y + rh > limit(doc)) { doc.addPage(); y = HEADER_H + 24; head(); }
    const ty = y + 11;
    doc.font(F.T).fontSize(8.6).fillColor(PALETTE.faint).text(String(i + 1), cols[0].x, ty + 1, { width: cols[0].w, lineBreak: false });
    doc.font(F.HM).fontSize(9.6).fillColor(PALETTE.ink).text(l.title || '—', cols[1].x, ty, { width: pw });
    if (has(l.description)) doc.font(F.T).fontSize(7.8).fillColor(PALETTE.muted).text(l.description, cols[1].x, doc.y + 3, { width: pw, lineGap: 1.6 });
    doc.font(F.T).fontSize(8.8).fillColor(PALETTE.text).text(l.qtyText, cols[2].x, ty + 1, { width: cols[2].w, align: 'right', lineBreak: false });
    doc.text(cur(v, l.rate), cols[3].x, ty + 1, { width: cols[3].w, align: 'right', lineBreak: false });
    doc.font(F.TB).fillColor(PALETTE.ink).text(cur(v, l.amount), cols[4].x, ty + 1, { width: cols[4].w, align: 'right', lineBreak: false });
    y += rh;
    hairline(doc, M, y, W - M);
  });

  /* Totals: a quiet right-hand column, then one clear grand-total line */
  const tw = 250;
  const tx = W - M - tw;
  const rows = [['Taxable value', cur(v, v.totals.taxable)]];
  if (v.totals.igst > 0) rows.push(['IGST', cur(v, v.totals.igst)]);
  else if (v.totals.cgst > 0 || v.totals.sgst > 0) rows.push(['CGST', cur(v, v.totals.cgst)], ['SGST', cur(v, v.totals.sgst)]);
  else rows.push(['GST', 'Extra as applicable']); // never "0.00" on a quote that carries no tax
  if (v.totals.freight) rows.push(['Freight', cur(v, v.totals.freight)]);
  if (v.totals.roundOff) rows.push(['Round off', cur(v, v.totals.roundOff)]);
  y += 12;
  if (y + rows.length * 17 + 60 > limit(doc)) { doc.addPage(); y = HEADER_H + 24; }
  for (const [k, val] of rows) {
    doc.font(F.T).fontSize(8.8).fillColor(PALETTE.muted).text(k, tx, y, { width: tw - 120, lineBreak: false });
    doc.font(F.T).fontSize(8.8).fillColor(PALETTE.ink).text(val, tx + tw - 130, y, { width: 130, align: 'right', lineBreak: false });
    y += 17;
  }
  y += 2;
  hairline(doc, tx, y, W - M, PALETTE.navy, 0.9);
  y += 9;
  doc.font(F.H).fontSize(10).fillColor(PALETTE.navy).text('Grand total', tx, y + 3, { width: 110, lineBreak: false });
  doc.font(F.H).fontSize(14).fillColor(PALETTE.navy).text(cur(v, v.totals.grand), tx + 100, y, { width: tw - 100, align: 'right', lineBreak: false });
  y += 26;
  if (v.totals.amountInWords) {
    doc.font(F.T).fontSize(7.8).fillColor(PALETTE.muted).text(v.totals.amountInWords, tx, y, { width: tw, align: 'right' });
    y = doc.y;
  }

  commercialSignoff(doc,v,y+14);
}

/** Commercial contact and company authority are distinct: never label the company
 * signature as an employee's personal signature. Shared by both classic templates. */
function commercialSignoff(doc,v,y){
 const w=doc.page.width-2*M,half=(w-24)/2;
 const rep=v.rep||{},company=v.company||{};
 const details=[rep.designation||'Sales representative',rep.phone,rep.email].filter(Boolean);
 const nameH=doc.font(F.H).fontSize(10).heightOfString(rep.name||'Sales team',{width:half});
 const detailH=details.reduce((n,t)=>n+doc.font(F.T).fontSize(8).heightOfString(String(t),{width:half})+2,0);
 const authorityH=doc.font(F.HM).fontSize(8.6).heightOfString('For '+company.name,{width:half})+
   doc.font(F.TB).fontSize(8.5).heightOfString(company.signatory||'Authorised signatory',{width:half})+
   doc.font(F.T).fontSize(8).heightOfString(company.signatoryDesignation||'',{width:half})+20+(v.signature?42:16);
 const h=Math.max(80,24+nameH+detailH,authorityH+12);
 if(y+h>limit(doc)){doc.addPage();y=HEADER_H+24;doc.font(F.HM).fontSize(10).fillColor(PALETTE.navy).text('Commercial offer (continued)',M,y,{width:w});y=doc.y+8;}
 hairline(doc,M,y,M+w);
 const top=y+8,rx=M+half+24;
 label(doc,'Sales representative',M,top,{width:half});
 doc.font(F.H).fontSize(10).fillColor(PALETTE.ink).text(rep.name||'Sales team',M,top+12,{width:half});
 for(const t of details)doc.font(F.T).fontSize(8).fillColor(PALETTE.muted).text(String(t),M,doc.y+2,{width:half});
 const leftEnd=doc.y;
 doc.font(F.HM).fontSize(8.6).fillColor(PALETTE.navy).text('For '+company.name,rx,top,{width:half,align:'right'});
 let sy=doc.y+5;
 if(v.signature){try{doc.image(v.signature,rx+Math.max(0,half-110),sy,{fit:[110,34]});sy+=39;}catch{}}
 else sy+=12;
 doc.font(F.TB).fontSize(8.5).fillColor(PALETTE.ink).text(company.signatory||'Authorised signatory',rx,sy,{width:half,align:'right'});
 if(company.signatoryDesignation)doc.font(F.T).fontSize(8).fillColor(PALETTE.muted).text(company.signatoryDesignation,rx,doc.y+2,{width:half,align:'right'});
 doc.y=Math.max(leftEnd,doc.y)+8;return doc.y;
}

function terms(doc, v, letter) {
  if (!v.terms.length && !has(v.notes)) return false;
  doc.addPage();
  const W = doc.page.width;
  let y = pageTitle(doc, 'Terms & conditions', { eyebrow: `Annexure ${letter}${v.termsRef ? ` · Terms ${v.termsRef}` : ''}`, size: 20 });
  const nW = 26;
  const hW = 130;
  const bW = W - 2 * M - nW - hW;
  if (v.terms.length) hairline(doc, M, y - 6, W - M);
  v.terms.forEach((t, i) => {
    const bodyH = doc.font(F.T).fontSize(8.8).heightOfString(t.text, { width: bW, lineGap: 2.6 });
    const headH = doc.font(F.TB).fontSize(8.6).heightOfString(t.heading || '', { width: hW - 16 });
    const rh = Math.max(26, bodyH + 18, headH + 18);
    if (y + rh > limit(doc)) { doc.addPage(); y = HEADER_H + 24; }
    doc.font(F.HM).fontSize(8.6).fillColor(PALETTE.faint).text(String(i + 1).padStart(2, '0'), M, y + 3, { width: nW, lineBreak: false });
    doc.font(F.TB).fontSize(8.6).fillColor(PALETTE.navy).text(t.heading || '', M + nW, y + 3, { width: hW - 16 });
    doc.font(F.T).fontSize(8.8).fillColor(PALETTE.text).text(t.text, M + nW + hW, y + 3, { width: bW, lineGap: 2.6 });
    y += rh;
    hairline(doc, M, y - 6, W - M);
  });

  if (has(v.notes)) {
    y += 18;
    const nh = doc.font(F.T).fontSize(8.8).heightOfString(v.notes, { width: W - 2 * M - 36, lineGap: 2.6 }) + 40;
    if (y + nh > limit(doc)) { doc.addPage(); y = HEADER_H + 24; }
    doc.save().roundedRect(M, y, W - 2 * M, nh, 6).fill(PALETTE.light).restore();
    doc.font(F.H).fontSize(9).fillColor(PALETTE.navy).text('Special notes', M + 18, y + 13);
    doc.font(F.T).fontSize(8.8).fillColor(PALETTE.text).text(v.notes, M + 18, doc.y + 5, { width: W - 2 * M - 36, lineGap: 2.6 });
  }
  return true;
}

function technical(doc, v, letter) {
  if (!v.technical.length) return false;
  doc.addPage();
  const W = doc.page.width;
  let y = pageTitle(doc, 'Technical specifications', { eyebrow: `Annexure ${letter}`, size: 20 });
  for (const block of v.technical) {
    if (block.title) {
      if (y + 40 > limit(doc)) { doc.addPage(); y = HEADER_H + 24; }
      doc.font(F.H).fontSize(10).fillColor(PALETTE.navy).text(block.title, M, y);
      y = doc.y + 6;
    }
    if (has(block.text)) {
      const h = doc.font(F.T).fontSize(8.8).heightOfString(block.text, { width: W - 2 * M, lineGap: 2.6 });
      if (y + h > limit(doc)) { doc.addPage(); y = HEADER_H + 24; }
      doc.font(F.T).fontSize(8.8).fillColor(PALETTE.text).text(block.text, M, y, { width: W - 2 * M, lineGap: 2.6 });
      y = doc.y + 10;
    }
    if (block.rows?.length) {
      hairline(doc, M, y, W - M);
      for (const [k, val] of block.rows) {
        const rh = Math.max(20, doc.font(F.T).fontSize(8.6).heightOfString(String(val), { width: W - 2 * M - 190 }) + 11);
        if (y + rh > limit(doc)) { doc.addPage(); y = HEADER_H + 24; }
        doc.font(F.T).fontSize(8.4).fillColor(PALETTE.muted).text(k, M, y + 6, { width: 176 });
        doc.font(F.T).fontSize(8.6).fillColor(PALETTE.ink).text(String(val), M + 190, y + 6, { width: W - 2 * M - 190 });
        y += rh;
        hairline(doc, M, y, W - M);
      }
      y += 14;
    }
  }
  return true;
}

/** An attached Excel workbook, drawn as tables in the document's own style. */
function sheetAnnexure(doc, v, a) {
  for (const sheet of a.sheets) {
    doc.addPage();
    const W = doc.page.width;
    let y = pageTitle(doc, a.title, { eyebrow: `Annexure ${a.letter}${a.sheets.length > 1 ? ` · ${sheet.name}` : ''}`, size: 17 });
    const cols = Math.max(1, ...sheet.rows.map((r) => r.length));
    const colW = (W - 2 * M) / cols;
    const fs_ = cols > 8 ? 6.4 : cols > 5 ? 7.2 : 8;
    const drawRow = (r, isHead) => {
      const hgt = Math.max(18, ...r.map((cell) => doc.font(isHead ? F.TB : F.T).fontSize(fs_).heightOfString(String(cell ?? ''), { width: colW - 10 }) + 9));
      if (y + hgt > limit(doc)) { doc.addPage(); y = HEADER_H + 24; if (!isHead && sheet.rows[0]) drawRow(sheet.rows[0], true); }
      if (isHead) doc.save().rect(M, y, W - 2 * M, hgt).fill(PALETTE.light).restore();
      r.forEach((cell, ci) => {
        doc.font(isHead ? F.TB : F.T).fontSize(fs_).fillColor(isHead ? PALETTE.navy : PALETTE.text)
          .text(String(cell ?? ''), M + ci * colW + 5, y + 5, { width: colW - 10 });
      });
      y += hgt;
      hairline(doc, M, y, W - M, PALETTE.line, 0.5);
    };
    sheet.rows.forEach((r, i) => drawRow(r, i === 0));
    if (sheet.truncated) {
      doc.font(F.T).fontSize(7).fillColor(PALETTE.muted).text(`Showing the first ${sheet.rows.length - 1} rows. The full sheet is available on request.`, M, y + 8);
    }
  }
}

function closing(doc, v) {
  doc.addPage();
  let y = HEADER_H + 40;
  for (const p of v.content.closing || []) y = para(doc, p, y);
  y += 16;
  doc.font(F.HM).fontSize(10.5).fillColor(PALETTE.navy).text('Thanks and regards,', M, y);
  y = doc.y + 16;
  doc.font(F.H).fontSize(10).fillColor(PALETTE.navy).text(`For ${v.company.name}`, M, y);
  y = doc.y + 10;
  if (v.signature) { try { doc.image(v.signature, M, y, { fit: [120, 38] }); y += 44; } catch { /* ignore */ } }
  if (v.company.signatory) {
    doc.font(F.H).fontSize(10).fillColor(PALETTE.ink).text(v.company.signatory, M, y + 6);
    if (v.company.signatoryDesignation) doc.font(F.T).fontSize(8).fillColor(PALETTE.muted).text(v.company.signatoryDesignation, M, doc.y + 2);
  }
}

/* -------------------------------------------------------------------------- *
 * Entry
 * -------------------------------------------------------------------------- */

/**
 * @param {object} view       see documentPdf.quotationView()
 * @param {object} opts
 * @param {number} opts.insertPages      pages of attached PDFs that will be merged in
 *                                       before the closing page (for "x / y" numbering)
 * @param {Set<string>|null} opts.include the pages chosen in the download dialog (cover, about,
 *                                       closing); null = all. Annexures are chosen upstream —
 *                                       view.annexures holds only the chosen ones, lettered.
 * @returns {{ buffer: Buffer, closingIndex: number, pages: number }}
 */
export async function renderNemrQuotation(view, { insertPages = 0, include = null } = {}) {
  const wants = (k) => !include || include.has(k);
  const { default: PDFDocument } = await import('pdfkit');
  const doc = new PDFDocument({
    size: 'A4',
    autoFirstPage: false,
    margins: { top: HEADER_H + 10, left: M, right: M, bottom: FOOTER_H + 14 },
    bufferPages: true,
    info: { Title: `${titleCase(view.title)} ${view.number}`, Author: view.company.name, Subject: `${titleCase(view.title)} for ${view.customer.name || ''}`, Creator: 'Aure ERP' },
  });
  registerFonts(doc);

  /* Each page opens with the logo watermark behind its content, then the header. */
  const markLogo=(isNemr(view.company.name)&&brandAsset('logo'))||await watermarkLogo(view.logo);
  let footerReserve;
  const furnish=()=>{footerReserve??=quotationFooterHeight(doc,view)+14;doc.page.margins.bottom=footerReserve;drawWatermark(doc,markLogo,{defaultOpacity:.07,scale:.62});header(doc,view);};
  doc.on('pageAdded', furnish);

  if (wants('cover')) cover(doc, view);
  if (wants('about')) about(doc, view);
  const L = Object.fromEntries(view.annexures.map((a) => [a.key, a.letter]));
  commercials(doc, view, L.commercials);
  if (L.terms) terms(doc, view, L.terms);
  if (L.technical) technical(doc, view, L.technical);
  for (const a of view.annexures.filter((x) => x.kind === 'sheet')) sheetAnnexure(doc, view, a);

  const beforeClosing = doc.bufferedPageRange().count;
  if (wants('closing')) closing(doc, view);

  const range = doc.bufferedPageRange();
  const total = range.count + insertPages;
  for (let i = 0; i < range.count; i += 1) {
    doc.switchToPage(i);
    const n = i < beforeClosing ? i + 1 : i + 1 + insertPages;
    footer(doc, view, n, total);
  }

  const buffer = await new Promise((resolve, reject) => {
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.end();
  });
  return { buffer, closingIndex: beforeClosing, pages: range.count, total };
}

/** The page furniture and type, for the panel quotation layout (panelQuotation.js) to share. */
export const kit = Object.freeze({ F, M, HEADER_H, FOOTER_H, registerFonts, header, footer, hairline, label, pageTitle, sectionHeading, para, limit, money, cur, has, fmtDay, titleCase, quotationFooterHeight, commercialSignoff });

export default { renderNemrQuotation, PALETTE, kit };
