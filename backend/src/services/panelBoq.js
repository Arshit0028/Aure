import XLSX from 'xlsx';
import { badRequest } from '../utils/errors.js';

/**
 * Reads an HT / LT panel BOQ workbook (round 114) — the layout the panel orders arrive in:
 *
 *   one sheet per panel   title row ("BOQ : PCC PANEL-1."), a header row (Sr. No. · Item
 *                         description · Make · Cat no · Qty · Unit), then feeder sections — a row
 *                         whose Sr. No. is a letter or a feeder range ("A", "D1-D3", "D8-D20") with
 *                         the feeder's set count — and under each its components, quantities for
 *                         ONE panel (already multiplied out for the feeder's sets).
 *   a panel schedule      a sheet listing every panel and how many are ordered ("Tech": MAIN PCC
 *                         PANEL-1 · 1, APFC PANEL 250kVAR · 12, LDB-1 TO 3 · 3 …).
 *   a spares list         "Mandatory Spares LIST" — read and shown, never taken as a panel.
 *
 * Found by what the headings say, not by position: a renamed heading, an inserted column, a title
 * row more or less, a different sheet order all read the same. Prices are not needed (a BOQ has
 * none). Nothing is written here — the caller shows the result and saves what is confirmed.
 */

const text = (x) => (x == null ? '' : String(x).replace(/\s+/g, ' ').trim());
export const norm = (x) => text(x).toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9.]+/g, ' ').replace(/(^|\s)\.+|\.+(\s|$)/g, ' ').replace(/\s+/g, ' ').trim();
/** A number, also typed as text ("1,250", "2 nos", "4.5"). Text that is not one reads as null. */
export function numOf(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const m = /^\s*(-?\d[\d,]*(?:\.\d+)?)\s*(?:nos?|no\.|pcs|sets?|mtrs?|m|kg|ltr|rmt)?\.?\s*$/i.exec(String(v ?? ''));
  return m ? Number(m[1].replace(/,/g, '')) : null;
}

/* Header words, by meaning. */
const FIELD = {
  sno: /^(s|sr|sl|ser|serial|item)? ?no\.?$|^(sno|srno|slno|sn)$|^(s|sr|sl) n$/,
  /* "ItemName" is the ERP's own BOM import layout (ItemName · ItemType · Quantity · Unit · RateType · BaseRate). */
  description: /^(item )?desc(r|ription)?( of (the )?(goods|items?|materials?|works?))?$|^particulars?$|^(item|material|component) ?(description|details|name)$|^(item|items|material|materials)$/,
  make: /^(make|makes|brand|manufacturer|mfr|mfg|oem|preferred make|make model)$/,
  catalogue: /^(cat|catalogue|catalog|cat no|cat\. no|catalogue no|catalog no|catalogue number|cat ref|part no|part number|model no|type no)$/,
  qty: /^(qty|qnty|qty\.|quantity|quantities|nos|qty nos|qty per panel|req qty|reqd qty|required qty)$/,
  uom: /^(uom|u o m|unit|units|unit of measure)$/,
};
const fieldOf = (cell) => {
  const n = norm(cell).replace(/\./g, '');
  if (!n || n.length > 40) return null;
  return Object.keys(FIELD).find((k) => FIELD[k].test(n)) || null;
};

function grid(ws) {
  return XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, blankrows: true });
}

/** The header row (first 15 rows) and the column of each field. Needs a description and a quantity. */
export function findHeader(rows) {
  let best = null;
  for (let r = 0; r < Math.min(rows.length, 15); r += 1) {
    const map = {};
    (rows[r] || []).forEach((cell, c) => {
      const f = fieldOf(cell);
      if (f && map[f] == null) map[f] = c;
    });
    if (map.description == null || map.qty == null) continue;
    const score = Object.keys(map).length;
    if (!best || score > best.score) best = { row: r, map, score };
  }
  return best;
}

/*
 * A panel sheet's own price (round 119): label / value pairs beside or above the component table —
 *
 *   Panel                           UPS SDB-12.1 TO 12.7
 *   Panel qty                       7
 *   Panel price each (Rs)           492210.2
 *   PO discount %                   14.5461%
 *
 * — the layout of a BOM import file prepared with the PO's prices, one sheet per panel. Labels are
 * read outside the table's own columns only; the value is the first filled cell to the label's
 * right. A percentage is read as Excel shows it (a cell formatted as % holding 0.145 is 14.5%).
 * Null when the sheet carries no panel price.
 */
