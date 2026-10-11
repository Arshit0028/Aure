import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveFonts } from './letterhead.js';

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
 * GSTIN), the tri-colour rule, a faint logo watermark and the footer (legal
 * name, address, page x / y, quotation ref).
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

export const PALETTE = { navy: '#0E2557', orange: '#F26522', green: '#6CB33F', text: '#3A4250', muted: '#8A93A3', light: '#F6F8FB', line: '#E3E8EF' };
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

const M = 44; // side margin
const HEADER_H = 78;
const FOOTER_H = 52;
const inr = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = (n) => inr.format(Math.round((Number(n) || 0) * 100) / 100);
const has = (v) => v != null && String(v).trim() !== '' && String(v).trim() !== '0';

/* -------------------------------------------------------------------------- *
 * Page furniture
 * -------------------------------------------------------------------------- */

function triRule(doc, x, y, w, h = 2.6) {
  const g = doc.linearGradient(x, y, x + w, y);
  g.stop(0, PALETTE.navy).stop(0.55, PALETTE.green).stop(1, PALETTE.orange);
  doc.save().rect(x, y, w, h).fill(g).restore();
}

function titleUnderline(doc, cx, y) {
  doc.save();
  doc.rect(cx - 52, y, 46, 2).fill(PALETTE.navy);
  doc.rect(cx - 2, y, 16, 2).fill(PALETTE.green);
  doc.rect(cx + 18, y, 46, 2).fill(PALETTE.orange);
  doc.restore();
}

function header(doc, v) {
  const W = doc.page.width;
  const top = 26;
  let tx = M;
  if (v.logo) {
    try { doc.image(v.logo, M, top - 2, { fit: [50, 50] }); tx = M + 62; } catch { /* a bad logo never costs the page */ }
    doc.save().moveTo(tx - 8, top + 4).lineTo(tx - 8, top + 42).lineWidth(0.6).strokeColor(PALETTE.line).stroke().restore();
  }
  doc.font(F.H).fontSize(12.5).fillColor(PALETTE.navy).text(v.company.name, tx, top + 6, { width: 300, lineBreak: false });
  if (v.company.tagline) {
    doc.font(F.T).fontSize(6.6).fillColor(PALETTE.muted)
      .text(v.company.tagline.toUpperCase(), tx, top + 25, { width: 300, characterSpacing: 1.1, lineBreak: false });
  }
  doc.font(F.T).fontSize(6.2).fillColor(PALETTE.muted)
    .text(`${v.refLabel} REF.`, W - M - 200, top + 2, { width: 200, align: 'right', characterSpacing: 1.2 });
  doc.font(F.HB).fontSize(13).fillColor(PALETTE.orange)
    .text(v.number, W - M - 200, top + 12, { width: 200, align: 'right', characterSpacing: 0.6 });
  if (v.company.gstin) {
    doc.font(F.T).fontSize(6.4).fillColor(PALETTE.muted).text(`GSTIN ${v.company.gstin}`, W - M - 200, top + 31, { width: 200, align: 'right' });
  }
  triRule(doc, M, HEADER_H - 2, W - 2 * M);
}

function watermark(doc, v) {
  if (!v.logo) return;
  const W = doc.page.width;
  const H = doc.page.height;
  try {
    doc.save().opacity(0.028).image(v.logo, W / 2 - 140, H / 2 - 120, { fit: [280, 280] }).opacity(1).restore();
  } catch { /* never cost the page */ }
}

function footer(doc, v, pageNo, total) {
  const W = doc.page.width;
  const y = doc.page.height - FOOTER_H;
  const saved = doc.page.margins.bottom;
  doc.page.margins.bottom = 0;
  triRule(doc, M, y, W - 2 * M, 2);
  doc.font(F.TB).fontSize(6.8).fillColor(PALETTE.navy).text(v.company.name.toUpperCase(), M, y + 10, { width: W - 2 * M - 120, lineBreak: false });
  if (v.company.address) {
    doc.font(F.T).fontSize(6.4).fillColor(PALETTE.muted).text(v.company.address, M, y + 20, { width: W - 2 * M - 120 });
  }
  doc.font(F.HB).fontSize(8.5).fillColor(PALETTE.navy).text(`${pageNo} / ${total}`, W - M - 120, y + 9, { width: 120, align: 'right' });
  doc.font(F.T).fontSize(6).fillColor(PALETTE.muted)
    .text(`${v.refLabel} ${v.number}`, W - M - 160, y + 21, { width: 160, align: 'right', characterSpacing: 1.1 });
  doc.page.margins.bottom = saved;
}

