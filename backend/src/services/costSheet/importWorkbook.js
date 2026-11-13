import XLSX from 'xlsx';
import { normalizeSheet, computeSheet, sectionDefaults } from './engine.js';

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
 */

const { decode_col: colNum, encode_col: colName } = XLSX.utils;
const cellOf = (ws, addr) => ws[addr] || null;
/** A cell's value; an error cell (#REF!, #N/A …) reads as null — its code is not a number to cost with. */
const v = (ws, addr) => { const c = cellOf(ws, addr); return c && c.t !== 'e' ? c.v : null; };
const isErr = (ws, addr) => cellOf(ws, addr)?.t === 'e';
const f = (ws, addr) => { const c = cellOf(ws, addr); return c?.f ? String(c.f) : null; };
const text = (x) => (x == null ? '' : String(x).replace(/\s+/g, ' ').trim());
const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : (typeof x === 'string' && x.trim() !== '' && Number.isFinite(Number(x.replace(/,/g, ''))) ? Number(x.replace(/,/g, '')) : null));
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const bad = (m) => Object.assign(new Error(m), { status: 400, statusCode: 400, expose: true, code: 'BAD_WORKBOOK' });

export function isPanelSheet(ws) {
  if (!ws) return false;
  return /item\s*description/i.test(text(v(ws, 'C1'))) && /^l\.?p\.?$/i.test(text(v(ws, 'J1'))) && /amount/i.test(text(v(ws, 'L1')));
}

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

