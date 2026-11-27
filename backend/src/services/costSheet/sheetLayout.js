import XLSX from 'xlsx';

/**
 * Where a costing sheet keeps what (round 104).
 *
 * The importer used to accept exactly one layout: "Item Description" in C1, "LP" in J1, "Amount" in
 * L1, every other field in a fixed column. A title row above the table, a heading written
 * "Description" or "List Price", a "Remarks" column added after Make — any of them and the whole
 * workbook was refused with "No panel costing sheet was found".
 *
 * Now each sheet is read the way a person reads it:
 *
 *   1. Find the header row (anywhere in the first 40 rows) and recognise each column by what its
 *      heading means — "Description", "Particulars", "Item Description"; "LP", "List Price",
 *      "Rate", "Unit Price"; "Disc %", "Discount"; "Amount", "Amount (Rs)", "Net Amount"; …
 *   2. If the costing department's enclosure and busbar block is there (H / W heights, the section
 *      columns, the P R B T L busbar letters), find it by those markers, wherever it now starts.
 *   3. Lay the sheet out again in the reference layout — cells moved, and every formula re-pointed
 *      the way Excel re-points it when columns or rows are inserted — so the costing reader and its
 *      checks run unchanged on any arrangement. Every message still names the cell in the person's
 *      own sheet.
 *
 * A sheet with HSN / GST columns reads like a price list or an invoice: it is offered only when
 * the workbook has no costing sheet at all, and says so. A sheet whose rows point at other sheets'
 * totals is the summary.
 */

const { decode_col: colNum, encode_col: colName, decode_cell, decode_range, encode_range } = XLSX.utils;
const MAX_COL = 16383; // XFD
const SPARE = colNum('ZA');
const HEADER_ROWS = 40;
const SCAN_COLS = 120;