function pageTitle(doc, title, { eyebrow, size = 26 } = {}) {
  const W = doc.page.width;
  let y = HEADER_H + 22;
  if (eyebrow) {
    doc.font(F.HM).fontSize(8.5).fillColor(PALETTE.orange).text(eyebrow, M, y, { width: W - 2 * M, align: 'center', characterSpacing: 2 });
    y = doc.y + 4;
  }
  doc.font(F.HB).fontSize(size).fillColor(PALETTE.navy).text(title, M, y, { width: W - 2 * M, align: 'center', characterSpacing: size > 22 ? 7 : 3 });
  y = doc.y + 8;
  titleUnderline(doc, W / 2, y);
  return y + 26;
}

function sectionHeading(doc, text, y) {
  doc.font(F.H).fontSize(10.5).fillColor(PALETTE.navy).text(text, M, y, { characterSpacing: 1.6 });
  const yy = doc.y + 3;
  doc.save().rect(M, yy, 40, 1.6).fill(PALETTE.orange).restore();
  return yy + 12;
}

function para(doc, text, y, opts = {}) {
  doc.font(F.T).fontSize(opts.size || 8.8).fillColor(PALETTE.text)
    .text(text, M, y, { width: doc.page.width - 2 * M, align: 'justify', lineGap: 3.2, ...opts });
  return doc.y + 8;
}

const limit = (doc) => doc.page.height - FOOTER_H - 18;

/* -------------------------------------------------------------------------- *
 * Pages
 * -------------------------------------------------------------------------- */

function cover(doc, v) {
  const W = doc.page.width;
  let y = pageTitle(doc, v.title, { size: 30 });

  /* To / Sales representative */
  const cw = (W - 2 * M) / 2;
  const top = y;
  const cardH = 132;
  doc.save().rect(M, top, W - 2 * M, cardH).fill(PALETTE.light).restore();
  doc.save().rect(M, top, cw, 2).fill(PALETTE.navy).rect(M + cw, top, cw, 2).fill(PALETTE.orange).restore();
  doc.save().rect(M, top, W - 2 * M, cardH).lineWidth(0.5).strokeColor(PALETTE.line).stroke().restore();
  doc.save().moveTo(M + cw, top).lineTo(M + cw, top + cardH).lineWidth(0.5).strokeColor(PALETTE.line).stroke().restore();

  const block = (x, heading, headingColor, name, sub, pairs) => {
    doc.font(F.H).fontSize(6.8).fillColor(headingColor).text(heading, x + 14, top + 16, { characterSpacing: 1.6 });
    doc.font(F.HB).fontSize(11.5).fillColor(PALETTE.navy).text(name || '—', x + 14, top + 31, { width: cw - 28 });
    if (sub) doc.font(F.T).fontSize(7.8).fillColor(PALETTE.text).text(sub, x + 14, doc.y + 3, { width: cw - 28 });
    let py = Math.max(doc.y + 10, top + 72);
    doc.save().moveTo(x + 14, py - 5).lineTo(x + cw - 14, py - 5).lineWidth(0.4).strokeColor(PALETTE.line).stroke().restore();
    for (const [k, val, bold] of pairs) {
      if (!has(val)) continue;
      doc.font(F.T).fontSize(7.6).fillColor(PALETTE.muted).text(`${k}:`, x + 14, py, { width: 90, lineBreak: false });
      doc.font(bold ? F.TB : F.T).fontSize(7.8).fillColor(bold ? PALETTE.navy : PALETTE.text).text(String(val), x + 104, py, { width: cw - 118, lineBreak: false });
      py += 13;
    }
  };
  block(M, 'To:', PALETTE.navy, v.customer.name, v.customer.address, [
    ['Kind Attention', v.customer.attention], ['Email', v.customer.email], ['Contact No', v.customer.phone], ['GSTIN', v.customer.gstin],
  ]);
  block(M + cw, 'SALES REPRESENTATIVE', PALETTE.orange, v.rep.name, v.company.name, [
    ['Email', v.rep.email], ['Phone', v.rep.phone], [`${v.refLabel.charAt(0)}${v.refLabel.slice(1).toLowerCase()} Ref`, v.number, true],
    ['Date', v.date], ['Valid Till', v.validUntil, true],
  ]);
  y = top + cardH + 26;

  /* Greetings */
  if (v.content.greetingTitle || v.content.greeting?.length) {
    y = sectionHeading(doc, v.content.greetingTitle || 'Greetings', y);
    for (const p of v.content.greeting || []) y = para(doc, p, y);
    y += 6;
  }

  /* Commercial summary */
  y = sectionHeading(doc, 'COMMERCIAL SUMMARY', y);
  if (v.content.summary) y = para(doc, v.content.summary, y);
  const colours = [PALETTE.navy, PALETTE.green, PALETTE.orange, PALETTE.navy, PALETTE.green, PALETTE.orange];
  v.annexures.forEach((a, i) => {
    const rh = 25;
    if (y + rh > limit(doc)) return;
    doc.save().rect(M, y, 104, rh).fill(PALETTE.light).restore();
    doc.save().rect(M, y, W - 2 * M, rh).lineWidth(0.5).strokeColor(PALETTE.line).stroke().restore();
    doc.save().rect(M, y, 2.4, rh).fill(colours[i % colours.length]).restore();
    doc.font(F.HM).fontSize(8.2).fillColor(PALETTE.navy).text(`Annexure ${a.letter}`, M, y + 8, { width: 104, align: 'center', characterSpacing: 0.6 });
    doc.font(F.HM).fontSize(8.2).fillColor(PALETTE.text).text(a.title.toUpperCase(), M + 118, y + 8, { width: W - 2 * M - 130, characterSpacing: 0.6, lineBreak: false });
    y += rh;
  });
}