const BLOCK = {
  rate: /^(panel |selling |unit |sale )?(price|rate)( each| per panel)?( inr| rs)?$/,
  qty: /^(panel )?(qty|quantity)( of panels)?$|^no of panels$/,
  name: /^panel( name)?$/,
  sno: /^po (sr|sr no|s no|line|line no)$/,
  discount: /^(po )?discount( percent)?$/,
};
const MONEY_TEXT = /₹|\brs\.?|\binr\b|\/-\s*$/gi;
export function readPanelPrice(ws, rows, tableCols = []) {
  const skip = new Set(tableCols.filter((c) => c != null));
  const out = {};
  for (let r = 0; r < Math.min(rows.length, 60); r += 1) {
    const row = rows[r] || [];
    for (let c = 0; c < row.length; c += 1) {
      if (skip.has(c) || typeof row[c] !== 'string') continue;
      const raw = row[c];
      const label = norm(raw.replace(/[()₹%:]/g, ' '));
      if (!label || label.length > 40) continue;
      const key = Object.keys(BLOCK).find((k) => BLOCK[k].test(label));
      if (!key || out[key] != null) continue;
      let v = null; let vc = -1;
      for (let k = c + 1; k < Math.min(row.length, c + 4); k += 1) if (row[k] != null && text(row[k]) !== '') { v = row[k]; vc = k; break; }
      if (v == null) continue;
      if (key === 'name') { if (typeof v === 'string' && numOf(v) == null) out.name = text(v).slice(0, 200); continue; }
      let n = numOf(typeof v === 'string' ? v.replace(MONEY_TEXT, '').replace(/%\s*$/, '').trim() : v);
      if (n == null) continue;
      if (key === 'discount') {
        /* Read as Excel shows it: 0.1454… in a cell formatted as a percentage is 14.54…%. */
        const fmt = ws?.[XLSX.utils.encode_cell({ r, c: vc })]?.z;
        if (typeof v === 'number' && (fmt ? fmt.includes('%') : raw.includes('%') && n > 0 && n < 1)) n *= 100;
        if (!(n >= 0 && n <= 100)) continue;
      }
      out[key] = n;
      if (key === 'rate') out.row = r + 1;
    }
  }
  if (out.rate == null || !(out.rate >= 0)) return null;
  return { rate: Math.round(out.rate * 100) / 100, qty: out.qty > 0 ? out.qty : null, name: out.name || null, sno: out.sno ?? null, discountPercent: out.discount ?? null, row: out.row };
}

/* A feeder / section marker in the Sr. No. column: "A", "B", "D1-D3", "D8-D20", "D21", "B1-B4", "II". */
const SECTION = /^[A-Z]{1,4}\d{0,3}(\s*(-|–|to|,|&)\s*[A-Z]{0,4}\d{1,3})*\.?$/i;
const TOTAL = /^(grand |sub ?|net )?total\b/i;
const setsIn = (...cells) => {
  for (const c of cells) {
    const m = /\bqty\s*[=:-]?\s*(\d+)/i.exec(text(c));
    if (m) return Number(m[1]);
  }
  return null;
};

