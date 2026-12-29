import XLSX from 'xlsx';
import { readCatalogueCell } from './catalogueIdentity.js';
import { approverNames, lotHeadingOf } from './lotMetadata.js';

/**
 * Reading Purchase's comparative sheets (Excel), as the plant prepares them:
 *
 *   Comparative Sheet SWITCHGEAR                      ← title
 *   Vendor | Location | Contact Person | Date : 29-10-2026
 *                       ABB HIMALAYA        MAGNA METAL ABB     EATON           ← supplier names (merged)
 *   S.No | Description | Qty | UOM | LP | Quoted price | Total | LP | Quoted … ← header
 *   1    | 1000A ACB…  | 1   | NOS  | …  | …            | …     | …
 *   Total of Basic Price · GST % · Total Amount with Tax · Freight · Delivery · Warranty · Payment terms
 *   Prepared By (MANOJ KUMAR)            Approved By (MR. AMARDEEP SINGH)
 *
 * Every sheet of the workbook is a comparison of its own. Columns are found by their headings, not by
 * position, so a sheet with or without the LP column, with three suppliers or four, reads the same.
 * Nothing here touches the database: these are pure functions (tested), and the figures they return
 * are the sheet's own — the import screen shows them before anything is saved.
 */

const LOWER = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/** A cell as text (dates as dd-mm-yyyy, numbers as written). */
export function text(v) {
  if (v == null) return '';
  if (v instanceof Date) return `${String(v.getDate()).padStart(2, '0')}-${String(v.getMonth() + 1).padStart(2, '0')}-${v.getFullYear()}`;
  return String(v).replace(/\s+/g, ' ').trim();
}

/** A cell as a number: ₹ 1,40,582.40 → 140582.4; "18%" → 18; "-" / "EXTRA" → null. */
export function num(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (v instanceof Date) return null;
  const s = String(v).replace(/[₹,\s]|rs\.?|inr/gi, '');
  const pct = /^(-?\d+(?:\.\d+)?)%$/.exec(s);
  if (pct) return Number(pct[1]);
  return /^-?\d+(?:\.\d+)?$/.test(s) ? Number(s) : null;
}

/** A GST rate however it is written: 0.18, 18, "18%" → 18. */
export function percentOf(v) {
  if (typeof v === 'string' && /%\s*$/.test(v)) return num(v);
  const n = num(v);
  if (n == null) return null;
  if (n > 0 && n < 1) return Math.round(n * 10000) / 100;
  return n > 0 && n <= 40 ? n : null;
}

/** A date written dd-mm-yyyy, dd/mm/yyyy, as a Date, or as an Excel day number. */
export function dateOf(v) {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v;
  if (typeof v === 'number' && v > 30000 && v < 80000) return new Date(Math.round((v - 25569) * 864e5));
  const m = /(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/.exec(String(v ?? ''));
  if (!m) return null;
  const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  const d = new Date(Date.UTC(y, Number(m[2]) - 1, Number(m[1])));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** The sheet as rows of cells, with a merged range's value in every cell it covers. */
export function gridOf(ws) {
  const start = XLSX.utils.decode_range(ws['!ref']).s;
  const g = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null, raw: true, blankrows: true });
  for (const m of ws['!merges'] || []) {
    const v = g[m.s.r - start.r]?.[m.s.c - start.c];
    if (v == null || v === '') continue;
    for (let r = m.s.r; r <= m.e.r; r += 1) {
      g[r - start.r] ||= [];
      for (let c = m.s.c; c <= m.e.c; c += 1) if (g[r - start.r][c - start.c] == null || g[r - start.r][c - start.c] === '') g[r - start.r][c - start.c] = v;
    }
  }
  return g;
}