function about(doc, v) {
  const c = v.content;
  if (!c.about?.length && !c.capabilities?.length) return false;
  doc.addPage();
  let y = pageTitle(doc, c.aboutTitle || 'About Us', { size: 21 });
  for (const p of c.about || []) y = para(doc, p, y);
  if (c.capabilities?.length) {
    y += 8;
    doc.font(F.H).fontSize(10.5).fillColor(PALETTE.navy).text(c.capabilitiesTitle || 'Key Capabilities:', M, y, { characterSpacing: 1.6 });
    y = doc.y + 10;
    const W = doc.page.width;
    const top = y;
    for (const cap of c.capabilities) {
      const rh = 26;
      doc.save().rect(M, y, W - 2 * M, rh).fill(PALETTE.light).restore();
      doc.save().moveTo(M, y + rh).lineTo(W - M, y + rh).lineWidth(0.4).strokeColor('#FFFFFF').stroke().restore();
      doc.font(F.TB).fontSize(9).fillColor(PALETTE.orange).text('-', M + 14, y + 8);
      doc.font(F.T).fontSize(8.6).fillColor(PALETTE.text).text(cap, M + 40, y + 8.5, { width: W - 2 * M - 54, lineBreak: false });
      y += rh;
    }
    doc.save().rect(M, top, 2.4, y - top).fill(PALETTE.green).restore();
  }
  return true;
}

