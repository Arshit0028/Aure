/**
 * Turning attached files into quotation pages.
 *
 *   Excel → sheets read here, drawn as tables by nemrQuotation.js (so they
 *           wear the quotation's header, footer and numbering)
 *   PDF   → pages copied in by pdf-lib just before the closing page, each
 *           stamped with its annexure label and "page x / y"
 *
 * Libraries are loaded on first use: `npm i pdf-lib exceljs` in backend/.
 * A missing library is reported by name instead of crashing the server.
 */

const MAX_SHEET_ROWS = 300;
const MAX_SHEET_COLS = 12;

async function lib(name) {
  try { return await import(name); } catch {
    throw Object.assign(new Error(`The "${name}" package is not installed. In backend/, run: npm i ${name}`), { status: 500, expose: true });
  }
}

const cellText = (v) => {
  if (v == null) return '';
  if (v instanceof Date) return v.toLocaleDateString('en-IN');
  if (typeof v === 'object') {
    if ('result' in v) return cellText(v.result);
    if (v.richText) return v.richText.map((t) => t.text).join('');
    if (v.text) return String(v.text);
    if (v.hyperlink) return String(v.text || v.hyperlink);
    return '';
  }
  return String(v);
};

/** Workbook bytes → [{ name, rows: string[][], truncated }]; blank rows and columns dropped. */
export async function readWorkbook(buffer) {
  const { default: ExcelJS } = await lib('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const sheets = [];
  wb.eachSheet((ws) => {
    if (ws.state && ws.state !== 'visible') return;
    const rows = [];
    let truncated = false;
    ws.eachRow({ includeEmpty: false }, (row) => {
      if (rows.length > MAX_SHEET_ROWS) { truncated = true; return; }
      const vals = [];
      for (let c = 1; c <= Math.min(ws.columnCount || MAX_SHEET_COLS, MAX_SHEET_COLS); c += 1) vals.push(cellText(row.getCell(c).value).trim());
      if (vals.some(Boolean)) rows.push(vals);
    });
    if (!rows.length) return;
    const used = rows[0].map((_, c) => rows.some((r) => r[c])).lastIndexOf(true) + 1;
    sheets.push({ name: ws.name, rows: rows.map((r) => r.slice(0, used)), truncated });
  });
  return sheets;
}

/** Page count of a PDF, refusing what cannot be merged. */
export async function inspectPdf(buffer) {
  const { PDFDocument } = await lib('pdf-lib');
  let pdf;
  try {
    pdf = await PDFDocument.load(buffer);
  } catch (err) {
    if (/encrypt/i.test(err.message)) throw Object.assign(new Error('That PDF is password-protected. Save an unprotected copy and attach that.'), { status: 400, expose: true });
    throw Object.assign(new Error('That file could not be read as a PDF.'), { status: 400, expose: true });
  }
  return pdf.getPageCount();
}

/**
 * Inserts attached PDFs into the rendered quotation before its closing page.
 *
 * @param {Buffer} main            the quotation from nemrQuotation.js
 * @param {number} closingIndex    0-based index of the closing page in `main`
 * @param {Array}  annexures       [{ letter, title, data }] PDFs only, in order
 * @param {object} meta            { ref } — "QUOTATION LQT-00039" for the stamp
 */
export async function mergePdfAnnexures(main, closingIndex, annexures, meta) {
  if (!annexures.length) return main;
  const { PDFDocument, StandardFonts, rgb } = await lib('pdf-lib');
  const out = await PDFDocument.load(main);
  const font = await out.embedFont(StandardFonts.Helvetica);
  const bold = await out.embedFont(StandardFonts.HelveticaBold);
  const total = out.getPageCount() + (await Promise.all(annexures.map((a) => PDFDocument.load(a.data).then((p) => p.getPageCount())))).reduce((s, n) => s + n, 0);

  let at = closingIndex;
  for (const a of annexures) {
    const src = await PDFDocument.load(a.data);
    const pages = await out.copyPages(src, src.getPageIndices());
    pages.forEach((page, i) => {
      out.insertPage(at, page);
      const { width, height } = page.getSize();
      const label = `ANNEXURE ${a.letter} · ${String(a.title).toUpperCase()}${pages.length > 1 ? ` · ${i + 1}/${pages.length}` : ''}`;
      const lw = font.widthOfTextAtSize(label, 6.5);
      page.drawRectangle({ x: width - lw - 26, y: height - 20, width: lw + 14, height: 13, color: rgb(1, 1, 1), opacity: 0.9 });
      page.drawText(label, { x: width - lw - 19, y: height - 16, size: 6.5, font, color: rgb(0.055, 0.145, 0.341) });
      const num = `${at + 1} / ${total}`;
      const nw = bold.widthOfTextAtSize(num, 7.5);
      const ref = meta.ref || '';
      const rw = font.widthOfTextAtSize(ref, 5.8);
      page.drawRectangle({ x: width - Math.max(nw, rw) - 30, y: 10, width: Math.max(nw, rw) + 18, height: 24, color: rgb(1, 1, 1), opacity: 0.9 });
      page.drawText(num, { x: width - nw - 22, y: 23, size: 7.5, font: bold, color: rgb(0.055, 0.145, 0.341) });
      page.drawText(ref, { x: width - rw - 22, y: 14, size: 5.8, font, color: rgb(0.54, 0.58, 0.64) });
      at += 1;
    });
  }
  return Buffer.from(await out.save());
}

export default { readWorkbook, inspectPdf, mergePdfAnnexures };
