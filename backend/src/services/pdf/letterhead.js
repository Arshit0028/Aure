import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { placeholderValues, fillPlaceholders } from './plantPlaceholders.js';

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
const qtyFmt = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 3 });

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

export const PAGE = { margin: 32, footerHeight: 34 };

export async function createDocument(lh, { title, subject, size = 'A4' } = {}) {
  const { default: PDFDocument } = await import('pdfkit');
  const doc = new PDFDocument({
    /* A4 for documents; A5 for slips (store / MRO issue) — the same letterhead, half the paper. */
    size: ['A4', 'A5'].includes(size) ? size : 'A4',
    margins: { top: PAGE.margin, left: PAGE.margin, right: PAGE.margin, bottom: PAGE.margin + PAGE.footerHeight },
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
  const logo = await watermarkLogo(lh?.logo);
  const mark = () => drawWatermark(doc, logo);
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
export function drawWatermark(doc, logo) {
  if (!logo || String(process.env.PDF_WATERMARK || '').toLowerCase() === 'off') return;
  const raw = Number(process.env.PDF_WATERMARK);
  const opacity = Number.isFinite(raw) && raw > 0 && raw <= 0.3 ? raw : 0.07;
  const { x, y } = doc;
  const side = Math.min(doc.page.width, doc.page.height) * 0.62;
  try {
    doc.save().opacity(opacity)
      .image(logo, (doc.page.width - side) / 2, (doc.page.height - side) / 2, { fit: [side, side], align: 'center', valign: 'center' })
      .restore();
  } catch { /* a bad logo never costs the page */ }
  doc.x = x; doc.y = y;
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
export function drawHeader(doc, lh, { title, copyLabel, subtitle } = {}) {
  const { company: c, settings: s } = lh;
  const x = doc.page.margins.left;
  const w = contentWidth(doc);
  const top = doc.page.margins.top;
  const showLogo = s.showLogo !== false && lh.logo;
  const rightW = 190;
  /* Right: the document — its name, its number in orange, the copy label. */
  doc.font(FONT.HEAD).fontSize(6.6).fillColor(PALETTE.muted)
    .text(String(title || '').toUpperCase(), x + w - rightW, top + 2, { width: rightW, align: 'right', characterSpacing: 1.4 });
  if (subtitle) doc.font(FONT.HEAD_BOLD).fontSize(13).fillColor(PALETTE.orange).text(subtitle, x + w - rightW, doc.y + 2, { width: rightW, align: 'right', characterSpacing: 0.4 });
  if (copyLabel) doc.font(FONT.HEAD).fontSize(6.2).fillColor(PALETTE.navy).text(copyLabel, x + w - rightW, doc.y + 2, { width: rightW, align: 'right', characterSpacing: 0.8 });
  const reg = [s.showGstin !== false && c.gstin && `GSTIN ${c.gstin}`, s.showPan !== false && c.pan && `PAN ${c.pan}`, s.showCin && c.cin && `CIN ${c.cin}`].filter(Boolean).join('  ·  ');
  if (reg) doc.font(FONT.REG).fontSize(6.6).fillColor(PALETTE.muted).text(reg, x + w - rightW, doc.y + 3, { width: rightW, align: 'right' });
  const rightBottom = doc.y;
  /* Left: logo, a hairline, the company. */
  let tx = x;
  if (showLogo) {
    try {
      doc.image(lh.logo, x, top - 2, { fit: [54, 54], align: 'center', valign: 'center' });
      tx = x + 66;
      doc.save().moveTo(tx - 8, top + 2).lineTo(tx - 8, top + 50).lineWidth(0.6).strokeColor(PALETTE.line).stroke().restore();
    } catch { /* a bad logo never costs the document */ }
  }
  const idW = w - rightW - (tx - x) - 12;
  doc.font(FONT.HEAD).fontSize(12.5).fillColor(PALETTE.navy).text(c.legalName, tx, top + 2, { width: idW });
  if (c.tagline) doc.font(FONT.REG).fontSize(6.4).fillColor(PALETTE.muted).text(String(c.tagline).toUpperCase(), tx, doc.y + 1, { width: idW, characterSpacing: 1.1 });
  doc.font(FONT.REG).fontSize(7.2).fillColor(PALETTE.text);
  const lines = addressLines(c.address);
  if (lines.length) doc.text(lines.join(', '), tx, doc.y + 3, { width: idW });
  if (s.showContact !== false) {
    const contact = [c.phone, c.email, c.website].filter(Boolean).join('   |   ');
    if (contact) doc.font(FONT.REG).fontSize(7).fillColor(PALETTE.muted).text(contact, tx, doc.y + 1, { width: idW });
  }
  if (s.headerNote) doc.font(FONT.REG).fontSize(6.8).fillColor(PALETTE.orange).text(s.headerNote, tx, doc.y + 1, { width: idW });
  const bottom = Math.max(doc.y, rightBottom, showLogo ? top + 52 : 0) + 7;
  triRule(doc, x, bottom, w);
  doc.fillColor(PALETTE.text);
  return bottom + 12;
}

/** Footer and page numbers on every buffered page. Call once, just before doc.end(). */
export function finalise(doc, lh, { documentNumber } = {}) {
  const { settings: s } = lh;
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i += 1) {
    doc.switchToPage(i);
    const x = doc.page.margins.left;
    const w = contentWidth(doc);
    const y = doc.page.height - PAGE.margin - PAGE.footerHeight + 10;
    /* The footer sits inside the bottom margin; lift the margin while drawing so
       PDFKit does not treat it as overflow and add a blank page. */
    const savedBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;

    /* The logo watermark is behind the content already (drawWatermark, as each page opened). */
    triRule(doc, x, y, w, 1.8);
    doc.font(FONT.HEAD).fontSize(6.6).fillColor(PALETTE.navy).text(String(lh.company?.legalName || '').toUpperCase(), x, y + 6, { width: w - 150, lineBreak: false, characterSpacing: 0.8 });
    const left = [s.footerText, s.jurisdiction].filter(Boolean).join('  ·  ') || 'This is a computer-generated document.';
    doc.font(FONT.REG).fontSize(6.2).fillColor(PALETTE.muted).text(left, x, y + 15, { width: w - 150, lineBreak: true });
    if (s.showPageNumbers !== false) {
      doc.font(FONT.HEAD_BOLD).fontSize(8).fillColor(PALETTE.navy).text(`${i - range.start + 1} / ${range.count}`, x + w - 140, y + 5, { width: 140, align: 'right' });
      if (documentNumber) doc.font(FONT.REG).fontSize(6).fillColor(PALETTE.muted).text(String(documentNumber), x + w - 140, y + 16, { width: 140, align: 'right', characterSpacing: 0.8 });
    }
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
export function drawKeyValueGrid(doc, x, y, width, pairs, { columns = 3, labelColor = '#8A93A3' } = {}) {
  const colW = width / columns;
  const rows = Math.ceil(pairs.length / columns);
  let rowY = y;
  for (let r = 0; r < rows; r += 1) {
    let rowH = 0;
    for (let cIdx = 0; cIdx < columns; cIdx += 1) {
      const p = pairs[r * columns + cIdx];
      if (!p) continue;
      const cx = x + cIdx * colW + 6;
      doc.font(FONT.REG).fontSize(6.5).fillColor(labelColor).text(String(p[0]).toUpperCase(), cx, rowY + 4, { width: colW - 12, characterSpacing: 0.3 });
      doc.font(FONT.BOLD).fontSize(8).fillColor('#0E2557').text(p[1] == null || p[1] === '' ? '—' : String(p[1]), cx, doc.y + 1, { width: colW - 12 });
      rowH = Math.max(rowH, doc.y - rowY + 4);
    }
    doc.save().rect(x, rowY, width, rowH).lineWidth(0.5).strokeColor('#E3E8EF').stroke().restore();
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

export function drawTerms(doc, lh, terms, y, { onNewPage, values } = {}) {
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
  ensure(30);
  doc.font(FONT.BOLD).fontSize(8.5).fillColor(lh.settings.accentColor).text(terms.title || 'Terms and conditions', x, y, { width: w });
  y = doc.y + 3;
  terms.clauses.forEach((c, i) => {
    const text = `${i + 1}. ${c.heading ? `${c.heading}: ` : ''}${c.text}`;
    const h = doc.font(FONT.REG).fontSize(7.2).heightOfString(text, { width: w });
    ensure(h + 2);
    doc.fillColor('#3A4250').text(text, x, y, { width: w });
    y = doc.y + 1.5;
  });
  return y + 4;
}
