import XLSX from 'xlsx';
import { normalizeSheet, computeSheet, sectionDefaults } from './engine.js';
import { analyseSheet, canonicalSheet, sameLayout, norm } from './sheetLayout.js';

/**
 * Reads the costing department's panel workbook (the Q26012 "LEH HOTEL" layout) into cost sheets.
 *
 *   A panel sheet   row 1 headers "Item Description … LP … Amount"; enclosure inputs in V1:AB3 and
 *                   one column per vertical section from AC (width row 2, modules row 1, gland
 *                   row 5); busbar rows (B = "Busbar"); groups headed by a letter in column A with
 *                   their count in D; item lines below; "Total" in K with =SUM(L…) beside it.
 *   Summary         one row per panel: ='<panel>'!L<total> in J, days K, ₹/day L, margin N, the
 *                   price =ROUNDUP((J+M)*(1+N),-2) in F.
 *
 * Inputs are read, never the workbook's results: every quantity is the line's OWN quantity (D),
 * so a line whose total took the next row's quantity is corrected, and each difference between
 * the workbook's figure and the recalculation is listed with its reason. Nothing is saved here —
 * the costing desk reviews the sheet and saves it as a costing version.
 *
 * Any arrangement of that sheet is read (round 104): the header row and each column are found by
 * what the headings say (sheetLayout.js) and the sheet is laid out as above before it is read, so
 * a title row, a renamed heading or an inserted column no longer refuses the workbook. A plain
 * itemised sheet (Description · Qty · Rate · Disc % · Amount) is read as one group of lines.
 */

const { decode_col: colNum, encode_col: colName } = XLSX.utils;
const cellOf = (ws, addr) => ws[addr] || null;
/** A cell's value; an error cell (#REF!, #N/A …) reads as null — its code is not a number to cost with. */
const v = (ws, addr) => { const c = cellOf(ws, addr); return c && c.t !== 'e' ? c.v : null; };
const isErr = (ws, addr) => cellOf(ws, addr)?.t === 'e';
const f = (ws, addr) => { const c = cellOf(ws, addr); return c?.f ? String(c.f) : null; };
const text = (x) => (x == null ? '' : String(x).replace(/\s+/g, ' ').trim());
/* A number, also when typed as text: "1,25,000", "₹ 4,500.00", "Rs. 300". */
const num = (x) => {
  if (typeof x === 'number') return Number.isFinite(x) ? x : null;
  if (typeof x !== 'string') return null;
  const t = x.replace(/₹|\brs\.?|\binr\b|,|\s/gi, '');
  return t !== '' && Number.isFinite(Number(t)) ? Number(t) : null;
};
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const bad = (m) => Object.assign(new Error(m), { status: 400, statusCode: 400, expose: true, code: 'BAD_WORKBOOK' });

/** A costing sheet, in whatever arrangement (a price list with GST columns is not one). */
export function isPanelSheet(ws) {
  return Boolean(ws) && analyseSheet(ws).kind === 'cost';
}

/* "Total", "Grand Total", "Sub Total", "Total Amount" … as a row label. */
const TOTAL_LABEL = /^(grand |net |sub ?)?total( amount| cost| rm cost| rs| inr| value| price| material cost)?$/;

function lastRow(ws) {
  const ref = ws['!ref'];
  return ref ? XLSX.utils.decode_range(ref).e.r + 1 : 0;
}

/** "SUM(AC2:AN2)+5*V2" → { cols: ['AC'…'AN'], heightMultiple: 5, extraMm: 0, ref: null }. */
export function parseLengthFormula(formula) {
  const out = { cols: [], heightMultiple: 0, extraMm: 0, ref: null, ok: true };
  const body = String(formula || '').replace(/^=/, '').replace(/\$/g, '').replace(/\s+/g, '');
  if (!body) return { ...out, ok: false };
  if (/^[A-Z]{1,3}\d+$/.test(body) && !/^V2$/.test(body)) return { ...out, ref: body };
  for (const raw of body.split('+')) {
    const t = raw;
    let m;
    if ((m = t.match(/^SUM\(([A-Z]{1,3})2(?::([A-Z]{1,3})2)?\)$/))) {
      const a = colNum(m[1]); const b = colNum(m[2] || m[1]);
      for (let c = Math.min(a, b); c <= Math.max(a, b); c += 1) out.cols.push(colName(c));
      continue;
    }
    if ((m = t.match(/^(?:([\d.]+)\*)?V2(?:\*([\d.]+))?$/))) { out.heightMultiple += Number(m[1] || m[2] || 1); continue; }
    if ((m = t.match(/^\(?([\d.]+)\)?$/))) { out.extraMm += Number(m[1]); continue; }
    return { ...out, ok: false };
  }
  return out;
}

