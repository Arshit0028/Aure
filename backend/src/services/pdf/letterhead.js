import { isNationalCode, isNemrCode } from '../../tenancy/plantCodes.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { placeholderValues, fillPlaceholders } from './plantPlaceholders.js';
import {pageImage,brandAsset,officialHeader,correctTagline,isNemr,footerDetails,BRAND_TEAL} from './officialBrand.js';

/**
 * The letterhead every Aure PDF draws, in one place.
 *
 * Any renderer — invoice, PO, RFQ, gate pass, inspection report — does:
 *
 *   const lh = await loadLetterhead();                 // services/companySettings.js
 *   const doc = createDocument(lh, { title: 'Purchase Order' });
 *   let y = drawHeader(doc, lh, { title: 'PURCHASE ORDER', copyLabel });
 *   ... body ...
 *   finalise(doc, lh);                                  // footer + page numbers on every page
 *
 * and inherits the logo, layout, accent colour, header note, footer and page
 * numbering chosen on the Company Settings screen. That is the whole point:
 * the header is a setting, not something each renderer re-implements.
 */

const here = path.dirname(fileURLToPath(import.meta.url));

/* -------------------------------------------------------------------------- *
 * Fonts
 *
 * PDFKit's built-in Helvetica has no rupee sign — "₹" prints as garbage. A
 * Unicode TTF fixes that. The kit looks for one and falls back to Helvetica
 * with "Rs." when none is found, so a missing font degrades the glyph, never
 * the document.
 * -------------------------------------------------------------------------- */

const FONT_CANDIDATES = {
  regular: [
    process.env.PDF_FONT_REGULAR,
    path.resolve(here, '../../../assets/fonts/IBMPlexSans-Regular.ttf'),
    path.resolve(here, '../../../assets/fonts/NotoSans-Regular.ttf'),
    '/Library/Fonts/Arial Unicode.ttf',
    '/System/Library/Fonts/Supplemental/Arial Unicode.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  ],
  bold: [
    process.env.PDF_FONT_BOLD,
    path.resolve(here, '../../../assets/fonts/IBMPlexSans-SemiBold.ttf'),
    path.resolve(here, '../../../assets/fonts/NotoSans-Bold.ttf'),
    '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  ],
};

let fontCache = null;
export function resolveFonts() {
  if (fontCache) return fontCache;
  const find = (list) => list.find((p) => p && fs.existsSync(p)) || null;
  const regular = find(FONT_CANDIDATES.regular);
  const bold = find(FONT_CANDIDATES.bold) || regular;
  fontCache = { regular, bold, unicode: Boolean(regular) };
  return fontCache;
}

export const FONT = { REG: 'aure-regular', BOLD: 'aure-bold', HEAD: 'aure-head', HEAD_BOLD: 'aure-head-bold' };

/*
 * The corporate design language of the quotation, shared by every PDF: navy
 * for structure, orange for references, the navy–green–orange rule of the
 * logo, Poppins for headings. Body text keeps the Unicode font (₹, Hindi).
 * PDF_BRAND=plant uses each plant's own accent colour instead of navy.
 */
export const PALETTE = { navy: '#0E2557', orange: '#F26522', green: '#6CB33F', text: '#3A4250', muted: '#8A93A3', light: '#F6F8FB', line: '#E3E8EF' };
const BRAND_FONTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../assets/fonts');
const brandFont = (name, fallback) => { const p = path.join(BRAND_FONTS, name); return fs.existsSync(p) ? p : fallback; };

export function registerFonts(doc) {
  const f = resolveFonts();
  doc.registerFont(FONT.REG, f.regular || 'Helvetica');
  doc.registerFont(FONT.BOLD, f.bold || 'Helvetica-Bold');
  doc.registerFont(FONT.HEAD, brandFont('Poppins-SemiBold.ttf', f.bold || 'Helvetica-Bold'));
  doc.registerFont(FONT.HEAD_BOLD, brandFont('Poppins-Bold.ttf', f.bold || 'Helvetica-Bold'));
  return f;
}

/** The logo's three colours as a thin rule. */
export function triRule(doc, x, y, w, h = 2.4) {
  const g = doc.linearGradient(x, y, x + w, y);
  g.stop(0, PALETTE.navy).stop(0.55, PALETTE.green).stop(1, PALETTE.orange);
  doc.save().rect(x, y, w, h).fill(g).restore();
}

/* -------------------------------------------------------------------------- *
 * Formatting
 * -------------------------------------------------------------------------- */

const inr = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qtyFmt = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 6 });