function commercials(doc, v, letter) {
  doc.addPage();
  const W = doc.page.width;
  let y = pageTitle(doc, 'COMMERCIALS', { eyebrow: `Annexure ${letter}`, size: 21 });
  const cols = [
    { k: 'sno', label: 'S.No', w: 42, align: 'center' },
    { k: 'part', label: 'PARTICULARS', w: null, align: 'left' },
    { k: 'qty', label: 'Qty', w: 62, align: 'center' },
    { k: 'rate', label: 'Unit Rate', w: 104, align: 'right' },
    { k: 'amt', label: 'Taxable Amount', w: 104, align: 'right' },
  ];
  const fixed = cols.reduce((s, c) => s + (c.w || 0), 0);
  let cx = M;
  for (const c of cols) { c.w = c.w || W - 2 * M - fixed; c.x = cx; cx += c.w; }

  const head = () => {
    doc.save().rect(M, y, W - 2 * M, 30).fill(PALETTE.navy).restore();
    for (const c of cols) {
      doc.font(F.HM).fontSize(7.6).fillColor('#FFFFFF').text(c.label, c.x + 10, y + 11, { width: c.w - 20, align: c.align, characterSpacing: 1 });
    }
    y += 30;
  };
  head();

  v.lines.forEach((l, i) => {
    const pw = cols[1].w - 22;
    const titleH = doc.font(F.HB).fontSize(10).heightOfString(l.title || '—', { width: pw });
    const descH = has(l.description) ? doc.font(F.T).fontSize(7.6).heightOfString(l.description, { width: pw, lineGap: 2 }) : 0;
    const rh = Math.max(46, titleH + descH + 28);
    if (y + rh > limit(doc)) { doc.addPage(); y = HEADER_H + 24; head(); }

    doc.save().rect(M, y, W - 2 * M, rh).lineWidth(0.5).strokeColor(PALETTE.line).stroke().restore();
    for (const c of cols.slice(1)) doc.save().moveTo(c.x, y).lineTo(c.x, y + rh).lineWidth(0.5).strokeColor(PALETTE.line).stroke().restore();
    doc.font(F.HB).fontSize(10).fillColor(PALETTE.navy).text(String(i + 1), cols[0].x, y + 12, { width: cols[0].w, align: 'center' });
    doc.font(F.HB).fontSize(10).fillColor(PALETTE.navy).text(l.title || '—', cols[1].x + 11, y + 11, { width: pw });
    if (has(l.description)) doc.font(F.T).fontSize(7.6).fillColor(PALETTE.text).text(l.description, cols[1].x + 11, doc.y + 4, { width: pw, lineGap: 2 });
    doc.font(F.T).fontSize(8).fillColor(PALETTE.text).text(`${l.qtyText}`, cols[2].x, y + 13, { width: cols[2].w, align: 'center' });
    doc.text(`${v.currency} ${money(l.rate)}`, cols[3].x + 6, y + 13, { width: cols[3].w - 14, align: 'right' });
    doc.font(F.TB).fillColor(PALETTE.navy).text(`${v.currency} ${money(l.amount)}`, cols[4].x + 6, y + 13, { width: cols[4].w - 14, align: 'right' });
    y += rh;
  });

  /* Totals */
  const labelW = cols[4].x - M;
  const rows = [['Taxable Amount', money(v.totals.taxable)]];
  if (v.totals.igst > 0) rows.push([`Total IGST Amount`, money(v.totals.igst)]);
  else if (v.totals.cgst > 0 || v.totals.sgst > 0) rows.push(['Total CGST Amount', money(v.totals.cgst)], ['Total SGST Amount', money(v.totals.sgst)]);
  else rows.push(['GST', 'Extra as applicable']); // never "0.00" on a quote that carries no tax
  for (const [k, val] of [...rows, ...(v.totals.freight ? [['Freight', money(v.totals.freight)]] : []), ...(v.totals.roundOff ? [['Round off', money(v.totals.roundOff)]] : [])]) {
    if (y + 30 > limit(doc)) { doc.addPage(); y = HEADER_H + 24; }
    doc.save().rect(M, y, labelW, 30).fill(PALETTE.light).rect(M, y, W - 2 * M, 30).lineWidth(0.5).strokeColor(PALETTE.line).stroke().restore();
    doc.font(F.T).fontSize(8.6).fillColor(PALETTE.text).text(k, M, y + 10, { width: labelW - 14, align: 'right' });
    doc.font(F.TB).fontSize(8.6).fillColor(PALETTE.navy).text(val, cols[4].x + 6, y + 10, { width: cols[4].w - 14, align: 'right' });
    y += 30;
  }
  if (y + 40 > limit(doc)) { doc.addPage(); y = HEADER_H + 24; }
  doc.save().rect(M, y, W - 2 * M, 40).fill(PALETTE.navy).restore();
  doc.font(F.HM).fontSize(11).fillColor('#FFFFFF').text('Grand Total', M, y + 13, { width: labelW - 14, align: 'right', characterSpacing: 2 });
  doc.font(F.HB).fontSize(13).fillColor('#FFFFFF').text(money(v.totals.grand), cols[4].x - 40, y + 11, { width: cols[4].w + 26, align: 'right' });
  y += 40;
  if (v.totals.amountInWords) {
    doc.font(F.T).fontSize(7.8).fillColor(PALETTE.muted).text(`Amount in words: ${v.totals.amountInWords}`, M, y + 8, { width: W - 2 * M });
    y = doc.y;
  }

  /* Signatory */
  y += 30;
  if (y + 110 > limit(doc)) { doc.addPage(); y = HEADER_H + 30; }
  doc.font(F.HB).fontSize(9).fillColor(PALETTE.navy).text(`FOR ${v.company.name.toUpperCase()}`, M, y, { characterSpacing: 1.4 });
  y = doc.y + 8;
  if (v.signature) {
    try { doc.image(v.signature, M, y, { fit: [130, 40] }); } catch { /* ignore */ }
    y += 46;
  } else {
    y += 24;
  }
  doc.save().moveTo(M, y).lineTo(M + 190, y).lineWidth(0.5).strokeColor(PALETTE.line).stroke().restore();
  doc.font(F.HB).fontSize(11).fillColor(PALETTE.navy).text(v.rep.name || v.company.signatory || '', M, y + 12);
  if (v.rep.email) doc.font(F.T).fontSize(8).fillColor(PALETTE.text).text(v.rep.email, M, doc.y + 2);
}