/** Sheet-steel formula of a section column → its side-sheet factor and whether it has a partition. */
export function parseSectionFormula(formula, index) {
  const d = sectionDefaults(index);
  const body = String(formula || '').replace(/\$/g, '');
  const m = body.match(/\(\(\(2\*[A-Z]{1,3}2\+([\d.]+)\*V2\)/);
  if (!m) return { ...d, parsed: false };
  return { sideFactor: Number(m[1]), sectionPartition: /\+V2\*W2\)/.test(body), parsed: true };
}

function steelDensityOf(formula) {
  const m = String(formula || '').match(/\*\s*0\.(0{4,6}\d{2,4})\s*,\s*0\s*\)\s*$/);
  if (!m) return null;
  const d = Number(`0.${m[1]}`) * 1e6;
  return d > 1 && d < 20 ? Math.round(d * 1000) / 1000 : null;
}

/**
 * One panel sheet (in the reference layout) → { sheet, rows: [{ row, where, workbookAmount, why }],
 * totalRow, workbookTotal, notes }. `loc` turns the laid-out sheet's cells back into the person's
 * own addresses for every message; `opts.listPriceColumn` false means the sheet has amounts only.
 */
export function readPanelSheet(ws, name, loc = sameLayout, opts = {}) {
  const notes = [];
  const n = lastRow(ws);
  const R = (r) => loc.row(r);
  const at = (col, r) => loc.addr(col, r);
  /* The formula as the person wrote it (before it was re-pointed). */
  const fw = (addr) => { const c = cellOf(ws, addr); return c?.f0 ? String(c.f0) : f(ws, addr); };
  const sumRange = (r) => (f(ws, `L${r}`) || '').replace(/\$/g, '').match(/^SUM\(L(\d+):L(\d+)\)$/i);
  const totalLabelAt = (r) => {
    for (const col of ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K']) {
      const t = norm(v(ws, `${col}${r}`));
      if (t && TOTAL_LABEL.test(t)) return t;
    }
    return null;
  };
  /* The "Total" row and the rows its SUM counts: "Total" in K over =SUM(L…) as in the reference
     workbook; otherwise any total row with an amount ("Grand Total" first, then a SUM over the
     Amount column); with none, every priced line counts. */
  let totalRow = null; let sumFrom = 2; let sumTo = n;
  for (let r = 3; r <= n; r += 1) {
    const m = sumRange(r);
    if (/^total$/i.test(text(v(ws, `K${r}`))) && m) { totalRow = r; sumFrom = Number(m[1]); sumTo = Number(m[2]); break; }
  }
  if (!totalRow) {
    const cands = [];
    for (let r = 2; r <= n; r += 1) {
      const label = totalLabelAt(r);
      if (label && (f(ws, `L${r}`) || num(v(ws, `L${r}`)) != null)) cands.push({ r, label, m: sumRange(r) });
    }
    const pick = cands.filter((c) => c.m && /grand/.test(c.label)).pop()
      || cands.filter((c) => c.m).sort((a, b) => (Number(b.m[2]) - Number(b.m[1])) - (Number(a.m[2]) - Number(a.m[1])))[0]
      || cands.filter((c) => /grand/.test(c.label)).pop()
      || cands[cands.length - 1];
    if (pick) {
      totalRow = pick.r;
      if (pick.m) { sumFrom = Number(pick.m[1]); sumTo = Number(pick.m[2]); }
      else { sumFrom = 2; sumTo = pick.r - 1; notes.push(`Row ${R(pick.r)}: the total is not a =SUM( ) of the Amount column — every priced line above it is counted.`); }
    } else {
      totalRow = n + 1;
      notes.push('No total row — every priced line in the sheet is counted.');
    }
  }
  const hasTotalRow = totalRow <= n;
  let workbookTotal = hasTotalRow ? num(v(ws, `L${totalRow}`)) : null;
  /* Discounts as fractions (0.3, Excel's 30 %) or as numbers of percent (30) — decided per sheet. */
  let pctMode = false;
  for (let r = 2; r <= n; r += 1) { const k = v(ws, `K${r}`); if (typeof k === 'number' && k > 1 && k <= 100) { pctMode = true; break; } }
  if (pctMode) notes.push('Discounts are written as percentages (30 = 30 %).');
  const discOf = (r) => {
    const raw = v(ws, `K${r}`);
    if (typeof raw === 'string' && /%\s*$/.test(raw)) { const x = num(raw.replace(/%\s*$/, '')); return x == null ? 0 : r2(x); }
    const x = num(raw) || 0;
    return r2(pctMode ? x : x * 100);
  };
  const noListPrice = opts.listPriceColumn === false;
  if (noListPrice) notes.push('The sheet has amounts but no rate or list-price column — each line is priced at its amount ÷ its quantity.');

  /* Enclosure inputs */
  const firstSecCol = colNum('AC');
  const sections = [];
  const colKey = new Map();
  for (let c = firstSecCol; c < firstSecCol + 60; c += 1) {
    const col = colName(c);
    const width = num(v(ws, `${col}2`));
    if (!(width > 0)) break;
    const p = parseSectionFormula(f(ws, `${col}3`), sections.length);
    const key = `S${sections.length + 1}`;
    colKey.set(col, key);
    sections.push({ key, label: col, width, modules: num(v(ws, `${col}1`)) ?? 1, glandDepth: num(v(ws, `${col}5`)) ?? 0, sideFactor: p.sideFactor, sectionPartition: p.sectionPartition });
    if (!p.parsed && f(ws, `${col}3`)) notes.push(`Section ${loc.col(col)}: its sheet-steel formula has an unusual shape — default side factors used; check them.`);
  }
  const steelDensity = steelDensityOf(f(ws, 'AC3')) || 7.86;

  const enclosure = {
    include: true, description: '', make: '',
    height: num(v(ws, 'V2')) || 0, depth: num(v(ws, 'W2')) || 0, baseWidth: num(v(ws, 'X2')) ?? 155,
    baseExtra: num(v(ws, 'Y2')) || 0, extraPartitions: num(v(ws, 'Z2')) || 0, doorFactor: num(v(ws, 'AB3')) || 1, baseThickness: 1,
    thickness: { shell: num(v(ws, 'V3')) ?? 2, partition: num(v(ws, 'W3')) ?? 2, door: num(v(ws, 'X3')) ?? 2, shelf: num(v(ws, 'Y3')) ?? 1.6, gland: num(v(ws, 'Z3')) ?? 3 },
    discountPct: 0, sections,
  };
  const rates = {};
  const constants = { steelDensity };
  const busbarLines = [];
  const groups = [];
  const rows = []; // what the workbook said per imported line, for the reconciliation
  let group = null;
  const barByRow = new Map();

  const isLetterHeader = (r) => /^[A-Z]$/.test(text(v(ws, `A${r}`)));
  for (let r = 2; r <= n; r += 1) {
    if (r === totalRow) continue;
    const below = r > totalRow;
    const counted = r >= sumFrom && r <= sumTo;
    const A = text(v(ws, `A${r}`)); const B = text(v(ws, `B${r}`)); const C = text(v(ws, `C${r}`));
    const fI = f(ws, `I${r}`) || ''; const fJ = f(ws, `J${r}`) || '';
    const D = v(ws, `D${r}`);
    const amount = num(v(ws, `L${r}`));
    const hasAmount = Boolean(f(ws, `L${r}`)) || amount != null;

    /* Enclosure sheet steel and base frame */
    if (/^SUM\(AC3:/i.test(fI)) {
      rates.steelPerKg = num(v(ws, `J${r}`)) ?? 160;
      enclosure.discountPct = discOf(r);
      enclosure.description = C; enclosure.make = text(v(ws, `F${r}`));
      rows.push({ row: R(r), where: 'enclosure:sheet', label: 'Enclosure — sheet steel', workbookAmount: amount, counted });
      continue;
    }
    if (/^SUM\(AC4:/i.test(fI)) {
      rates.baseFramePerKg = num(v(ws, `J${r}`)) ?? 160;
      if (discOf(r) !== enclosure.discountPct) notes.push(`Row ${R(r)}: the base frame has its own discount (${discOf(r)} %); the sheet uses one enclosure discount (${enclosure.discountPct} %).`);
      rows.push({ row: R(r), where: 'enclosure:base', label: 'Enclosure — base frame', workbookAmount: amount, counted });
      continue;
    }
    /* Busbars */
    const bm = fJ.replace(/\$/g, '').match(/IF\(M\d+="Aluminium",([\d.]+)\*Y6,([\d.]+)\*Y7\)/i);
    if (bm || (B.toLowerCase() === 'busbar' && num(v(ws, `R${r}`)) != null)) {
      if (bm) { constants.aluminiumDensity = Number(bm[1]); constants.copperDensity = Number(bm[2]); }
      if (num(v(ws, 'Y6')) != null) rates.aluminiumPerKg = num(v(ws, 'Y6'));
      if (num(v(ws, 'Y7')) != null) rates.copperPerKg = num(v(ws, 'Y7'));
      const fC = f(ws, `C${r}`);
      const label = (fC ? (fC.match(/^"([^"]*)"/)?.[1] || C) : C.split(':')[0] || C).replace(/[:\s]+$/, '') || `Busbar row ${r}`;
      const fV = f(ws, `V${r}`);
      let len = fV ? parseLengthFormula(fV) : { cols: [], heightMultiple: 0, extraMm: num(v(ws, `V${r}`)) || 0, ref: null, ok: true };
      if (len.ref && barByRow.has(Number(len.ref.replace(/^V/, '')))) {
        const src = barByRow.get(Number(len.ref.replace(/^V/, '')));
        len = { cols: [], heightMultiple: src.heightMultiple, extraMm: src.extraMm, spanAll: src.spanAll, span: src.span, ok: true };
      } else if (len.ref || !len.ok) {
        notes.push(`Row ${R(r)} (${label}): the length formula "=${fw(`V${r}`)}" could not be read — its value ${num(v(ws, `V${r}`)) || 0} mm is used as a fixed length.`);
        len = { cols: [], heightMultiple: 0, extraMm: num(v(ws, `V${r}`)) || 0, ok: true };
      }
      const allCols = [...colKey.keys()];
      const span = len.span || len.cols.filter((c) => colKey.has(c)).map((c) => colKey.get(c));
      const spanAll = len.spanAll ?? (len.cols.length > 0 && allCols.every((c) => len.cols.includes(c)));
      const qty = num(D);
      if (D != null && qty == null) notes.push(`Row ${R(r)} (${label}): quantity "${text(D)}" is not a number — taken as 0.`);
      const bar = {
        key: `B${busbarLines.length + 1}`, label, material: /copper|^cu/i.test(text(v(ws, `M${r}`))) ? 'CU' : 'AL',
        phases: num(v(ws, `N${r}`)) ?? 0, runs: num(v(ws, `P${r}`)) ?? 0, width: num(v(ws, `R${r}`)) ?? 0, thickness: num(v(ws, `T${r}`)) ?? 0,
        spanAll, span: spanAll ? [] : span, heightMultiple: len.heightMultiple || 0, extraMm: len.extraMm || 0,
        qty: qty ?? 0, discountPct: discOf(r), make: text(v(ws, `F${r}`)),
      };
      if (!spanAll && len.cols.length && span.length < allCols.length) notes.push(`Row ${R(r)} (${label}): runs through ${span.length} of ${allCols.length} sections (${len.cols.length === 1 ? loc.col(len.cols[0]) : `${loc.col(len.cols[0])}–${loc.col(len.cols[len.cols.length - 1])}`}) — check that is intended.`);
      barByRow.set(r, bar);
      busbarLines.push(bar);
      rows.push({ row: R(r), where: `busbar:${bar.key}`, label, workbookAmount: amount, counted });
      continue;
    }
    /* Group headers: a letter in A, a count in D, no price */
    if (isLetterHeader(r) && !hasAmount && num(v(ws, `J${r}`)) == null) {
      if (/^enclosure$/i.test(B) || /^busbar$/i.test(C) || /^busbar$/i.test(B)) continue;
      const title = C && B && !C.toLowerCase().includes(B.toLowerCase()) ? `${C} — ${B}` : C || B || `Group ${A}`;
      group = { key: `G${groups.length + 1}`, code: A, title, count: num(D) ?? 1, include: !below, lines: [] };
      groups.push(group);
      continue;
    }
    /* A "Total" / "Sub Total" row is never a line (its amount already adds lines up). */
    if (totalLabelAt(r)) continue;
    /* Item lines */
    const sno = A;
    const looksLikeLine = C && (hasAmount || (num(D) != null && (sno === '' || /^\d+$|^-->$/.test(sno) || num(sno) != null)));
    if (!looksLikeLine) {
      if (C && /^[A-Za-z]/.test(A) && !isLetterHeader(r) && !hasAmount) notes.push(`Row ${R(r)}: "${A}" is a heading — not costed.`);
      continue;
    }
    if (!group || (below && group.include)) {
      group = { key: `G${groups.length + 1}`, code: '', title: below ? 'Below the total in the workbook (not counted there)' : 'Items', count: 1, include: !below, lines: [] };
      groups.push(group);
    }
    const qty = num(D);
    const why = [];
    let perSection = false;
    let qtyTotal = qty ?? 0;
    if (/^COUNT\(AC2:/i.test(fI)) { perSection = true; qtyTotal = qty ?? 1; }
    const ref = fI.match(/^SUM\(D(\d+)(?::D(\d+))?\)$/i);
    if (ref && Number(ref[1]) !== r) why.push(`its quantity was taken from row ${R(Number(ref[1]))} (${at('I', r)} = ${fw(`I${r}`)}); its own quantity is ${qty ?? 'blank'}`);
    if (fI === '' && num(v(ws, `I${r}`)) != null && !hasAmount) why.push('quantity typed, not calculated');
    if (fI === '' && num(v(ws, `I${r}`)) != null && f(ws, `L${r}`)) why.push(`total quantity typed as ${num(v(ws, `I${r}`))} instead of =SUM(${at('D', r)})`);
    if (D != null && qty == null) why.push(`quantity "${text(D)}" is not a number — taken as 0`);
    if (isErr(ws, `D${r}`)) why.push(`${at('D', r)} is ${cellOf(ws, `D${r}`)?.w || 'an error'} (=${fw(`D${r}`) || ''}) — quantity taken as 0`);
    if (isErr(ws, `L${r}`) && !isErr(ws, `D${r}`)) why.push(`the workbook's amount is ${cellOf(ws, `L${r}`)?.w || 'an error'}`);
    if (!hasAmount && qty > 0) why.push(num(v(ws, `J${r}`)) > 0 ? 'it has a price but no amount — the workbook left it out of its total' : 'it has a quantity but no price or amount — it was left out of the total');
    const count = group.count > 0 ? group.count : 1;
    const discountPct = discOf(r);
    /* No list price beside an amount: the price is what the amount says per unit. */
    let listPrice = num(v(ws, `J${r}`));
    if (!(listPrice > 0) && amount > 0) {
      if (!(qtyTotal > 0)) qtyTotal = 1;
      listPrice = r2(amount / (qtyTotal * (1 - discountPct / 100) || 1));
      if (!noListPrice) why.push(`no list price in ${at('J', r)} — taken as the amount ÷ the quantity (${listPrice})`);
    }
    const line = {
      key: `L${group.lines.length + 1}`, itemKey: B, description: C,
      qtyPer: perSection ? r3(qtyTotal / count) : r3(qtyTotal / count), perSection,
      uom: text(v(ws, `E${r}`)) || 'Nos', make: text(v(ws, `F${r}`)), catalogueNo: text(v(ws, `H${r}`)),
      listPrice: listPrice ?? 0, discountPct,
    };
    group.lines.push(line);
    rows.push({ row: R(r), where: `line:${group.key}:${line.key}`, label: `${group.title} › ${C}`, workbookAmount: amount, counted, why });
  }
  /* With no total row, the workbook's figure is the sum of its line amounts. */
  if (!hasTotalRow) workbookTotal = r2(rows.reduce((t, x) => t + (x.counted ? x.workbookAmount || 0 : 0), 0));
  /* Only a sheet that has the enclosure block is missing its sections; a plain itemised sheet has none to find. */
  if (!sections.length && opts.enclosureBlock !== false) notes.push(`No vertical sections were found from column ${loc.col('AC')} — the enclosure is left empty.`);
  const sheet = normalizeSheet({ title: name.trim(), rates, constants, enclosure: { ...enclosure, include: sections.length > 0 }, busbars: { include: busbarLines.length > 0, lines: busbarLines }, groups, labour: { days: 0, ratePerDay: 0 } });
  return { sheet, rows, totalRow: hasTotalRow ? R(totalRow) : null, sumFrom: R(sumFrom), sumTo: R(Math.min(sumTo, n)), workbookTotal, notes };
}

/* The Summary's columns, by their headings (which may run over two or three rows: "Working /
   Days / per Unit"); the reference workbook's columns when a heading is not found. */
const SUMMARY_COLS = [
  ['title', /\b(description|particulars|panel|item)\b/, 'C'],
  ['quantity', /^(qty|quantity|nos)\b/, 'D'],
  ['uom', /^(uom|unit|u o m)$/, 'E'],
  ['unitPrice', /\b(rate each|unit price|price each|selling price|rate per unit)\b|^(rate|price)$/, 'F'],
  ['total', /^(gross|gross amount|total amount|amount|value|total value)$/, 'G'],
  ['days', /\bdays\b/, 'K'],
  ['ratePerDay', /\bper day\b/, 'L'],
  ['markup', /\b(margin|markup)\b/, 'N'],
  ['typedGain', /gain ?%/, 'O'],
  ['gain', /^gain( ?\/? ?loss)?$/, 'P'],
];
const sumNorm = (x) => String(x ?? '').toLowerCase().replace(/[^a-z0-9%/]+/g, ' ').replace(/\s*\/\s*/g, ' ').trim();
function summaryColumns(ws, firstRow) {
  const ref = ws['!ref'] ? XLSX.utils.decode_range(ws['!ref']) : null;
  const cols = ref ? Math.min(ref.e.c + 1, 60) : 0;
  const heads = [];
  for (let c = 0; c < cols; c += 1) {
    const parts = [];
    for (let r = Math.max(1, firstRow - 4); r < firstRow; r += 1) { const t = v(ws, `${colName(c)}${r}`); if (typeof t === 'string' && t.trim()) parts.push(t); }
    heads.push(sumNorm(parts.join(' ')));
  }
  const out = {};
  const used = new Set();
  for (const [key, re, fallback] of SUMMARY_COLS) {
    const c = heads.findIndex((h, i) => h && !used.has(i) && re.test(h));
    out[key] = c >= 0 ? colName(c) : fallback;
    if (c >= 0) used.add(c);
  }
  return out;
}

const SHEET_REF = /^'?([^'!]+)'?!\$?([A-Z]{1,3})\$?(\d+)$/;

/** Summary sheet rows: which panel, quantity, labour, margin and the price the workbook gave. */
export function readSummary(wb, panelNames) {
  const out = new Map();
  for (const name of wb.SheetNames) {
    if (panelNames.includes(name)) continue;
    const ws = wb.Sheets[name];
    const n = lastRow(ws);
    const ref = ws['!ref'] ? XLSX.utils.decode_range(ws['!ref']) : null;
    const cols = ref ? Math.min(ref.e.c + 1, 60) : 0;
    let at = null;
    for (let r = 1; r <= Math.min(n, 300); r += 1) {
      /* The row's RM cost is a reference to a panel sheet's total, in whichever column. */
      let m = null;
      for (let c = 0; c < cols && !m; c += 1) {
        const fx = f(ws, `${colName(c)}${r}`);
        const hit = fx && fx.replace(/^=/, '').match(SHEET_REF);
        if (hit && panelNames.includes(hit[1])) m = hit;
      }
      if (!m || out.has(m[1])) continue;
      if (!at) at = summaryColumns(ws, r);
      const fF = f(ws, `${at.unitPrice}${r}`) || '';
      const step = fF.match(/ROUNDUP\(.*,\s*(-?\d+)\s*\)\s*$/i);
      const digits = step ? Number(step[1]) : null;
      out.set(m[1], {
        summarySheet: name, row: r, title: text(v(ws, `${at.title}${r}`)) || m[1].trim(), quantity: num(v(ws, `${at.quantity}${r}`)) ?? 1, uom: text(v(ws, `${at.uom}${r}`)),
        days: num(v(ws, `${at.days}${r}`)) ?? 0, ratePerDay: num(v(ws, `${at.ratePerDay}${r}`)) ?? 0, markupPct: r2((num(v(ws, `${at.markup}${r}`)) || 0) * 100),
        roundTo: digits == null ? 0 : digits <= -3 ? 1000 : digits === -2 ? 100 : digits === -1 ? 10 : 1,
        typedGainPct: num(v(ws, `${at.typedGain}${r}`)) != null && !f(ws, `${at.typedGain}${r}`) ? r2(num(v(ws, `${at.typedGain}${r}`)) * 100) : null,
        workbookUnitPrice: num(v(ws, `${at.unitPrice}${r}`)), workbookTotal: num(v(ws, `${at.total}${r}`)), workbookGain: num(v(ws, `${at.gain}${r}`)),
      });
    }
  }
  return out;
}

/* A sheet whose formulas take other costing sheets' amounts is the summary that adds them up. */
function pointsAtTotals(ws, others) {
  for (const addr of Object.keys(ws)) {
    if (addr[0] === '!') continue;
    const fx = ws[addr]?.f;
    const m = fx && String(fx).replace(/^=/, '').match(SHEET_REF);
    if (m && others.has(m[1]) && others.get(m[1]) === m[2]) return true;
  }
  return false;
}

/**
 * The whole workbook: every costing sheet as a cost sheet, in whatever arrangement, with the
 * Summary's labour and margin, the recalculation, and each difference from the workbook explained.
 * `layout` on each panel says how its sheet was read; `skipped` says why each other sheet was not.
 */
export function readCostWorkbook(buffer, fileName = 'workbook.xlsx') {
  if (!buffer?.length) throw bad('Attach the costing workbook (.xlsx).');
  let wb;
  try { wb = XLSX.read(buffer, { type: 'buffer', cellFormula: true, cellDates: false, cellNF: false, cellStyles: false }); }
  catch { throw bad(`"${fileName}" could not be read as an Excel workbook.`); }

  const seen = wb.SheetNames.map((name) => ({ name, a: analyseSheet(wb.Sheets[name]) }));
  const tables = seen.filter((x) => x.a.kind === 'cost' || x.a.kind === 'price');
  const amountCol = new Map(tables.map((x) => [x.name, colName(x.a.map.amount?.c ?? 0)]));
  for (const x of tables) {
    const others = new Map([...amountCol].filter(([k]) => k !== x.name));
    if (pointsAtTotals(wb.Sheets[x.name], others)) x.a = { ...x.a, kind: 'summary' };
  }
  let chosen = seen.filter((x) => x.a.kind === 'cost');
  const priceOnly = !chosen.length;
  if (priceOnly) chosen = seen.filter((x) => x.a.kind === 'price');
  if (!chosen.length) {
    const why = seen.map((x) => `“${x.name.trim()}”: ${x.a.kind === 'summary' ? 'adds up other sheets' : x.a.reason}`).join('; ');
    throw bad(`No panel costing sheet was found in "${fileName}" — a costing sheet needs a header row with a description column and a rate, list price or amount column, and priced lines under it. ${why}.`);
  }
  const panelNames = chosen.map((x) => x.name);
  const summary = readSummary(wb, panelNames);
  const panels = chosen.map(({ name, a }) => {
    const laid = canonicalSheet(wb.Sheets[name], a);
    const p = readPanelSheet(laid.ws, name, laid, { listPriceColumn: Boolean(a.map.listPrice), enclosureBlock: Boolean(a.right?.enclosure) });
    if (a.kind === 'price') p.notes.unshift(`“${name.trim()}” has HSN / GST columns — it reads like a price list or an invoice, not a costing sheet. Its rates were taken as material costs (before tax): check them and the margin before quoting.`);
    const s = summary.get(name);
    if (s) p.sheet.labour = { days: s.days, ratePerDay: s.ratePerDay };
    const pricing = { quantity: s?.quantity || 1, markupPct: s?.markupPct ?? 0, roundTo: s?.roundTo ?? 100 };
    const res = computeSheet(p.sheet, pricing);
    /* Line by line: what the workbook said against the recalculation. */
    const amountAt = (where) => {
      if (where === 'enclosure:sheet') return res.enclosure.sheetAmount;
      if (where === 'enclosure:base') return res.enclosure.baseAmount;
      if (where.startsWith('busbar:')) return res.busbars.lines.find((b) => `busbar:${b.key}` === where)?.amount ?? 0;
      const [, gk, lk] = where.split(':');
      return res.groups.find((g) => g.key === gk)?.lines.find((l) => l.key === lk)?.amount ?? 0;
    };
    const differences = [];
    for (const row of p.rows) {
      const now = amountAt(row.where);
      const was = row.workbookAmount;
      const differs = was == null ? now !== 0 : Math.abs(now - was) > 0.005;
      if (differs || row.why?.length) {
        differences.push({ row: row.row, label: row.label, workbook: was, recalculated: now, change: r2(now - (was || 0)), counted: row.counted, reasons: row.why?.length ? row.why : ['recalculated from the inputs'] });
      }
    }
    const layout = {
      kind: a.kind, headerRow: a.headerRow, columns: a.columns,
      enclosure: Boolean(a.right?.enclosure) && p.sheet.enclosure.sections.length > 0, busbars: p.sheet.busbars.lines.length,
      lines: p.sheet.groups.reduce((t, g) => t + g.lines.length, 0), groups: p.sheet.groups.length,
    };
    return {
      sheetName: name, title: s?.title || name.trim(), sheet: p.sheet, pricing, notes: p.notes, layout,
      workbook: { rmCost: p.workbookTotal, totalRow: p.totalRow, unitPrice: s?.workbookUnitPrice ?? null, total: s?.workbookTotal ?? null, gain: s?.workbookGain ?? null, typedGainPct: s?.typedGainPct ?? null, countedRows: `${p.sumFrom}–${p.sumTo}` },
      recalculated: { rmCost: res.rmCost, labour: res.labour, unitCost: res.unitCost, unitPrice: res.unitPrice, total: res.total, gain: res.gain, gainPctOnPrice: res.gainPctOnPrice, warnings: res.warnings },
      differences: differences.filter((d) => d.counted || d.reasons.some((x) => /#REF|not a number/.test(x))).slice(0, 200),
      differencesBelowTotal: differences.filter((d) => !d.counted).length,
    };
  });
  const grand = panels.reduce((t, p) => ({ workbook: r2(t.workbook + (p.workbook.total || 0)), recalculated: r2(t.recalculated + p.recalculated.total) }), { workbook: 0, recalculated: 0 });
  const skipped = seen.filter((x) => !panelNames.includes(x.name)).map((x) => ({
    sheet: x.name,
    reason: x.a.kind === 'summary' ? 'the summary — it adds up the panel sheets (their labour and margin are read from it)'
      : x.a.kind === 'price' ? 'a price list or invoice (it has HSN / GST columns), not a costing sheet'
        : x.a.reason,
  }));
  return { fileName, panels, grandTotal: grand, sheetsSkipped: skipped.map((x) => x.sheet), skipped, priceSheetsOnly: priceOnly };
}

export default { readCostWorkbook, readPanelSheet, readSummary, parseLengthFormula, parseSectionFormula, isPanelSheet };