export const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
export const fmtMoney = (n, { symbol = true } = {}) => {
  const v = round2(n);
  const sym = symbol ? (resolveFonts().unicode ? '₹' : 'Rs. ') : '';
  return `${v < 0 ? '-' : ''}${sym}${inr.format(Math.abs(v))}`;
};
export const fmtQty = (n) => qtyFmt.format(Number(n) || 0);

export const fmtDate = (d) => {
  if (!d) return '—';
  const x = new Date(d);
  if (Number.isNaN(x.getTime())) return String(d);
  return x.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
};
export const fmtDateTime = (d) => {
  if (!d) return '—';
  const x = new Date(d);
  if (Number.isNaN(x.getTime())) return String(d);
  return x.toLocaleString('en-IN', {
    day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata',
  });
};

/* Indian numbering: crore, lakh, thousand, hundred. */
const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve',
  'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

function twoDigits(n) {
  if (n < 20) return ONES[n];
  return `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${ONES[n % 10]}` : ''}`;
}
function threeDigits(n) {
  const h = Math.floor(n / 100);
  const r = n % 100;
  return [h ? `${ONES[h]} Hundred` : '', r ? twoDigits(r) : ''].filter(Boolean).join(' ');
}
function integerWords(n) {
  if (n === 0) return 'Zero';
  const parts = [];
  const crore = Math.floor(n / 1e7); n %= 1e7;
  const lakh = Math.floor(n / 1e5); n %= 1e5;
  const thousand = Math.floor(n / 1e3); n %= 1e3;
  if (crore) parts.push(`${crore > 99 ? integerWords(crore) : twoDigits(crore)} Crore`);
  if (lakh) parts.push(`${twoDigits(lakh)} Lakh`);
  if (thousand) parts.push(`${twoDigits(thousand)} Thousand`);
  if (n) parts.push(threeDigits(n));
  return parts.join(' ');
}
export function amountInWords(amount) {
  const a = round2(Math.abs(amount));
  const rupees = Math.floor(a);
  const paise = Math.round((a - rupees) * 100);
  return `Indian Rupees ${integerWords(rupees)}${paise ? ` and ${twoDigits(paise)} Paise` : ''} Only`;
}

/* -------------------------------------------------------------------------- *
 * Document lifecycle
 * -------------------------------------------------------------------------- */

export const PAGE = { margin: 34, footerHeight: 88 };

export async function createDocument(lh,{title,subject,size='A4',compactPurchase=false}={}){
  const { default: PDFDocument } = await import('pdfkit');
  const doc = new PDFDocument({
    /* A4 for documents; A5 for slips (store / MRO issue) — the same letterhead, half the paper. */
    size: ['A4', 'A5'].includes(size) ? size : 'A4',
    margins:{top:compactPurchase?24:PAGE.margin,left:PAGE.margin,right:PAGE.margin,bottom:PAGE.margin+PAGE.footerHeight},
    bufferPages: true, // footers and "page x of y" are drawn once the page count is known
    info: {
      Title: title || 'Document',
      Author: lh.company.legalName,
      Subject: subject || title,
      Creator: 'Aure ERP',
    },
  });
  registerFonts(doc);
  doc.font(FONT.REG);
  /* One look for every document: the quotation's navy, unless PDF_BRAND=plant. */
  if (process.env.PDF_BRAND !== 'plant' && lh?.settings) lh.settings.accentColor = PALETTE.navy;
  /* The logo as a watermark behind the content of every page — drawn as each page opens. */
  const code = lh?.plant?.code;
  const logo = compactPurchase && lh.plant
    ? ((isNemrCode(code) || isNationalCode(code)) ? brandAsset('logo',code) : lh.logo)
    : isNationalCode(code) ? brandAsset('logo',code) : (isNemr(lh?.company?.legalName)&&brandAsset('logo')) || await watermarkLogo(lh?.logo);
  // Use the same configured NEMR asset in the header if this plant has no separate logo.
  if(lh&&!lh.logo&&logo)lh.logo=logo;
  // Reserve the actual footer height for purchase documents, including a separate
  // security verification line near the physical bottom of every page.
  let footerReserve;
  if(compactPurchase){
    const w=contentWidth(doc);
    const nameH=doc.font(FONT.BOLD).fontSize(7.4).heightOfString(lh.company?.legalName||'',{width:w});
    const detailsH=footerDetails(lh.company||{},lh.settings).reduce((sum,line)=>sum+1+doc.font(FONT.REG).fontSize(7).heightOfString(line,{width:w,lineGap:1}),0);
    const refH=doc.font(FONT.REG).fontSize(6.6).heightOfString(title||'',{width:w*.72});
    footerReserve=Math.max(65,Math.ceil(8+6+nameH+detailsH+4+Math.max(10,refH)+22));
  }
  const mark=()=>{
    if(compactPurchase)doc.page.margins.bottom=footerReserve;
    drawWatermark(doc,logo,compactPurchase?{defaultOpacity:.045,scale:.62}:undefined);
  };
  doc.on('pageAdded', mark);
  mark();
  return doc;
}

/* The plant's logo, else the company logo (Setup › Company): every document carries one. */
let companyLogo = { at: 0, data: null };
export async function watermarkLogo(plantLogo) {
  if (plantLogo) return plantLogo;
  if (Date.now() - companyLogo.at < 60 * 1000) return companyLogo.data;
  try {
    const { readBrandAsset } = await import('../companySettings.js');
    const a = await readBrandAsset('LOGO');
    companyLogo = { at: Date.now(), data: a?.data ? (Buffer.isBuffer(a.data) ? a.data : Buffer.from(a.data.buffer || a.data)) : null };
  } catch { companyLogo = { at: Date.now(), data: null }; }
  return companyLogo.data;
}

/*
 * The logo watermark: centred, faint, behind whatever the page draws next. PDF_WATERMARK sets the
 * strength (opacity 0–0.3, default 0.07) or "off". The cursor is put back, so the layout never moves.
 */
export function drawWatermark(doc,logo,{defaultOpacity=.035,scale=.45}={}) {
  if (!logo || String(process.env.PDF_WATERMARK || '').toLowerCase() === 'off') return;
  const raw = Number(process.env.PDF_WATERMARK);
  const opacity = Number.isFinite(raw) && raw > 0 && raw <= 0.3 ? raw : defaultOpacity;
  const { x, y } = doc;
  const side = Math.min(doc.page.width,doc.page.height)*scale;
  doc.save();
  try {
    doc.opacity(opacity).image(pageImage(doc,logo), (doc.page.width - side) / 2, (doc.page.height - side) / 2, { fit: [side, side], align: 'center', valign: 'center' });
  } catch { /* a bad logo never costs the page */ }
  finally { doc.restore(); doc.opacity(1); doc.x=x; doc.y=y; }
}

export const contentWidth = (doc) => doc.page.width - doc.page.margins.left - doc.page.margins.right;
export const bottomLimit = (doc) => doc.page.height - doc.page.margins.bottom;

const addressLines = (a = {}) => [
  [a.line1, a.line2].filter(Boolean).join(', '),
  [a.city, a.state && `${a.state}${a.stateCode ? ` (${a.stateCode})` : ''}`, a.pincode].filter(Boolean).join(', '),
].filter(Boolean);

/**
 * Draws the letterhead at the top of the current page and returns the y
 * position below it.
 */
export function drawHeader(doc,lh,{title,copyLabel,subtitle,compactPurchase=false}={}){
  const {company:c,settings:s}=lh;
  const x=doc.page.margins.left,w=contentWidth(doc),top=doc.page.margins.top;
  const compact=w<400,logoSize=compact?42:48;
  const branded=s.showLogo!==false?officialHeader(doc,c.legalName,x,top,w,compact?48:compactPurchase?62:67,lh.plant?.code):null;
  let lineY;
  if(branded!=null){doc.y=branded+3;}
  else {
    let tx=x;
    if(s.showLogo!==false&&lh.logo){try{doc.image(pageImage(doc,lh.logo),x,top,{fit:[logoSize,logoSize]});tx=x+logoSize+10;}catch{}}
    const cw=w-(tx-x);
    doc.font(FONT.HEAD_BOLD).fontSize(compact?11:15).fillColor(PALETTE.navy).text(c.legalName||'',tx,top,{width:cw});
    if(c.tagline)doc.font(FONT.REG).fontSize(7.5).fillColor(PALETTE.muted).text(correctTagline(c.tagline),tx,doc.y+2,{width:cw});
    doc.y=Math.max(doc.y,tx>x?top+logoSize:top)+3;
  }
  const reg=[s.showGstin!==false&&c.gstin&&`GSTIN: ${c.gstin}`,s.showPan!==false&&c.pan&&`PAN: ${c.pan}`,s.showCin&&c.cin&&`CIN: ${c.cin}`].filter(Boolean).join('  |  ');
  // Keep the historical artwork intact. Use its free right margin for the
  // reference on every PO page, measuring both sides before drawing the rule.
  if (compactPurchase && branded != null && !compact) {
    const right = {width:w*.45,align:'right'};
    const left = x + w - right.width;
    doc.font(FONT.HEAD_BOLD).fontSize(16).fillColor(PALETTE.navy)
      .text(String(title || '').toUpperCase(),left,top+7,right);
    const ref = [subtitle,copyLabel].filter(Boolean).join('  |  ');
    if (ref) doc.font(FONT.BOLD).fontSize(10).fillColor('#087671').text(ref,left,doc.y+2,right);
    if (reg) doc.font(FONT.REG).fontSize(7.5).fillColor(PALETTE.text).text(reg,left,doc.y+5,right);
    doc.y = Math.max(branded,doc.y);
    if (s.headerNote) doc.font(FONT.REG).fontSize(7).text(s.headerNote,x,doc.y+3,{width:w});
    const rule = doc.y+7;
    doc.save().rect(x,rule,w,1.2).fill(BRAND_TEAL).restore();
    doc.x=x;
    doc.y=rule+8;
    return doc.y;
  }
  if(reg)doc.font(FONT.BOLD).fontSize(7).fillColor(PALETTE.navy).text(reg,x,doc.y,{width:w,align:'right'});
  if(s.headerNote)doc.font(FONT.REG).fontSize(7).fillColor(PALETTE.orange).text(s.headerNote,x,doc.y+1,{width:w});
  lineY=doc.y+5;
  doc.save().rect(x,lineY,w,.9).fill(BRAND_TEAL).restore();
  doc.font(FONT.HEAD_BOLD).fontSize(compact?11:14).fillColor(PALETTE.navy).text(String(title||'').toUpperCase(),x,lineY+(compactPurchase?5:9),{width:w,align:'center'});
  const ref=[subtitle,copyLabel].filter(Boolean).join('  |  ');
  if(ref)doc.font(FONT.BOLD).fontSize(compact?7.5:9).fillColor(PALETTE.orange).text(ref,x,doc.y+1,{width:w,align:'center'});
  const bottom=doc.y+(compactPurchase?4:7);
  doc.save().moveTo(x,bottom).lineTo(x+w,bottom).lineWidth(.6).strokeColor(PALETTE.line).stroke().restore();
  doc.x=x;doc.y=bottom+(compactPurchase?5:9);
  return doc.y;
}

/** Footer and page numbers on every buffered page. Call once, just before doc.end(). */
export function finalise(doc, lh, { documentNumber } = {}) {
  const { settings: s } = lh;
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i += 1) {
    doc.switchToPage(i);
    const x = doc.page.margins.left;
    const w=contentWidth(doc);
    const y=bottomLimit(doc)+8;
    const savedBottom=doc.page.margins.bottom;
    doc.page.margins.bottom=0;
    doc.save().rect(x,y,w,.9).fill(BRAND_TEAL).restore();
    doc.font(FONT.BOLD).fontSize(7.4).fillColor(PALETTE.navy).text(lh.company?.legalName||'',x,y+6,{width:w});
    const details=footerDetails(lh.company||{},s);
    // The document's actual plant supplies the address/contact, never another plant's artwork.
    doc.font(FONT.REG).fontSize(7).fillColor(PALETTE.text);
    for(const line of details)doc.text(line,x,doc.y+1,{width:w,lineGap:1});
    const refY=doc.y+4;
    if(documentNumber)doc.font(FONT.REG).fontSize(6.6).fillColor(PALETTE.muted).text(String(documentNumber),x,refY,{width:w*.72});
    if(s.showPageNumbers!==false)doc.font(FONT.BOLD).fontSize(7).fillColor(PALETTE.navy).text(`${i-range.start+1} / ${range.count}`,x+w*.74,refY,{width:w*.26,align:'right'});
    doc.page.margins.bottom = savedBottom;
  }
}

/** Collects a PDFKit stream into a Buffer. */
export function toBuffer(doc) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.end();
  });
}

/** A labelled grid of key/value cells — the meta block most documents open with. */
export function drawKeyValueGrid(doc,x,y,width,pairs,{columns=3,labelColor='#64748B',onNewPage,compactPurchase=false}={}) {
  const colW = width / columns;
  const rows = Math.ceil(pairs.length / columns);
  let rowY = y;
  for (let r = 0; r < rows; r += 1) {
    let needed=0;
    for(let cIdx=0;cIdx<columns;cIdx++){
      const pair=pairs[r*columns+cIdx];if(!pair)continue;
      const labelH=doc.font(FONT.BOLD).fontSize(7).heightOfString(String(pair[0]).toUpperCase(),{width:colW-12,characterSpacing:.3});
      const valH=doc.font(FONT.BOLD).fontSize(8.5).heightOfString(pair[1]==null||pair[1]===''?'—':String(pair[1]),{width:colW-12});
      needed=Math.max(needed,labelH+valH+(compactPurchase?8:12));
    }
    if(onNewPage&&rowY+needed>bottomLimit(doc)){doc.addPage();rowY=onNewPage();}
    if (compactPurchase) doc.save().roundedRect(x,rowY,width,needed,4).fill('#EFF4F8').restore();
    let rowH=0;
    for (let cIdx = 0; cIdx < columns; cIdx += 1) {
      const p = pairs[r * columns + cIdx];
      if (!p) continue;
      const cx = x + cIdx * colW + 6;
      doc.font(FONT.BOLD).fontSize(7).fillColor(labelColor).text(String(p[0]).toUpperCase(), cx,rowY+4,{width:colW-12,characterSpacing:.3});
      doc.font(FONT.BOLD).fontSize(8.5).fillColor('#0E2557').text(p[1] == null || p[1] === '' ? '—' : String(p[1]), cx, doc.y + 1, { width: colW - 12 });
      rowH=Math.max(rowH,doc.y-rowY+4);
    }
    if (!compactPurchase) doc.save().rect(x, rowY, width, rowH).lineWidth(0.5).strokeColor('#E3E8EF').stroke().restore();
    for (let cIdx = 1; cIdx < columns; cIdx += 1) {
      doc.save().moveTo(x + cIdx * colW, rowY).lineTo(x + cIdx * colW, rowY + rowH).lineWidth(0.5).strokeColor('#E3E8EF').stroke().restore();
    }
    rowY += rowH;
  }
  return rowY;
}

/** Terms block. Returns the y below it, adding pages as needed. */
/**
 * One of the plant's narrative blocks (Setup › Plant documents › Document text) on a
 * document other than the quotation: an optional heading, paragraphs, an optional bullet
 * list. `block` comes from pdf/quotationContent.narrativeFor(); null draws nothing.
 * Breaks to a new page (with the document's own header, via onNewPage) before a paragraph
 * that would not fit.
 */
export function drawNarrative(doc, lh, block, y, { onNewPage } = {}) {
  if (!block) return y;
  const x = doc.page.margins.left;
  const w = contentWidth(doc);
  const ensure = (h) => {
    if (y + h > bottomLimit(doc)) { doc.addPage(); y = onNewPage ? onNewPage() : doc.page.margins.top; }
  };
  if (block.title) {
    ensure(30);
    doc.font(FONT.BOLD).fontSize(8.5).fillColor(lh.settings.accentColor).text(block.title, x, y, { width: w });
    y = doc.y + 3;
  }
  for (const p of block.paras || []) {
    const h = doc.font(FONT.REG).fontSize(7.6).heightOfString(p, { width: w, lineGap: 1.2 });
    ensure(h + 4);
    doc.font(FONT.REG).fontSize(7.6).fillColor('#3A4250').text(p, x, y, { width: w, lineGap: 1.2 });
    y = doc.y + 4;
  }
  if (block.list?.length) {
    if (block.listTitle) {
      ensure(24);
      doc.font(FONT.BOLD).fontSize(7.8).fillColor('#0E2557').text(block.listTitle, x, y, { width: w });
      y = doc.y + 2;
    }
    for (const item of block.list) {
      const h = doc.font(FONT.REG).fontSize(7.6).heightOfString(item, { width: w - 12 });
      ensure(h + 3);
      doc.save().circle(x + 3, y + 4, 1.4).fill(lh.settings.accentColor).restore();
      doc.font(FONT.REG).fontSize(7.6).fillColor('#3A4250').text(item, x + 12, y, { width: w - 12 });
      y = doc.y + 2;
    }
  }
  return y + 6;
}

export function drawTerms(doc,lh,terms,y,{onNewPage,values,compactPurchase=false,reserveAfter=0,freshPageTop=180}={}){
  if (!terms?.clauses?.length) return y;
  /* {{plant.gstin}}, {{bank.ifsc}} … filled from THIS document's plant, so a
     shared template never prints another plant's GSTIN or bank account. */
  const vals = values || placeholderValues(lh);
  terms = {
    ...terms,
    title: fillPlaceholders(terms.title, vals),
    clauses: terms.clauses.map((c) => ({ ...c, heading: fillPlaceholders(c.heading, vals), text: fillPlaceholders(c.text, vals) })),
  };
  const x = doc.page.margins.left;
  const w = contentWidth(doc);
  const ensure = (h) => {
    if (y + h > bottomLimit(doc)) { doc.addPage(); y = onNewPage ? onNewPage() : doc.page.margins.top; }
  };
  const heading=(continued=false)=>{
    doc.font(FONT.HEAD).fontSize(9.5).fillColor(lh.settings.accentColor).text((terms.title||'Terms and conditions')+(continued&&compactPurchase?' (continued)':''),x,y,{width:w});
    y=doc.y+(compactPurchase?2:3);
    doc.save().moveTo(x,y).lineTo(x+w,y).lineWidth(.5).strokeColor(PALETTE.line).stroke().restore();y+=compactPurchase?3:5;
  };
  ensure(compactPurchase?26:36);heading();
  terms.clauses.forEach((c,i)=>{
    const label=compactPurchase?String(c.heading||'').trim().replace(/:+\s*$/,''):c.heading;
    const text=`${label?`${label}: `:''}${c.text}`;
    const options={width:w-23,lineGap:compactPurchase?.6:1.2};
    const gap=4;
    const separate = compactPurchase && label && String(c.text).length > 90;
    const labelH = separate ? doc.font(FONT.BOLD).fontSize(8).heightOfString(label, options)+1 : 0;
    const body = separate ? c.text : text;
    const h=labelH+doc.font(FONT.REG).fontSize(8).heightOfString(body,options);
    const last=i===terms.clauses.length-1;
    // Keep the last clause beside the approval block, not on an otherwise empty sheet.
    const tail=compactPurchase&&last?reserveAfter+4:0;
    const roomOnFresh=bottomLimit(doc)-freshPageTop-30;
    if(y+h+gap>bottomLimit(doc)||(tail&&h+gap+tail<=roomOnFresh&&y+h+gap+tail>bottomLimit(doc))){doc.addPage();y=onNewPage?onNewPage():doc.page.margins.top;heading(true);}
    doc.font(FONT.BOLD).fontSize(8).fillColor(PALETTE.navy).text(String(i+1)+'.',x,y,{width:20});
    if (separate) doc.font(FONT.BOLD).fontSize(8).text(label,x+23,y,options);
    doc.font(FONT.REG).fontSize(8).fillColor(PALETTE.text).text(body,x+23,y+labelH,options);
    y=doc.y+gap;
  });
  return y+(compactPurchase?3:5);
}