const IS = {
  description: (s) => /^(item\s+)?description\b|^particulars?\b|^material(\s+description)?$|^item(\s+name)?$/.test(s),
  qty: (s) => /^(qty|quantity|qnty|qty\.)\b/.test(s),
  uom: (s) => /^(uom|unit|units|u\/m|unit of measure)$/.test(s),
  lot: (s) => /^(lot(\s*(no\.?|number|heading|name))?|section|group|package)$/.test(s),
  sno: (s) => /^(s\.?\s*no\.?|sr\.?\s*no\.?|sl\.?\s*no\.?|#|no\.?)$/.test(s),
  rate: (s) => /quoted|offer|unit\s*(rate|price)|\brate\b|\bprice\b/.test(s) && !/total|amount|value|^l\.?p\.?\b|list/.test(s),
  lp: (s) => /^l\.?\s?p\.?\b|list\s*price|^mrp\b/.test(s),
  total: (s) => /total|amount|value/.test(s),
  headerish: (s) => /^(quoted|price|rate|total|l\.?p\.?|amount|inr|₹|value|vendor|supplier|location|contact|capacity|date)\b/.test(s),
};

function findHeader(grid) {
  for (let r = 0; r < Math.min(grid.length, 60); r += 1) {
    const row = (grid[r] || []).map(LOWER);
    const desc = row.findIndex(IS.description);
    const qty = row.findIndex(IS.qty);
    if (desc >= 0 && qty >= 0) {
      return { row: r, desc, qty, uom: row.findIndex(IS.uom), sno: row.findIndex(IS.sno), lot: row.findIndex(IS.lot) };
    }
  }
  return null;
}

/**
 * One sheet → the comparison it holds, or { skipped: reason }.
 * Returns the sheet's suppliers (in column order), its lines with each supplier's LP / rate / total,
 * the terms per supplier, and warnings for anything that did not read cleanly.
 */
export function parseGrid(grid, sheetName = 'Sheet1', { cellAt = () => undefined, rowOffset = 0 } = {}) {
  const h = findHeader(grid);
  if (!h) return { sheetName, skipped: 'No header row with Description and Qty.' };
  const warnings = [];
  /* Two-line headings ("Quoted" / "price (INR)") read as one. */
  const next = (grid[h.row + 1] || []).map(LOWER);
  const continued = !text(grid[h.row + 1]?.[h.desc]) && num(grid[h.row + 1]?.[h.qty]) == null && next.some((s) => IS.rate(s) || IS.total(s) || IS.lp(s));
  const head = (c) => LOWER(`${text(grid[h.row]?.[c])} ${continued ? text(grid[h.row + 1]?.[c]) : ''}`);
  const firstItemRow = h.row + (continued ? 2 : 1);
  let base = Math.max(h.desc, h.qty, h.uom, h.sno, h.lot);
  const width = Math.max(...grid.slice(0, Math.min(grid.length, h.row + 40)).map((r) => (r || []).length), 0);

  const rateCols = [];
  for (let c = base + 1; c < width; c += 1) if (IS.rate(head(c))) rateCols.push(c);
  if (!rateCols.length) return { sheetName, skipped: 'No supplier price columns (Quoted price / Rate) next to the items.' };

  // Only common item columns, never a supplier-specific catalogue/ordering code.
  const alias = c => { const a = LOWER(grid[h.row]?.[c]), b = continued ? LOWER(grid[h.row + 1]?.[c]) : ''; return (a === b ? a : head(c)).replace(/[.\s_-]+/g, ''); };
  const columns = re => Array.from({ length: width }, (_, c) => c).filter(c => re.test(alias(c)));
  const catCols = columns(/^(?:cat|catalog|catalogue|manufacturerpart|mfrpart|part)(?:no|number|#)$|^(?:mpn|catalogue|catalog|catno|catalogueno|catalogno)$/);
  const makeCols = columns(/^(?:make|brand|manufacturer|mfr)$/);
  const hsnCols = columns(/^(?:hsn|sac|hsnsac|hsncode|saccode|hsnorsac)$/);
  const firstPrice = rateCols[0] - (IS.lp(head(rateCols[0] - 1)) ? 1 : 0);
  const cat = catCols.length === 1 && catCols[0] < firstPrice ? catCols[0] : -1;
  const make = makeCols.length === 1 && makeCols[0] < firstPrice ? makeCols[0] : -1;
  const hsnCol = hsnCols.length === 1 && hsnCols[0] < firstPrice ? hsnCols[0] : -1;
  const ambiguous = (catCols.length && cat < 0) || (makeCols.length && make < 0);
  if (ambiguous) warnings.push("Catalogue/make columns are repeated or supplier-specific; verify the common item identity before importing.");
  base = Math.max(base, cat, make, hsnCol);

  const vendors = rateCols.map((c, i) => {
    const lp = c - 1 > base && !rateCols.includes(c - 1) && IS.lp(head(c - 1)) ? c - 1 : null;
    // Supplier-only specifications must stay with that bid, never the shared master.
    const model = c >= 4 && c - 4 > base && IS.lp(head(c - 4)) &&
      alias(c - 3) === 'model' && catCols.includes(c - 2) && alias(c - 1) === 'discount' ? c - 3 : null;
    const total = [c + 1, c + 2].find((x) => x < width && !rateCols.includes(x) && IS.total(head(x)) && !IS.lp(head(x))) ?? null;
    let name = '';
    let nameRow = null;
    for (let r = h.row - 1; r >= Math.max(0, h.row - 10) && !name; r -= 1) {
      for (const x of [c, lp, total].filter((y) => y != null)) {
        const v = grid[r]?.[x];
        const t = text(v);
        if (t.length >= 2 && num(v) == null && !(v instanceof Date) && !IS.headerish(LOWER(t)) && !/comparative|comparison/i.test(t)) { name = t; nameRow = r; break; }
      }
    }
    return { key: `V${i + 1}`, name: name || `Supplier ${i + 1}`, nameRow, cols: { lp, rate: c, total, model }, start: lp ?? c, end: total ?? c };
  });

  /* Per-supplier rows above the header: Location, Contact person, Capacity. */
  const labelOf = (r) => {
    for (let c = 0; c <= Math.max(h.desc, 1); c += 1) { const t = text(grid[r]?.[c]); if (t) return LOWER(t); }
    return '';
  };
  const inSpan = (r, v, { numeric = false } = {}) => {
    for (let c = v.start; c <= v.end; c += 1) {
      const cell = grid[r]?.[c];
      if (cell == null || cell === '') continue;
      if (numeric) { const n = num(cell); if (n != null) return n; } else { const t = text(cell); if (t && t !== v.name) return t; }
    }
    return numeric ? null : '';
  };
  let title = '';
  let date = null;
  for (let r = 0; r < h.row; r += 1) {
    for (const cell of grid[r] || []) {
      const t = text(cell);
      if (!title && /comparative\s+(sheet|statement)|comparison\s+sheet/i.test(t)) title = t.replace(/.*?(comparative\s+(sheet|statement)|comparison\s+sheet)\s*(of|for|[-:])?\s*/i, '').trim();
      if (!date && /^date\b/i.test(t)) date = dateOf(t) || dateOf((grid[r] || [])[(grid[r] || []).indexOf(cell) + 1]);
    }
    const label = labelOf(r);
    for (const v of vendors) {
      if (/^location/.test(label)) v.location = inSpan(r, v) || undefined;
      else if (/^contact/.test(label)) v.contactPerson = inSpan(r, v) || undefined;
      else if (/^capacity/.test(label)) v.capacity = inSpan(r, v) || undefined;
    }
  }

  /* Lines, until the first total row. */
  const lines = [];
  let r = firstItemRow;
  let blanks = 0;
  let currentLot = '';
  const lotLabel = t => /^lot(?:\b|[-#])\s*.+/i.test(t) && !/\b(?:sub\s*total|total)\b/i.test(t);
  const isLotSubtotal = t => /^(?:lot\b.*\b(?:sub\s*total|total)\b|(?:sub\s*total|total)\s*(?:of|for)?\s*lot\b)/i.test(t);
  // Only scan ahead to a genuine subsequent line or explicit lot heading,
  // never through the final total/terms block.
  const moreItems = from => {
    for (let j = from; j < grid.length; j++) {
      const rr = grid[j] || [];
      const labels = rr.slice(0, Math.max(h.desc, h.sno, h.lot, 0) + 1).map(text);
      if (labels.some(t => /^(?:grand\s+total|total of basic|total amount|gst|payment terms|freight|delivery|prepared by|approved by)\b/i.test(t))) return false;
      if (labels.some(lotLabel) || (text(rr[h.desc]) && num(rr[h.qty]) > 0)) return true;
    }
    return false;
  };

  for (; r < grid.length; r += 1) {
    const row = grid[r] || [];
    const desc = text(row[h.desc]);
    const qty = num(row[h.qty]);
    const labels = row.slice(0, Math.max(h.desc, h.sno, h.lot, 0) + 1).map(text);
    const anyRate = vendors.some((v) => num(row[v.cols.rate]) != null);
    const anyAmount = vendors.some(v => [v.cols.lp, v.cols.total].filter(c => c != null).some(c => num(row[c]) != null));
    const section = labels.find(lotLabel);
    if (qty == null && !anyRate && !anyAmount && section) {
      currentLot = lotHeadingOf(section); blanks = 0; continue;
    }
    if (qty == null && currentLot && (labels.some(isLotSubtotal) || labels.some(t => /^sub\s*total\b/i.test(t))) && moreItems(r + 1)) {
      blanks = 0; continue;
    }
    /* The final total begins the footer; lot subtotals are not item lines. */
    if (qty == null && labels.some(t => /^(grand\s+)?total\b|^sub\s*total|total of basic/.test(LOWER(t)))) break;
    if (!desc && qty == null && !anyRate) { blanks += 1; if (blanks >= 3 && lines.length && !moreItems(r + 1)) break; continue; }
    blanks = 0;
    if (!desc) { warnings.push(`Row ${r + 1}: a quantity or rate without a description — skipped.`); continue; }
    if (!(qty > 0)) { warnings.push(`Row ${r + 1} (“${desc.slice(0, 40)}”): no quantity — skipped.`); continue; }
    if (h.lot >= 0 && text(row[h.lot])) currentLot = lotHeadingOf(text(row[h.lot]));
    const quotes = vendors.map((v) => {
      const lp = v.cols.lp != null ? num(row[v.cols.lp]) : null;
      const rawRate = num(row[v.cols.rate]);
      let rate = rawRate;
      let total = v.cols.total != null ? num(row[v.cols.total]) : null;
      if (rate == null && total > 0) rate = Math.round((total / qty) * 100) / 100;
      if (total == null && rate != null) total = Math.round(rate * qty * 100) / 100;
      const col = v.cols.model;
      const model = col == null ? '' : readCatalogueCell(row[col], cellAt(r,col)).value;
      const code = col == null ? '' : readCatalogueCell(row[col+1], cellAt(r,col+1)).value;
      const offer = [model, code && 'Cat. ' + code].filter(Boolean).join(' · ');
      const included = rate === 0 && (total == null || total === 0) &&
        /\bINCLUDED$/i.test(model) && !/\b(?:not|never|isn.t)\s+included$/i.test(model);
      if (included) return { vendor:v.key, offer, included:true, rate:0, total:0 };
      /* An explicit 0 in the supplier's rate column marks a zero-rate item:
         keep rate 0 so it never raises an error and is excluded when raising a PO.
         Blank cells remain unquoted (an empty supplier column shows ₹0 totals). */
      if (rawRate === 0 && (total == null || total === 0)) {
        return { vendor: v.key, ...(offer ? { offer } : {}), ...(lp != null ? { listPrice: lp } : {}), rate: 0, total: 0 };
      }
      if (!(rate > 0)) { rate = null; total = null; }
      return { vendor: v.key, ...(offer ? {offer} : {}), listPrice: lp ?? undefined, rate: rate ?? undefined, total: total ?? undefined };
    });
    const codeCell = cat >= 0 ? readCatalogueCell(row[cat], cellAt(r, cat)) : { value: "" };
    const makeCell = make >= 0 ? readCatalogueCell(row[make], cellAt(r, make), 100) : { value: "" };
    const rawHsn = hsnCol >= 0 ? text(row[hsnCol]).replace(/[\s.-]+/g, '') : '';
    const sheetHsn = /^\d{4,8}$/.test(rawHsn) ? rawHsn : '';
    const catalogueReview = [ambiguous && "Multiple or supplier-specific catalogue/make columns: verify item identity.", codeCell.review, makeCell.review].filter(Boolean).join(" ");
    lines.push({ row: r + 1 + rowOffset, ...(codeCell.value ? { catalogueNo: codeCell.value } : {}), ...(makeCell.value ? { catalogueMake: makeCell.value } : {}), ...(sheetHsn ? { sheetHsn } : {}), ...(catalogueReview ? { catalogueReview } : {}), sno: text(h.sno >= 0 ? row[h.sno] : '') || String(lines.length + 1), description: desc.slice(0, 500), ...(lotHeadingOf(h.lot >= 0 ? text(row[h.lot]) || currentLot : currentLot) ? { lotHeading: lotHeadingOf(h.lot >= 0 ? text(row[h.lot]) || currentLot : currentLot) } : {}), quantity: qty, uom: text(h.uom >= 0 ? row[h.uom] : '').toUpperCase().slice(0, 20) || 'NOS', quotes });
  }

  /* The footer: totals, GST, and each supplier's terms. */
  let gstPct = null;
  let preparedBy = '';
  let approvedBy = '';
  const printedApprovers = [];
  const firstStart = Math.min(...vendors.map((v) => v.start));
  const footLabel = (row) => {
    for (let c = 0; c < firstStart; c += 1) { const t = text(row[c]); if (t && !/^\d+(\.\d+)?%?$/.test(t)) return LOWER(t); }
    return '';
  };
  const person = (t, word) => {
    const m = new RegExp(`${word}\\s*by\\s*[:\\-]?\\s*\\(?\\s*([A-Za-z][A-Za-z .]{1,60}?)\\s*\\)?$`, 'i').exec(t);
    return m ? m[1].trim() : '';
  };
  for (let f = r; f < Math.min(grid.length, r + 25); f += 1) {
    const row = grid[f] || [];
    const label = footLabel(row);
    for (const cell of row) {
      const t = text(cell);
      if (!preparedBy && /prepared\s*by/i.test(t)) preparedBy = person(t, 'prepared') || text(grid[f + 1]?.[row.indexOf(cell)]).replace(/[()]/g, '').trim();
      if (/approved\s*by/i.test(t)) {
        const rest = String(cell ?? '').replace(/^.*?approved\s*by\s*[:\-]?\s*/i, '').trim();
        const trailing = rest || String(grid[f + 1]?.[row.indexOf(cell)] ?? '').trim();
        if (trailing && !/^(prepared|approved)\s*by/i.test(trailing)) {
          printedApprovers.push(...approverNames(trailing));
          if (!approvedBy) approvedBy = person(t, 'approved') || approverNames(trailing)[0] || '';
        }
      }
    }
    if (!label) continue;
    if (/gst|tax\s*%/.test(label) && !/with|amount/.test(label)) {
      /* The rate is a number cell (0.18) or a figure with % ("18%") — not the "GST %" label itself. */
      if (gstPct == null) for (const cell of row) { if ((typeof cell === 'number' && cell > 0 && cell < 1) || (typeof cell === 'string' && /^\s*\d+(\.\d+)?\s*%\s*$/.test(cell))) { gstPct = percentOf(cell); break; } }
      for (const v of vendors) { const n = inSpan(f, v, { numeric: true }); if (n != null && n >= 1) v.sheetGst = n; }
    } else if (/total amount|with tax|grand total|total with/.test(label)) {
      for (const v of vendors) { const n = inSpan(f, v, { numeric: true }); if (n != null) v.sheetGrandTotal = n; }
    } else if (/total of basic|basic (price|total|value|amount)|^total\b|sub\s*total/.test(label)) {
      for (const v of vendors) { const n = inSpan(f, v, { numeric: true }); if (n != null) v.sheetBasicTotal = n; }
    } else if (/freight|transport/.test(label)) { for (const v of vendors) v.freight = inSpan(f, v) || v.freight; }
    else if (/delivery|lead\s*time/.test(label)) { for (const v of vendors) v.delivery = inSpan(f, v) || v.delivery; }
    else if (/warranty|guarantee/.test(label)) { for (const v of vendors) v.warranty = inSpan(f, v) || v.warranty; }
    else if (/payment/.test(label)) { for (const v of vendors) v.paymentTerms = inSpan(f, v) || v.paymentTerms; }
  }

  /* A supplier column with no rate on any line is an empty column (a blank fourth supplier). */
  const quoted = new Set(lines.flatMap((l) => l.quotes.filter((q) => q.rate > 0).map((q) => q.vendor)));
  const empty = vendors.filter((v) => !quoted.has(v.key));
  const kept = vendors.filter((v) => quoted.has(v.key)).map(({ cols, start, end, nameRow, ...v }) => ({ ...v, gstPct: gstPct ?? undefined }));
  for (const l of lines) l.quotes = l.quotes.filter((q) => quoted.has(q.vendor));
  if (!lines.length) return { sheetName, skipped: 'No item lines with a description and quantity.' };
  if (!kept.length) return { sheetName, skipped: 'No supplier has a rate on any line.' };
  if (empty.length) warnings.push(`${empty.map((v) => v.name).join(', ')}: no rates — left out.`);
  const out = { sheetName, title: (title || sheetName).slice(0, 200), date, gstPct: gstPct ?? null, vendors: kept, lines, preparedBy: preparedBy || null, approvedBy: approvedBy || null, approvedByNames: approverNames(printedApprovers), warnings };
  const t = computeTotals(out);
  for (const v of kept) {
    const c = t.vendors[v.key];
    if (v.sheetBasicTotal != null && Math.abs(v.sheetBasicTotal - c.basic) > Math.max(1, c.basic * 0.001)) {
      warnings.push(`${v.name}: the sheet's basic total ₹${v.sheetBasicTotal.toLocaleString('en-IN')} differs from the lines (₹${c.basic.toLocaleString('en-IN')}) — check the rates.`);
    }
  }
  return out;
}

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Pure: true when a quote has an explicit 0 rate (and is NOT an included-accessory
 * row or an explicitly rejected included flag). Zero-rate lines stay on the comparison
 * without blocking import/award and are automatically omitted from the generated PO.
 */
export function isZeroRateQuote(q) {
  return Boolean(
    q &&
    q.rate !== '' &&
    q.rate != null &&
    Number(q.rate) === 0 &&
    q.included !== true &&
    q.included !== false,
  );
}

/**
 * Pure: each supplier's basic (Σ quantity × rate), GST, total, lines quoted, and the lowest (L1)
 * supplier — among those who quoted every line — overall and per line.
 */
export function computeTotals({ vendors = [], lines = [], gstPct = null }) {
  const out = {};
  for (const v of vendors) {
    let basic = 0; let quotedLines = 0; let zeroRateLines = 0;
    for (const l of lines) {
      const q = (l.quotes || []).find((x) => x.vendor === v.key);
      if (q && (q.rate > 0 || (q.included && q.rate === 0))) {
        basic += Number(q.rate) * Number(l.quantity || 0);
        quotedLines += 1;
      } else if (isZeroRateQuote(q)) {
        zeroRateLines += 1;
      }
    }
    const pct = v.gstPct ?? gstPct ?? 0;
    const gst = r2(basic * (Number(pct) || 0) / 100);
    out[v.key] = {
      basic: r2(basic),
      gst,
      total: r2(basic + gst),
      gstPct: pct,
      quotedLines,
      zeroRateLines,
      complete: (quotedLines + zeroRateLines) === lines.length && basic > 0,
    };
  }
  const complete = vendors.filter((v) => out[v.key].complete);
  const l1 = complete.length ? complete.reduce((a, b) => (out[b.key].basic < out[a.key].basic ? b : a)).key : null;
  const lineL1 = {};
  lines.forEach((l, i) => {
    const qs = (l.quotes || []).filter((q) => q.rate != null && q.rate !== '' && Number(q.rate) > 0);
    lineL1[l._id ? String(l._id) : i] = qs.length ? qs.reduce((a, b) => (Number(b.rate) < Number(a.rate) ? b : a)).vendor : null;
  });
  return { vendors: out, l1, lineL1 };
}

/** The whole workbook: one comparison per sheet that holds one; the others say why not. */
export function parseWorkbook(buffer) {
  let wb;
  try {
    wb = XLSX.read(buffer, { type: 'buffer', cellDates: true, cellNF: true });
  } catch {
    const e = new Error('That file could not be read as a spreadsheet. Save it as .xlsx and try again.');
    throw Object.assign(e, { status: 400, statusCode: 400, expose: true, code: 'BAD_FILE' });
  }
  const sheets = [];
  const skipped = [];
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    if (!ws || !ws['!ref'] || wb.Workbook?.Sheets?.find((s) => s.name === name)?.Hidden) continue;
    const start = XLSX.utils.decode_range(ws['!ref']).s;
    const parsed = parseGrid(gridOf(ws), name, { rowOffset: start.r, cellAt: (r, c) => ws[XLSX.utils.encode_cell({ r: r + start.r, c: c + start.c })] });
    if (parsed.skipped) skipped.push({ sheetName: name, reason: parsed.skipped });
    else sheets.push(parsed);
  }
  return { sheets, skipped };
}

export default { parseWorkbook, parseGrid, gridOf, computeTotals, isZeroRateQuote, num, text, percentOf, dateOf };