/** "BOQ : 250kvar APFC PANEL (QTY-12NOS)." → { name: "250kvar APFC PANEL", qty: 12 }. */
export function panelTitle(raw) {
  let t = text(raw).replace(/^(boq|bom|bill of (quantities|materials?))\s*[:\-–]\s*/i, '');
  const q = /\(\s*qty\s*[-:=]?\s*(\d+)\s*(nos?|no'?s|sets?)?\.?\s*\)/i.exec(t);
  if (q) t = t.replace(q[0], ' ');
  t = t.replace(/[.\s]+$/, '').replace(/\s+/g, ' ').trim();
  return { name: t, qty: q ? Number(q[1]) : null };
}

/**
 * How many panels a name that ends in a range stands for. Pure. Tested.
 *
 *   "LDB- 1 TO 3" → 3 · "UPS PDB PANEL-1 TO 5" → 5 · "UPS SDB PANEL-12.1 TO 12.7" → 7
 *
 * Sub-panels are numbered within their parent ("12.1 … 12.7"). The range used to be read with the
 * decimals stripped first, so "12.1 TO 12.7" became "12 TO 12" and the line was ordered as ONE
 * panel instead of seven — on the JST Nagpur order that was 81 panels punched for 87 ordered.
 * A range across parents ("12.1 TO 13") counts nothing it can be sure of and reads as null.
 */
export function rangeQty(name) {
  const m = /(\d+)(?:\.(\d+))?\s*(?:to|-|–)\s*(\d+)(?:\.(\d+))?\s*$/i.exec(text(name).replace(/[.\s]+$/, ''));
  if (!m) return null;
  const [, a, a2, b, b2] = m;
  let n;
  if (a2 != null && b2 != null) {
    if (Number(a) !== Number(b)) return null;
    n = Number(b2) - Number(a2) + 1;
  } else if (a2 != null || b2 != null) {
    return null;
  } else {
    n = Number(b) - Number(a) + 1;
  }
  /* Panel numbers stay below 1000; "2024-2026" is a year range, not three panels. */
  if ([a, b].some((x) => Number(x) >= 1000)) return null;
  return n > 1 && n <= 500 ? n : null;
}

/** What kind of panel, for grouping and the product choice: PCC, APFC, UPS DB, UPS SDB, LDB … */
export function panelType(name) {
  const n = ` ${norm(name)} `;
  if (/ (apfc|capacitor) /.test(n) || /kvar/.test(n)) return 'APFC panel';
  if (/ ups p?sdb /.test(n)) return 'UPS SDB';
  if (/ ups pdb /.test(n)) return 'UPS PDB';
  if (/ ups (db|dist)/.test(n)) return 'UPS DB';
  if (/ pcc /.test(n)) return 'PCC panel';
  if (/ mcc /.test(n)) return 'MCC panel';
  if (/ (ldb|mldb|lighting) /.test(n)) return 'LDB';
  if (/ (pdb|ppdb|power dist)/.test(n)) return 'PDB';
  if (/ (sdb) /.test(n)) return 'SDB';
  if (/ (db) /.test(n)) return 'DB';
  if (/ (vcb|rmu|ht|mv) /.test(n)) return 'HT panel';
  const w = text(name).replace(/[-–(].*$/, '').replace(/\d.*$/, '').trim();
  return w || 'Panel';
}

/** Reads one panel sheet. Null when the sheet is not a panel BOQ (no header, no component). */
export function readPanelSheet(ws, sheetName) {
  const rows = grid(ws);
  const h = findHeader(rows);
  if (!h) return null;
  const { map } = h;
  if (map.make == null && map.uom == null && map.catalogue == null) return null; // a list, not a BOQ
  const titleRow = rows.slice(0, h.row).map((r) => (r || []).map(text).filter(Boolean).join(' ')).find(Boolean) || '';
  const title = panelTitle(titleRow || sheetName);
  const at = (r, f) => (map[f] == null ? null : r[map[f]]);
  const sections = [];
  const lines = [];
  const skipped = [];
  let current = null;
  for (let i = h.row + 1; i < rows.length; i += 1) {
    const r = rows[i] || [];
    const sno = text(at(r, 'sno'));
    const desc = text(at(r, 'description'));
    const make = text(at(r, 'make'));
    const cat = text(at(r, 'catalogue'));
    const qRaw = at(r, 'qty');
    const qty = numOf(qRaw);
    const uom = text(at(r, 'uom'));
    if (!sno && !desc && qty == null) continue;
    const isSection = sno && SECTION.test(sno) && !/^\d+(\.\d+)?$/.test(sno) && !(make && qty != null && uom && !/^set/i.test(uom) && map.sno != null && /^[a-z]$/.test(sno));
    if (isSection && desc) {
      const sets = (qty != null && qty > 0 ? qty : null) ?? setsIn(make, cat, desc);
      const note = [make, cat].filter((x) => x && !/\bqty\b/i.test(x)).join(' · ');
      current = { code: sno.replace(/\.$/, '').toUpperCase().slice(0, 12), title: desc.replace(/\s*[:\-–]\s*$/, ''), sets, note, row: i + 1 };
      /* A heading that contradicts itself: "B1-B14 MCCB-32A TP = 10 NOS" with 14 sets (round 114).
         The components are taken as written either way; the BOQ is named for Design to check. */
      const said = /=\s*(\d+)\s*nos\b/i.exec(desc);
      if (said && sets && Number(said[1]) !== sets) current.mismatch = { heading: Number(said[1]), sets };
      sections.push(current);
      continue;
    }
    if (!desc) { if (qty != null) skipped.push({ row: i + 1, text: text(qRaw), reason: 'a quantity with no description' }); continue; }
    if (TOTAL.test(desc) && !sno) { skipped.push({ row: i + 1, text: desc, reason: 'total row' }); continue; }
    if (qty == null || !(qty > 0)) {
      skipped.push({ row: i + 1, text: desc.slice(0, 80), reason: qRaw == null || text(qRaw) === '' ? 'no quantity (a heading or note)' : `quantity "${text(qRaw)}" is not a number` });
      continue;
    }
    lines.push({ row: i + 1, section: current?.code || '', description: desc, make, catalogueNo: cat, qty, uom: uom || 'Nos' });
  }
  if (!lines.length) return null;
  const sheetPrice = readPanelPrice(ws, rows, Object.values(map));
  /* With no title above the table, the panel's own name on its price block names it better than the sheet. */
  const name = (!titleRow && sheetPrice?.name ? panelTitle(sheetPrice.name).name : title.name) || sheetName;
  return {
    key: sheetName, sheet: sheetName, titleRow, name, titleQty: title.qty, sheetQty: sheetPrice?.qty ?? null, sheetPrice,
    type: panelType(name), headerRow: h.row + 1, sections, lines, skipped,
  };
}

/* ---------------------------------- schedule ----------------------------------- */

const STOP = new Set(['main', 'panel', 'panels', 'boq', 'the', 'of', 'for', 'nos', 'no', 'qty', 'board', 'and']);
const tokens = (s) => norm(s).replace(/\./g, ' ').split(' ').filter((t) => t && !STOP.has(t));
const weight = (t) => (/^\d+(kvar|kva|kw|mva|a|amp|amps)$/.test(t) ? 3 : /^\d+$/.test(t) ? 2 : 1);
/** Pure: how alike two panel names are, 0..1 (ratings and numbers count most). Tested. */
export function nameScore(a, b) {
  const A = tokens(a); const B = tokens(b);
  if (!A.length || !B.length) return 0;
  if (A.join(' ') === B.join(' ')) return 1;
  const bag = new Map(); for (const t of B) bag.set(t, (bag.get(t) || 0) + 1);
  let common = 0;
  for (const t of A) { if (bag.get(t)) { common += weight(t); bag.set(t, bag.get(t) - 1); } }
  const wa = A.reduce((s, t) => s + weight(t), 0); const wb = B.reduce((s, t) => s + weight(t), 0);
  return (2 * common) / (wa + wb);
}

/** A schedule sheet: description + quantity, no make / unit, each row naming a panel. */
function readSchedule(ws, sheetName) {
  const rows = grid(ws);
  const h = findHeader(rows);
  if (!h || h.map.make != null || h.map.catalogue != null) return null;
  const out = [];
  for (let i = h.row + 1; i < rows.length; i += 1) {
    const r = rows[i] || [];
    const name = text(r[h.map.description]);
    const qty = numOf(r[h.map.qty]);
    if (!name || TOTAL.test(name) || /grand total|total amount/i.test(name)) continue;
    if (qty == null) continue;
    out.push({ row: i + 1, name, qty });
  }
  return out.length ? { sheet: sheetName, entries: out } : null;
}

/* ------------------------------------ spares ------------------------------------ */

function readSpares(ws, sheetName) {
  const rows = grid(ws);
  const title = text((rows[0] || []).find((c) => text(c)));
  if (!/spare/i.test(`${sheetName} ${title}`)) return null;
  const h = findHeader(rows);
  const lines = [];
  for (let i = (h ? h.row + 1 : 1); i < rows.length; i += 1) {
    const r = rows[i] || [];
    const desc = text(h ? r[h.map.description] : r[1]);
    if (!desc) continue;
    const qtys = (r || []).slice(h ? h.map.description + 1 : 2).map(text).filter(Boolean);
    lines.push({ row: i + 1, description: desc, quantity: qtys.join(' · ') });
  }
  return { sheet: sheetName, title: title || sheetName, lines };
}

/* ------------------------------------ workbook ----------------------------------- */

/**
 * The whole workbook: panels with their quantity from the schedule (else the title's "(QTY-12NOS)",
 * else a range "1 TO 3", else 1), every difference listed.
 */
export function readPanelBoq(buffer, fileName = 'workbook.xlsx') {
  let wb;
  try { wb = XLSX.read(buffer, { type: 'buffer', cellDates: false, cellNF: true }); } catch { throw badRequest(`"${fileName}" could not be read as a spreadsheet.`); }
  const panels = [];
  const schedules = [];
  const spares = [];
  const notPanels = [];
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    const sp = readSpares(ws, name);
    if (sp) { spares.push(sp); continue; }
    const p = readPanelSheet(ws, name);
    if (p) { panels.push(p); continue; }
    const s = readSchedule(ws, name);
    if (s) { schedules.push(s); continue; }
    notPanels.push(name);
  }
  if (!panels.length) {
    /* Say what the first sheets do start with, so the file can be put right without guessing. */
    const seen = notPanels.slice(0, 2).map((name) => {
      const first = grid(wb.Sheets[name]).slice(0, 15).map((r) => (r || []).map(text).filter(Boolean)).find((r) => r.length >= 2);
      return first ? `"${name}" starts with ${first.slice(0, 6).join(' · ').slice(0, 90)}` : `"${name}" is empty`;
    });
    throw badRequest(`No panel BOQ sheet in "${fileName}": a panel sheet needs a header row with a description (Item Description or ItemName), a quantity, and a make or unit column, with the panel's components under it.${seen.length ? ` Sheet ${seen.join('; sheet ')}.` : ''}${notPanels.length > 2 ? ` ${notPanels.length} sheets in all.` : ''}`, { kind: 'NO_PANEL_SHEET', sheets: notPanels.slice(0, 20) });
  }

  /* Schedule ↔ panel sheets: best matches first, one to one. */
  const warnings = [];
  const schedule = schedules.sort((a, b) => b.entries.length - a.entries.length)[0] || null;
  const entries = schedule ? schedule.entries.map((e) => ({ ...e })) : [];
  const pairs = [];
  for (const [ei, e] of entries.entries()) {
    for (const [pi, p] of panels.entries()) {
      const s = Math.max(nameScore(e.name, p.name), nameScore(e.name, p.sheet));
      if (s >= 0.6) pairs.push({ ei, pi, s });
    }
  }
  pairs.sort((a, b) => b.s - a.s || a.ei - b.ei);
  const usedE = new Set(); const usedP = new Set();
  for (const x of pairs) {
    if (usedE.has(x.ei) || usedP.has(x.pi)) continue;
    usedE.add(x.ei); usedP.add(x.pi);
    entries[x.ei].sheet = panels[x.pi].sheet;
    panels[x.pi].scheduleName = entries[x.ei].name;
    panels[x.pi].scheduleQty = entries[x.ei].qty;
    panels[x.pi].scheduleRow = entries[x.ei].row;
  }
  for (const p of panels) {
    const counted = rangeQty(p.name);
    if (p.scheduleQty != null) { p.quantity = p.scheduleQty; p.quantitySource = 'SCHEDULE'; }
    else if (p.titleQty != null) { p.quantity = p.titleQty; p.quantitySource = 'TITLE'; }
    else if (p.sheetQty != null) { p.quantity = p.sheetQty; p.quantitySource = 'SHEET'; }
    else if (counted) { p.quantity = counted; p.quantitySource = 'RANGE'; }
    else { p.quantity = 1; p.quantitySource = 'DEFAULT'; }
    if (p.scheduleQty != null && counted && counted !== p.scheduleQty) {
      warnings.push({ sheet: p.sheet, message: `${p.name}: the name is a range of ${counted} panels but the schedule says ${p.scheduleQty} — ${p.scheduleQty} taken; check it.` });
    }
    for (const s of p.sections.filter((x) => x.mismatch)) {
      const first = p.lines.find((l) => l.section === s.code);
      warnings.push({ sheet: p.sheet, kind: 'FEEDER', message: `${p.name}, feeder ${s.code} (row ${s.row}): the heading says ${s.mismatch.heading} NOS but the feeder is ${s.mismatch.sets} set(s)${first ? ` and its components are for ${s.mismatch.sets} (e.g. ${first.qty} × ${first.description.length > 44 ? `${first.description.slice(0, 44).trim()}…` : first.description})` : ''}. The components are taken as written — check the heading with Design.` });
    }
    if (p.scheduleQty != null && p.titleQty != null && p.scheduleQty !== p.titleQty) {
      warnings.push({ sheet: p.sheet, message: `${p.name}: the schedule says ${p.scheduleQty}, the sheet title says ${p.titleQty} — ${p.scheduleQty} taken.` });
    }
    if (schedule && p.scheduleQty == null) warnings.push({ sheet: p.sheet, message: `${p.name} (sheet "${p.sheet}") is not on the panel schedule — ${p.quantity} taken${p.quantitySource === 'DEFAULT' ? '' : ` from the ${p.quantitySource === 'TITLE' ? 'sheet title' : 'name'}`}; check it.` });
  }
  const unscheduled = entries.filter((e) => !e.sheet);
  for (const e of unscheduled) {
    const spare = /spare/i.test(e.name) && spares.length;
    warnings.push({ sheet: schedule.sheet, message: spare
      ? `${e.name} (${e.qty}) is the spares list "${spares[0].sheet}" — not a panel; order the spares as their own line if they are supplied.`
      : `${e.name} (${e.qty}) on the schedule has no sheet of its own — not imported.` });
  }
  const scheduledTotal = entries.reduce((t, e) => t + (Number(e.qty) || 0), 0);
  const units = panels.reduce((t, p) => t + p.quantity, 0);
  const materials = new Set(panels.flatMap((p) => p.lines.map((l) => materialKey(l.description, l.make))));
  return {
    file: fileName,
    schedule: schedule ? { sheet: schedule.sheet, entries, total: scheduledTotal } : null,
    panels,
    spares,
    otherSheets: notPanels,
    warnings,
    summary: {
      sheets: wb.SheetNames.length, panels: panels.length, units,
      lines: panels.reduce((t, p) => t + p.lines.length, 0),
      materials: materials.size,
      types: [...new Set(panels.map((p) => p.type))],
    },
  };
}

/** The key a component is remembered by: its description and make, normalised. */
export function materialKey(description, make) {
  return `${norm(description)}|${norm(make)}`.slice(0, 400);
}

/**
 * A panel as the panel cost sheet a quotation / order line carries (services/costSheet/engine.js):
 * one group per feeder section (its sets in the note — the component quantities are already for
 * one panel), the components as lines. No enclosure or busbar block: a BOQ has none.
 */
export function panelToSheet(p) {
  const groups = [];
  const byCode = new Map();
  const groupFor = (code) => {
    const k = code || '';
    if (byCode.has(k)) return byCode.get(k);
    const s = p.sections.find((x) => x.code === code);
    const g = {
      code: (code || '').slice(0, 6),
      title: s ? `${s.code} ${s.title}`.slice(0, 200) : 'General',
      count: 1,
      note: s ? [s.sets ? `${s.sets} set(s)` : '', s.note].filter(Boolean).join(' · ').slice(0, 300) : '',
      lines: [],
    };
    byCode.set(k, g); groups.push(g);
    return g;
  };
  for (const l of p.lines) {
    groupFor(l.section).lines.push({
      description: l.description.slice(0, 600), qtyPer: l.qty, uom: (l.uom || 'Nos').slice(0, 20),
      make: l.make.slice(0, 80), catalogueNo: l.catalogueNo.slice(0, 60),
    });
  }
  return {
    title: p.name.slice(0, 120),
    enclosure: { include: false, sections: [] },
    busbars: { include: false, lines: [] },
    groups,
    labour: { days: 0, ratePerDay: 0 },
  };
}

export default { readPanelBoq, readPanelSheet, panelToSheet, materialKey, nameScore, panelTitle, panelType, numOf, findHeader, rangeQty, readPanelPrice };