function terms(doc, v, letter) {
  if (!v.terms.length && !has(v.notes)) return false;
  doc.addPage();
  const W = doc.page.width;
  let y = pageTitle(doc, 'Terms & Conditions', { eyebrow: `Annexure ${letter}`, size: 21 });
  const nW = 34;
  const hW = 128;
  const bW = W - 2 * M - nW - hW;
  v.terms.forEach((t, i) => {
    const bodyH = doc.font(F.T).fontSize(8.4).heightOfString(t.text, { width: bW - 26, lineGap: 2.6 });
    const headH = doc.font(F.H).fontSize(8).heightOfString((t.heading || '').toUpperCase(), { width: hW - 26, characterSpacing: 0.8 });
    const rh = Math.max(34, bodyH + 22, headH + 22);
    if (y + rh > limit(doc)) { doc.addPage(); y = HEADER_H + 24; }
    doc.save().rect(M, y, nW, rh).fill(PALETTE.navy).restore();
    doc.save().rect(M + nW, y, hW, rh).fill('#F1F5FB').restore();
    doc.save().rect(M, y, W - 2 * M, rh).lineWidth(0.5).strokeColor(PALETTE.line).stroke().restore();
    doc.save().moveTo(M + nW + hW, y).lineTo(M + nW + hW, y + rh).lineWidth(0.5).strokeColor(PALETTE.line).stroke().restore();
    doc.font(F.HB).fontSize(9).fillColor('#FFFFFF').text(String(i + 1), M, y + 11, { width: nW, align: 'center' });
    doc.font(F.H).fontSize(8).fillColor(PALETTE.navy).text((t.heading || '').toUpperCase(), M + nW + 13, y + 11, { width: hW - 26, characterSpacing: 0.8 });
    doc.font(F.T).fontSize(8.4).fillColor(PALETTE.text).text(t.text, M + nW + hW + 13, y + 11, { width: bW - 26, lineGap: 2.6 });
    y += rh;
  });

  if (has(v.notes)) {
    y += 22;
    const nh = doc.font(F.T).fontSize(8.4).heightOfString(v.notes, { width: W - 2 * M - 40, lineGap: 2.6 }) + 44;
    if (y + nh > limit(doc)) { doc.addPage(); y = HEADER_H + 24; }
    doc.save().rect(M, y, W - 2 * M, nh).fill(PALETTE.light).restore();
    doc.save().rect(M, y, 2.4, nh).fill(PALETTE.orange).restore();
    doc.font(F.H).fontSize(8.6).fillColor(PALETTE.navy).text('Special Notes', M + 20, y + 14, { characterSpacing: 1.4 });
    doc.font(F.T).fontSize(8.4).fillColor(PALETTE.text).text(v.notes, M + 20, doc.y + 6, { width: W - 2 * M - 40, lineGap: 2.6 });
  }
  return true;
}