/** One panel sheet → { sheet, rows: [{ row, where, workbookAmount, why }], totalRow, workbookTotal, notes }. */
export function readPanelSheet(ws, name) {
  const notes = [];
  const n = lastRow(ws);
  /* The "Total" row and the rows its SUM counts. */
  let totalRow = null; let sumFrom = 3; let sumTo = null;
  for (let r = 3; r <= n; r += 1) {
    if (/^total$/i.test(text(v(ws, `K${r}`))) && /^SUM\(L\d+:L\d+\)$/i.test(f(ws, `L${r}`) || '')) {
      totalRow = r;
      const m = f(ws, `L${r}`).match(/^SUM\(L(\d+):L(\d+)\)$/i);
      sumFrom = Number(m[1]); sumTo = Number(m[2]);
      break;
    }
  }
  if (!totalRow) throw bad(`"${name.trim()}": no "Total" row with =SUM(L…) in column L was found.`);
  const workbookTotal = num(v(ws, `L${totalRow}`));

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
    if (!p.parsed && f(ws, `${col}3`)) notes.push(`Section ${col}: its sheet-steel formula has an unusual shape — default side factors used; check them.`);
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
      enclosure.discountPct = r2((num(v(ws, `K${r}`)) || 0) * 100);
      enclosure.description = C; enclosure.make = text(v(ws, `F${r}`));
      rows.push({ row: r, where: 'enclosure:sheet', label: 'Enclosure — sheet steel', workbookAmount: amount, counted });
      continue;
    }
    if (/^SUM\(AC4:/i.test(fI)) {
      rates.baseFramePerKg = num(v(ws, `J${r}`)) ?? 160;
      if ((num(v(ws, `K${r}`)) || 0) * 100 !== enclosure.discountPct) notes.push(`Row ${r}: the base frame has its own discount (${r2((num(v(ws, `K${r}`)) || 0) * 100)} %); the sheet uses one enclosure discount (${enclosure.discountPct} %).`);
      rows.push({ row: r, where: 'enclosure:base', label: 'Enclosure — base frame', workbookAmount: amount, counted });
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
        notes.push(`Row ${r} (${label}): the length formula "=${fV}" could not be read — its value ${num(v(ws, `V${r}`)) || 0} mm is used as a fixed length.`);
        len = { cols: [], heightMultiple: 0, extraMm: num(v(ws, `V${r}`)) || 0, ok: true };
      }
      const allCols = [...colKey.keys()];
      const span = len.span || len.cols.filter((c) => colKey.has(c)).map((c) => colKey.get(c));
      const spanAll = len.spanAll ?? (len.cols.length > 0 && allCols.every((c) => len.cols.includes(c)));
      const qty = num(D);
      if (D != null && qty == null) notes.push(`Row ${r} (${label}): quantity "${text(D)}" is not a number — taken as 0.`);
      const bar = {
        key: `B${busbarLines.length + 1}`, label, material: /copper|^cu/i.test(text(v(ws, `M${r}`))) ? 'CU' : 'AL',
        phases: num(v(ws, `N${r}`)) ?? 0, runs: num(v(ws, `P${r}`)) ?? 0, width: num(v(ws, `R${r}`)) ?? 0, thickness: num(v(ws, `T${r}`)) ?? 0,
        spanAll, span: spanAll ? [] : span, heightMultiple: len.heightMultiple || 0, extraMm: len.extraMm || 0,
        qty: qty ?? 0, discountPct: r2((num(v(ws, `K${r}`)) || 0) * 100), make: text(v(ws, `F${r}`)),
      };
      if (!spanAll && len.cols.length && span.length < allCols.length) notes.push(`Row ${r} (${label}): runs through ${span.length} of ${allCols.length} sections (${len.cols.length === 1 ? len.cols[0] : `${len.cols[0]}–${len.cols[len.cols.length - 1]}`}) — check that is intended.`);
      barByRow.set(r, bar);
      busbarLines.push(bar);
      rows.push({ row: r, where: `busbar:${bar.key}`, label, workbookAmount: amount, counted });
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
    /* Item lines */
    const sno = A;
    const looksLikeLine = C && (hasAmount || (num(D) != null && (sno === '' || /^\d+$|^-->$/.test(sno) || num(sno) != null)));
    if (!looksLikeLine) {
      if (C && /^[A-Za-z]/.test(A) && !isLetterHeader(r) && !hasAmount) notes.push(`Row ${r}: "${A}" is a heading — not costed.`);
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
    if (ref && Number(ref[1]) !== r) why.push(`its quantity was taken from row ${ref[1]} (I${r} = ${fI}); its own quantity is ${qty ?? 'blank'}`);
    if (fI === '' && num(v(ws, `I${r}`)) != null && !hasAmount) why.push('quantity typed, not calculated');
    if (fI === '' && num(v(ws, `I${r}`)) != null && f(ws, `L${r}`)) why.push(`total quantity typed as ${num(v(ws, `I${r}`))} instead of =SUM(D${r})`);
    if (D != null && qty == null) why.push(`quantity "${text(D)}" is not a number — taken as 0`);
    if (isErr(ws, `D${r}`)) why.push(`D${r} is ${cellOf(ws, `D${r}`)?.w || 'an error'} (=${f(ws, `D${r}`) || ''}) — quantity taken as 0`);
    if (isErr(ws, `L${r}`) && !isErr(ws, `D${r}`)) why.push(`the workbook's amount is ${cellOf(ws, `L${r}`)?.w || 'an error'}`);
    if (!hasAmount && qty > 0) why.push('it has a quantity but no price or amount — it was left out of the total');
    const count = group.count > 0 ? group.count : 1;
    const line = {
      key: `L${group.lines.length + 1}`, itemKey: B, description: C,
      qtyPer: perSection ? r3(qtyTotal / count) : r3(qtyTotal / count), perSection,
      uom: text(v(ws, `E${r}`)) || 'Nos', make: text(v(ws, `F${r}`)), catalogueNo: text(v(ws, `H${r}`)),
      listPrice: num(v(ws, `J${r}`)) ?? 0, discountPct: r2((num(v(ws, `K${r}`)) || 0) * 100),
    };
    group.lines.push(line);
    rows.push({ row: r, where: `line:${group.key}:${line.key}`, label: `${group.title} › ${C}`, workbookAmount: amount, counted, why });
  }
  if (!sections.length) notes.push('No vertical sections were found from column AC — the enclosure is left empty.');
  const sheet = normalizeSheet({ title: name.trim(), rates, constants, enclosure: { ...enclosure, include: sections.length > 0 }, busbars: { include: busbarLines.length > 0, lines: busbarLines }, groups, labour: { days: 0, ratePerDay: 0 } });
  return { sheet, rows, totalRow, sumFrom, sumTo, workbookTotal, notes };
}

