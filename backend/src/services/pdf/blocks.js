import { bottomLimit, FONT, PALETTE } from './letterhead.js';

/**
 * Layout blocks in the quotation's design language, shared by every internal
 * document (gate pass, dispatch note, requisitions, GRN, vendor bill, work
 * order, store requisition):
 *
 *   kv          label / value pairs in columns — the document's facts
 *   table       navy header band in Poppins, light zebra rows, hairlines;
 *               repeats its header on each new page
 *   signatures  sign-off lines at the foot
 *   totals      right-aligned totals with a navy grand-total band
 */

export function kv(doc, x, y, w, pairs, cols = 3) {
  /* Row by row: a long value wraps (up to two lines) and the row grows with it, so it never runs into the next label. */
  const cw = w / cols;
  const list = pairs.filter(([, v]) => v != null && v !== '');
  let cy = y;
  for (let r = 0; r < list.length; r += cols) {
    const row = list.slice(r, r + cols);
    doc.font(FONT.BOLD).fontSize(8.4);
    const lineH = doc.currentLineHeight(true);
    const valueH = Math.max(lineH, ...row.map(([, v]) => Math.min(doc.heightOfString(String(v), { width: cw - 8 }), lineH * 2 + 1)));
    row.forEach(([k, val], i) => {
      const cx = x + i * cw;
      doc.font(FONT.REG).fontSize(6.4).fillColor(PALETTE.muted).text(String(k).toUpperCase(), cx, cy, { width: cw - 8, characterSpacing: 0.8, lineBreak: false, ellipsis: true });
      doc.font(FONT.BOLD).fontSize(8.4).fillColor(PALETTE.text).text(String(val), cx, cy + 9, { width: cw - 8, height: valueH, ellipsis: true });
    });
    cy += 9 + valueH + 6;
  }
  return Math.max(cy, y) + 4;
}

export function table(doc, x, y, w, columns, rows, { onNewPage } = {}) {
  const head = () => {
    doc.save().roundedRect(x, y, w, 20, 3).fill(PALETTE.navy).restore();
    let cx = x;
    for (const c of columns) { doc.font(FONT.HEAD).fontSize(7).fillColor('#FFFFFF').text(c.label.toUpperCase(), cx + 6, y + 6.5, { width: c.w - 12, align: c.align || 'left', characterSpacing: 0.6 }); cx += c.w; }
    y += 20;
  };
  head();
  rows.forEach((r, i) => {
    /* Measured in the font the cell is drawn in: a bold column wraps sooner, and measuring it in
       the regular face let a long description spill into the row below. */
    const h = Math.max(18, ...columns.map((c) => doc.font(c.bold ? FONT.BOLD : FONT.REG).fontSize(7.6).heightOfString(String(r[c.key] ?? ''), { width: c.w - 12 }) + 9));
    if (y + h > bottomLimit(doc) - 40) { doc.addPage(); y = onNewPage(); head(); }
    if (i % 2) doc.save().rect(x, y, w, h).fill(PALETTE.light).restore();
    let cx = x;
    for (const c of columns) { doc.font(c.bold ? FONT.BOLD : FONT.REG).fontSize(7.6).fillColor(PALETTE.text).text(String(r[c.key] ?? ''), cx + 6, y + 5, { width: c.w - 12, align: c.align || 'left' }); cx += c.w; }
    doc.save().moveTo(x, y + h).lineTo(x + w, y + h).lineWidth(0.4).strokeColor(PALETTE.line).stroke().restore();
    y += h;
  });
  return y + 8;
}

export function signatures(doc, x, y, w, labels) {
  if (y + 70 > bottomLimit(doc)) { doc.addPage(); y = doc.page.margins.top + 10; }
  const sw = w / labels.length;
  labels.forEach((l, i) => {
    const sx = x + i * sw;
    doc.save().moveTo(sx + 8, y + 46).lineTo(sx + sw - 8, y + 46).lineWidth(0.6).strokeColor(PALETTE.muted).stroke().restore();
    doc.font(FONT.REG).fontSize(6.8).fillColor(PALETTE.muted).text(l, sx + 8, y + 50, { width: sw - 16, align: 'center' });
  });
  return y + 66;
}


export function totals(doc, x, y, w, rows) {
  const tw = Math.min(290, w);
  const tx = x + w - tw;
  if (y + rows.length * 16 + 30 > bottomLimit(doc)) { doc.addPage(); y = doc.page.margins.top + 10; }
  rows.forEach(([label, value, strong], i) => {
    const last = i === rows.length - 1 && strong;
    if (last) {
      doc.save().roundedRect(tx, y, tw, 24, 3).fill(PALETTE.navy).restore();
      doc.font(FONT.HEAD).fontSize(8).fillColor('#FFFFFF').text(String(label).toUpperCase(), tx + 10, y + 8.5, { width: tw * 0.6 - 10, characterSpacing: 0.5, lineBreak: false, ellipsis: true });
      doc.font(FONT.HEAD_BOLD).fontSize(10).fillColor('#FFFFFF').text(String(value), tx + tw * 0.6, y + 7, { width: tw * 0.4 - 10, align: 'right' });
      y += 28;
    } else {
      doc.font(FONT.REG).fontSize(7.8).fillColor(PALETTE.muted).text(String(label), tx + 10, y + 3, { width: tw / 2 });
      doc.font(FONT.BOLD).fontSize(8.2).fillColor(PALETTE.text).text(String(value), tx + tw / 2, y + 3, { width: tw / 2 - 10, align: 'right' });
      doc.save().moveTo(tx, y + 16).lineTo(tx + tw, y + 16).lineWidth(0.4).strokeColor(PALETTE.line).stroke().restore();
      y += 16;
    }
  });
  return y + 6;
}