function technical(doc, v, letter) {
  if (!v.technical.length) return false;
  doc.addPage();
  const W = doc.page.width;
  let y = pageTitle(doc, 'Technical / Product Specifications', { eyebrow: `Annexure ${letter}`, size: 18 });
  for (const block of v.technical) {
    if (block.title) {
      if (y + 40 > limit(doc)) { doc.addPage(); y = HEADER_H + 24; }
      doc.font(F.HB).fontSize(10).fillColor(PALETTE.navy).text(block.title, M, y);
      y = doc.y + 6;
    }
    if (has(block.text)) {
      const h = doc.font(F.T).fontSize(8.4).heightOfString(block.text, { width: W - 2 * M - 36, lineGap: 2.6 }) + 28;
      if (y + h > limit(doc)) { doc.addPage(); y = HEADER_H + 24; }
      doc.save().rect(M, y, W - 2 * M, h).fill(PALETTE.light).restore();
      doc.save().rect(M, y, 2.4, h).fill(PALETTE.navy).restore();
      doc.font(F.T).fontSize(8.4).fillColor(PALETTE.text).text(block.text, M + 18, y + 14, { width: W - 2 * M - 36, lineGap: 2.6 });
      y += h + 10;
    }
    if (block.rows?.length) {
      for (const [k, val] of block.rows) {
        const rh = Math.max(22, doc.font(F.T).fontSize(8.2).heightOfString(String(val), { width: W - 2 * M - 200 }) + 12);
        if (y + rh > limit(doc)) { doc.addPage(); y = HEADER_H + 24; }
        doc.save().rect(M, y, 180, rh).fill('#F1F5FB').rect(M, y, W - 2 * M, rh).lineWidth(0.5).strokeColor(PALETTE.line).stroke().restore();
        doc.font(F.TB).fontSize(8.2).fillColor(PALETTE.navy).text(k, M + 10, y + 6, { width: 164 });
        doc.font(F.T).fontSize(8.2).fillColor(PALETTE.text).text(String(val), M + 192, y + 6, { width: W - 2 * M - 204 });
        y += rh;
      }
      y += 12;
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
      if (isHead) doc.save().rect(M, y, W - 2 * M, hgt).fill(PALETTE.navy).restore();
      r.forEach((cell, ci) => {
        doc.font(isHead ? F.TB : F.T).fontSize(fs_).fillColor(isHead ? '#FFFFFF' : PALETTE.text)
          .text(String(cell ?? ''), M + ci * colW + 5, y + 5, { width: colW - 10 });
      });
      doc.save().rect(M, y, W - 2 * M, hgt).lineWidth(0.4).strokeColor(PALETTE.line).stroke().restore();
      y += hgt;
    };
    sheet.rows.forEach((r, i) => drawRow(r, i === 0));
    if (sheet.truncated) {
      doc.font(F.T).fontSize(7).fillColor(PALETTE.muted).text(`Showing the first ${sheet.rows.length - 1} rows. The full sheet is available on request.`, M, y + 8);
    }
  }
}

function closing(doc, v) {
  doc.addPage();
  const W = doc.page.width;
  let y = HEADER_H + 40;
  for (const p of v.content.closing || []) y = para(doc, p, y);
  y += 14;
  doc.font(F.HM).fontSize(11).fillColor(PALETTE.navy).text('Thanks and Regards,', M, y);
  y = doc.y + 18;
  doc.font(F.HB).fontSize(10).fillColor(PALETTE.navy).text(`For ${v.company.name.toUpperCase()}`, M, y, { characterSpacing: 1.4 });
  y = doc.y + 10;
  if (v.signature) { try { doc.image(v.signature, M, y, { fit: [130, 40] }); y += 46; } catch { /* ignore */ } }
  if (v.company.signatory) {
    doc.font(F.HB).fontSize(10).fillColor(PALETTE.navy).text(v.company.signatory, M, y + 6);
    if (v.company.signatoryDesignation) doc.font(F.T).fontSize(8).fillColor(PALETTE.muted).text(v.company.signatoryDesignation, M, doc.y + 2);
  }
  titleUnderline(doc, W / 2, doc.y + 40);
}

/* -------------------------------------------------------------------------- *
 * Entry
 * -------------------------------------------------------------------------- */

/**
 * @param {object} view       see documentPdf.quotationView()
 * @param {object} opts
 * @param {number} opts.insertPages      pages of attached PDFs that will be merged in
 *                                       before the closing page (for "x / y" numbering)
 * @returns {{ buffer: Buffer, closingIndex: number, pages: number }}
 */
export async function renderNemrQuotation(view, { insertPages = 0 } = {}) {
  const { default: PDFDocument } = await import('pdfkit');
  const doc = new PDFDocument({
    size: 'A4',
    margins: { top: HEADER_H + 10, left: M, right: M, bottom: FOOTER_H + 14 },
    bufferPages: true,
    info: { Title: `${view.title} ${view.number}`, Author: view.company.name, Subject: `${view.title} for ${view.customer.name || ''}`, Creator: 'Aure ERP' },
  });
  registerFonts(doc);

  /* Furniture under every page's content: watermark first, header on top of it. */
  const furnish = () => { watermark(doc, view); header(doc, view); };
  doc.on('pageAdded', furnish);
  furnish();

  cover(doc, view);
  about(doc, view);
  const L = Object.fromEntries(view.annexures.map((a) => [a.key, a.letter]));
  commercials(doc, view, L.commercials);
  if (L.terms) terms(doc, view, L.terms);
  if (L.technical) technical(doc, view, L.technical);
  for (const a of view.annexures.filter((x) => x.kind === 'sheet')) sheetAnnexure(doc, view, a);

  const beforeClosing = doc.bufferedPageRange().count;
  closing(doc, view);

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

export default { renderNemrQuotation, PALETTE };