/** "Amount (Rs.)" → "amount rs"; "Dis%" → "dis"; "Catalogue No./ Type" → "catalogue no type". */
export const norm = (x) => String(x ?? '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();

/* Each field: its patterns, best first (the rank decides between two columns that both qualify). */
const FIELD = {
  description: [/^(item )?desc(r|ription)?( of (the )?(goods|items?|materials?|works?|supply|equipments?|products?|services?))?$/, /^particulars?( of .*)?$/, /^(materials?|items?|products?|components?|equipment) (description|details|name|specifications?)$/, /^specifications?$/, /^name of (the )?(item|material|product)s?$/, /^details?$/],
  descriptionWeak: [/^(item|material|product|component|equipment)s?$/],
  itemKey: [/^(item|item code|code|item type|type of item|component|category|group)$/],
  sno: [/^(s|sr|sl|ser|serial|item)? ?no$/, /^(s|sr|sl) ?n$/, /^(sno|srno|slno|sn)$/],
  qty: [/^(qty|qnty|qnt|qtty|quantity|quantities)( nos| pcs| reqd| required| per (panel|set|unit|feeder))?$/, /^(nos|no of (nos|units|pcs)|req qty|reqd qty|required qty)$/],
  uom: [/^(uom|u o m|unit|units|u m|unit of measure(ment)?)$/],
  make: [/^(make|makes|brand|manufacturer|mfr|mfg|oem|make brand|preferred make|make model)$/],
  catalogue: [/^(cat|catalogue|catalog|cat no|catalogue no|catalog no|catalogue number|catalogue no type|cat no type|cat ref|part no|part number)$/, /^(model|model no|type|type no|ref no|reference)$/],
  totalQty: [/^(total qty|total quantity|tot qty|total nos|qty total)$/],
  listPrice: [/^(lp|l p|list price|list rate|lp rs|lp per unit|lp each)$/, /^(rate|rates|unit rate|rate each|rate per unit|rate rs|rate inr|basic rate|rate unit)$/, /^(unit price|price|basic price|price per unit|price rs|mrp|unit cost|cost per unit)$/],
  discount: [/^(dis|disc|discount)( percent| rate)?$/, /^(less|less percent)$/],
  amount: [/^(amount|amt)( rs| inr| in rs| rs ps)?$/, /^(net amount|amount after discount|net price|extended price)$/, /^taxable value$/, /^(total amount|total price)$/, /^(value|net value|total cost|net cost|cost)$/, /^total value$/],
};
const TAX = /(^| )(hsn|sac|gst|igst|cgst|sgst|tax|taxable)( |$)/;
export const LABEL = {
  description: 'Description', itemKey: 'Item', sno: 'S. No.', qty: 'Qty', uom: 'Unit', make: 'Make', catalogue: 'Catalogue no.',
  totalQty: 'Total qty', listPrice: 'List price', discount: 'Discount', amount: 'Amount',
};
/* Where each field sits in the reference layout (the costing department's LEH HOTEL workbook). */
const CANON = { sno: 'A', itemKey: 'B', description: 'C', qty: 'D', uom: 'E', make: 'F', catalogue: 'H', totalQty: 'I', listPrice: 'J', discount: 'K', amount: 'L' };
const PRIORITY = ['description', 'amount', 'listPrice', 'qty', 'discount', 'uom', 'make', 'catalogue', 'totalQty', 'sno', 'itemKey'];

const rankOf = (field, t) => {
  const list = FIELD[field];
  for (let i = 0; i < list.length; i += 1) if (list[i].test(t)) return i;
  return -1;
};
const cellText = (ws, r, c) => {
  const cell = ws[XLSX.utils.encode_cell({ r: r - 1, c })];
  if (!cell || cell.t === 'e' || cell.v == null) return '';
  return typeof cell.v === 'string' ? cell.v : '';
};
function bounds(ws) {
  const ref = ws?.['!ref'];
  if (!ref) return { rows: 0, cols: 0 };
  const r = decode_range(ref);
  return { rows: r.e.r + 1, cols: Math.min(r.e.c + 1, SCAN_COLS) };
}

/** One header row's reading: which column holds which field. */
function readHeaderRow(ws, r, cols) {
  const found = {}; // field → [{ c, rank, header }]
  let tax = false;
  const texts = [];
  for (let c = 0; c < cols; c += 1) {
    const raw = cellText(ws, r, c);
    const t = norm(raw);
    if (!t) continue;
    texts.push({ c, raw: String(raw).replace(/\s+/g, ' ').trim(), t });
    if (TAX.test(t)) tax = true;
    for (const field of Object.keys(FIELD)) {
      const rank = rankOf(field, t);
      if (rank >= 0) (found[field] ||= []).push({ c, rank, header: String(raw).replace(/\s+/g, ' ').trim() });
    }
    if (t === 'total') (found.total ||= []).push({ c, rank: 0, header: String(raw).trim() });
    if (raw.trim() === '#') (found.sno ||= []).push({ c, rank: 0, header: '#' });
  }
  /* A tax sheet's amount is its taxable value, not the total with GST. */
  if (tax && found.amount) found.amount = found.amount.map((x) => (/taxable/.test(norm(x.header)) ? { ...x, rank: -1 } : x));
  const pick = (list, taken) => (list || []).filter((x) => !taken.has(x.c)).sort((a, b) => a.rank - b.rank || a.c - b.c)[0] || null;
  const taken = new Set();
  const map = {};
  /* "Item" is the description when there is no description column, the item key when there is. */
  if (!found.description && found.descriptionWeak) { found.description = found.descriptionWeak; found.itemKey = (found.itemKey || []).filter((x) => !found.descriptionWeak.some((d) => d.c === x.c)); }
  /* A bare "Total" heading is the total quantity when the sheet also has an Amount column, the amount when not. */
  if (found.total) {
    if (found.amount) { if (!found.totalQty) found.totalQty = found.total; } else found.amount = found.total.map((x) => ({ ...x, rank: 9 }));
  }
  for (const field of PRIORITY) {
    const p = pick(found[field], taken);
    if (p) { map[field] = p; taken.add(p.c); }
  }
  const valid = Boolean(map.description && (map.amount || map.listPrice));
  const costingFields = ['discount', 'make', 'catalogue', 'totalQty'].filter((k) => map[k]).length + (map.listPrice && map.listPrice.rank === 0 ? 1 : 0);
  const score = valid ? Object.keys(map).length + costingFields * 0.5 + (map.qty ? 1 : 0) : 0;
  return { row: r, map, tax, valid, score, texts };
}

/** How many rows under the header look like costed lines (a description and a number to cost with). */
function countLines(ws, hr, map, rows) {
  let n = 0;
  for (let r = hr + 1; r <= Math.min(rows, hr + 2000); r += 1) {
    const d = norm(cellText(ws, r, map.description.c));
    if (!d) continue;
    const numAt = (f) => {
      if (!map[f]) return false;
      const cell = ws[XLSX.utils.encode_cell({ r: r - 1, c: map[f].c })];
      return Boolean(cell && (cell.t === 'n' || cell.f || (typeof cell.v === 'string' && /\d/.test(cell.v))));
    };
    if (numAt('amount') || numAt('listPrice') || numAt('qty')) n += 1;
    if (n >= 3) break;
  }
  return n;
}

/**
 * What a sheet is and where its fields are.
 *   { kind: 'cost' | 'price' | 'none', headerRow, map, right, reason, columns }
 */
export function analyseSheet(ws) {
  const { rows, cols } = bounds(ws);
  if (!rows) return { kind: 'none', reason: 'the sheet is empty' };
  let best = null;
  let near = null; // the best row that is not a full header, for the explanation
  for (let r = 1; r <= Math.min(rows, HEADER_ROWS); r += 1) {
    const h = readHeaderRow(ws, r, cols);
    if (h.valid && (!best || h.score > best.score)) best = h;
    if (!h.valid && Object.keys(h.map).length && (!near || Object.keys(h.map).length > Object.keys(near.map).length)) near = h;
  }
  if (!best) {
    const seen = near ? Object.keys(near.map).map((k) => `${LABEL[k]} (${colName(near.map[k].c)}${near.row})`).join(', ') : '';
    return {
      kind: 'none',
      reason: near
        ? `row ${near.row} has ${seen} but no ${near.map.description ? 'price or amount' : 'description'} column`
        : `no row in the first ${HEADER_ROWS} has a description column and a price or amount column`,
    };
  }
  if (!countLines(ws, best.row, best.map, rows)) return { kind: 'none', reason: `the header is on row ${best.row}, but no priced line follows it` };
  const right = rightBlock(ws, best.row, best.map, rows, cols);
  return {
    kind: best.tax ? 'price' : 'cost', headerRow: best.row, map: best.map, right,
    columns: PRIORITY.filter((k) => best.map[k]).map((k) => ({ field: k, label: LABEL[k], column: colName(best.map[k].c), header: best.map[k].header })),
  };
}

/*
 * The enclosure and busbar block of the costing workbook, right of the Amount column: the height
 * and depth letters ("H" "W" "B" "R" "O" … "F") on the header row, the section columns after them,
 * and the busbar letters "P R B T L" on the busbar heading row. Found by those markers, not by
 * position, so an inserted column moves them and nothing breaks.
 */
function rightBlock(ws, hr, map, rows, cols) {
  if (!map.amount) return null;
  const a = map.amount.c;
  const up = (r, c) => cellText(ws, r, c).trim().toUpperCase();
  let h = null;
  for (let c = a + 1; c < cols - 1; c += 1) if (up(hr, c) === 'H' && up(hr, c + 1) === 'W') { h = c; break; }
  let p = null;
  for (let r = hr + 1; r <= Math.min(rows, hr + 40) && p == null; r += 1) {
    for (let c = a + 1; c < cols - 6; c += 1) {
      if (up(r, c) === 'P' && up(r, c + 2) === 'R' && up(r, c + 4) === 'B' && up(r, c + 6) === 'T') { p = c; break; }
    }
  }
  if (h == null && p == null) return null;
  /* Anchors: Amount → L, the busbar "P" → N, the enclosure "H" → V. Columns between two anchors keep
     their distance from the nearer one on the left, as Excel would have kept them. */
  const anchors = [{ src: a, canon: colNum('L') }];
  if (p != null && p > a) anchors.push({ src: p, canon: colNum('N') });
  if (h != null && h > a) anchors.push({ src: h, canon: colNum('V') });
  anchors.sort((x, y) => x.src - y.src);
  return { anchors, enclosure: h != null, busbars: p != null };
}

/** Source column → column in the reference layout. */
function columnMapper(layout) {
  const left = new Map(Object.entries(layout.map).map(([k, x]) => [x.c, colNum(CANON[k])]));
  const right = layout.right;
  const spare = new Map();
  const amountSrc = layout.map.amount?.c ?? Infinity;
  return (c) => {
    if (left.has(c)) return left.get(c);
    if (right && c > amountSrc) {
      let at = right.anchors[0];
      for (const x of right.anchors) if (x.src <= c) at = x;
      return Math.min(MAX_COL, Math.max(0, at.canon + (c - at.src)));
    }
    if (!spare.has(c)) spare.set(c, SPARE + spare.size);
    return spare.get(c);
  };
}

/**
 * Re-points the cell references of a formula as if its sheet had been rearranged: each column
 * through `mapCol`, each row moved up by `shift`. References to other sheets ('Sheet'!A1) and text
 * in quotes are left alone; function names that look like cells (LOG10, ATAN2) are not touched.
 */
export function translateFormula(formula, mapCol, shift) {
  if (!formula) return formula;
  return String(formula).split('"').map((part, i) => (i % 2 ? part : part.replace(
    /(^|[^A-Za-z0-9_.!'$])(\$?)([A-Z]{1,3})(\$?)(\d{1,7})(?![A-Za-z0-9_(!])/g,
    (m, pre, d1, col, d2, row) => {
      const c = colNum(col);
      if (c > MAX_COL) return m;
      return `${pre}${d1}${colName(Math.min(MAX_COL, Math.max(0, mapCol(c))))}${d2}${Math.max(1, Number(row) - shift)}`;
    },
  ))).join('"');
}

/**
 * The sheet laid out as the reference layout: header on row 1, fields in their reference columns,
 * formulas re-pointed. Returns the new sheet and the way back to the person's own cell addresses.
 */
export function canonicalSheet(ws, layout) {
  const shift = layout.headerRow - 1;
  const mapCol = columnMapper(layout);
  const out = {};
  const back = new Map(); // canonical column index → source column index
  let maxR = 0; let maxC = 0;
  for (const addr of Object.keys(ws)) {
    if (addr[0] === '!') continue;
    const { r, c } = decode_cell(addr);
    if (r + 1 <= shift) continue;
    const nc = mapCol(c);
    const nr = r - shift;
    if (!back.has(nc)) back.set(nc, c);
    const cell = { ...ws[addr] };
    if (cell.f) { cell.f0 = cell.f; cell.f = translateFormula(cell.f, mapCol, shift); }
    out[XLSX.utils.encode_cell({ r: nr, c: nc })] = cell;
    if (nr > maxR) maxR = nr; if (nc > maxC) maxC = nc;
  }
  out['!ref'] = encode_range({ s: { r: 0, c: 0 }, e: { r: maxR, c: maxC } });
  const srcCol = (canonLetter) => { const c = back.get(colNum(canonLetter)); return c == null ? canonLetter : colName(c); };
  return {
    ws: out,
    /** The person's row number for a row of the laid-out sheet. */
    row: (r) => r + shift,
    /** The person's cell address for a cell of the laid-out sheet ("I12" → "J15"). */
    addr: (canonLetter, r) => `${srcCol(canonLetter)}${r + shift}`,
    col: srcCol,
  };
}

/** The identity — the sheet already is in the reference layout. */
export const sameLayout = { row: (r) => r, addr: (c, r) => `${c}${r}`, col: (c) => c };

export default { analyseSheet, canonicalSheet, translateFormula, norm, sameLayout, LABEL };