/** Summary sheet rows: which panel, quantity, labour, margin and the price the workbook gave. */
export function readSummary(wb, panelNames) {
  const out = new Map();
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    const n = lastRow(ws);
    for (let r = 1; r <= Math.min(n, 300); r += 1) {
      const fJ = f(ws, `J${r}`);
      const m = fJ && fJ.match(/^'?([^'!]+)'?!\$?L\$?(\d+)$/);
      if (!m || !panelNames.includes(m[1])) continue;
      const fF = f(ws, `F${r}`) || '';
      const step = fF.match(/ROUNDUP\(.*,\s*(-?\d+)\s*\)\s*$/i);
      const digits = step ? Number(step[1]) : null;
      out.set(m[1], {
        summarySheet: name, row: r, title: text(v(ws, `C${r}`)) || m[1].trim(), quantity: num(v(ws, `D${r}`)) ?? 1, uom: text(v(ws, `E${r}`)),
        days: num(v(ws, `K${r}`)) ?? 0, ratePerDay: num(v(ws, `L${r}`)) ?? 0, markupPct: r2((num(v(ws, `N${r}`)) || 0) * 100),
        roundTo: digits == null ? 0 : digits <= -3 ? 1000 : digits === -2 ? 100 : digits === -1 ? 10 : 1,
        typedGainPct: num(v(ws, `O${r}`)) != null && !f(ws, `O${r}`) ? r2(num(v(ws, `O${r}`)) * 100) : null,
        workbookUnitPrice: num(v(ws, `F${r}`)), workbookTotal: num(v(ws, `G${r}`)), workbookGain: num(v(ws, `P${r}`)),
      });
    }
  }
  return out;
}

/**
 * The whole workbook: every panel sheet as a cost sheet, with the Summary's labour and margin, the
 * recalculation, and each difference from the workbook explained.
 */
export function readCostWorkbook(buffer, fileName = 'workbook.xlsx') {
  if (!buffer?.length) throw bad('Attach the costing workbook (.xlsx).');
  let wb;
  try { wb = XLSX.read(buffer, { type: 'buffer', cellFormula: true, cellDates: false, cellNF: false, cellStyles: false }); }
  catch { throw bad(`"${fileName}" could not be read as an Excel workbook.`); }
  const panelNames = wb.SheetNames.filter((s) => isPanelSheet(wb.Sheets[s]));
  if (!panelNames.length) throw bad('No panel costing sheet was found (a sheet with "Item Description", "LP" and "Amount" in row 1).');
  const summary = readSummary(wb, panelNames);
  const panels = panelNames.map((name) => {
    const p = readPanelSheet(wb.Sheets[name], name);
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
    let workbookCounted = 0;
    for (const row of p.rows) {
      const now = amountAt(row.where);
      if (row.counted) workbookCounted += row.workbookAmount || 0;
      const was = row.workbookAmount;
      const differs = was == null ? now !== 0 : Math.abs(now - was) > 0.005;
      if (differs || row.why?.length) {
        differences.push({ row: row.row, label: row.label, workbook: was, recalculated: now, change: r2(now - (was || 0)), counted: row.counted, reasons: row.why?.length ? row.why : ['recalculated from the inputs'] });
      }
    }
    return {
      sheetName: name, title: s?.title || name.trim(), sheet: p.sheet, pricing, notes: p.notes,
      workbook: { rmCost: p.workbookTotal, totalRow: p.totalRow, unitPrice: s?.workbookUnitPrice ?? null, total: s?.workbookTotal ?? null, gain: s?.workbookGain ?? null, typedGainPct: s?.typedGainPct ?? null, countedRows: `${p.sumFrom}–${p.sumTo}` },
      recalculated: { rmCost: res.rmCost, labour: res.labour, unitCost: res.unitCost, unitPrice: res.unitPrice, total: res.total, gain: res.gain, gainPctOnPrice: res.gainPctOnPrice, warnings: res.warnings },
      differences: differences.filter((d) => d.counted || d.reasons.some((x) => /#REF|not a number/.test(x))).slice(0, 200),
      differencesBelowTotal: differences.filter((d) => !d.counted).length,
    };
  });
  const grand = panels.reduce((t, p) => ({ workbook: r2(t.workbook + (p.workbook.total || 0)), recalculated: r2(t.recalculated + p.recalculated.total) }), { workbook: 0, recalculated: 0 });
  return { fileName, panels, grandTotal: grand, sheetsSkipped: wb.SheetNames.filter((s) => !panelNames.includes(s)) };
}

export default { readCostWorkbook, readPanelSheet, readSummary, parseLengthFormula, parseSectionFormula, isPanelSheet };
