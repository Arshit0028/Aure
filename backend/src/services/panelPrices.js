import XLSX from 'xlsx';
import { badRequest } from '../utils/errors.js';
import { nameScore, norm, numOf } from './panelBoq.js';

/**
 * Panel prices (round 118) — the customer's price schedule read next to the panel BOQ, so a panel
 * order is punched (or re-priced) at the prices the customer ordered at, not typed again.
 *
 *   the price list    any sheet with a description and a rate column — the customer's "price
 *                     schedule" (Sr. No · Description · Rate each · Qty · Amount), the same sheet
 *                     inside the BOQ workbook, or a workbook of its own. Found by its headings.
 *   its totals        "Grand Total", "Less discount – 14.54%", "Net total": read, checked against
 *                     the lines, and the discount turned into the one percentage that reproduces
 *                     the printed amount (a printed 14.54% of ₹22,05,39,858.05 is not the printed
 *                     ₹3,20,79,858.00 — the amount is what was agreed, so the amount decides).
 *   matching          a price line ↔ a panel: by the BOQ sheet named on it, else by name
 *                     (nameScore — ratings and numbers count most). Exact names are taken; a close
 *                     name is offered but must be confirmed; "PANEL-1" is never "PANEL-12".
 *
 * Pure: nothing here reads the database or saves anything. The callers show the result; Sales
 * confirms what is used.
 */

const text = (x) => (x == null ? '' : String(x).replace(/\s+/g, ' ').trim());
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
/** A figure in a message, written the way the plant reads money: 3,20,79,858.00. */
const fig = (n) => Number(n).toLocaleString('en-IN', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 });
const head = (cell) => norm(cell).replace(/[().₹:/]+/g, ' ').replace(/\s+/g, ' ').trim();
/** Money as typed: 1722684.5, "17,22,684.50", "₹ 1,722,684.50", "Rs. 45,373.10/-". */
const moneyOf = (v) => (typeof v === 'string' ? numOf(v.replace(/₹|\brs\.?|\binr\b|\/-\s*$/gi, '').trim()) : numOf(v));

/* Header words, by meaning. A header cell longer than 40 characters is a sentence, not a heading. */
const FIELD = {
  sno: /^(s|sr|sl|ser|serial|po sr|item)? ?no$|^(sno|srno|slno|sn|sr|po sr)$/,
  sheet: /^(boq )?sheet( name)?$/,
  description: /^(item |panel )?desc(r|ription)?( of (the )?(goods|items?|panels?|works?))?( as in po)?$|^particulars?$|^panel( name| description)?$|^(item|items|name)$/,
  rate: /^(unit |panel |basic )?(rate|price)( each| per (unit|no|nos|panel|set))?( inr| rs)?$|^rate each( inr| rs)?$|^ex ?works (rate|price)( each)?$/,
  qty: /^(qty|qnty|quantity|quantities|nos|no of panels|qty nos)$/,
  amount: /^(total )?(amount|value)( inr| rs)?$|^total( inr| rs)?$|^total (price|value)$/,
  status: /^status$/,
};
const fieldOf = (cell) => {
  const h = head(cell);
  if (!h || h.length > 40) return null;
  return Object.keys(FIELD).find((k) => FIELD[k].test(h)) || null;
};

/** The heading row of a price sheet (first 30 rows): it needs a description and a rate. */
export function findPriceHeader(rows) {
  let best = null;
  for (let r = 0; r < Math.min(rows.length, 30); r += 1) {
    const map = {};
    (rows[r] || []).forEach((cell, c) => {
      const f = fieldOf(cell);
      if (f && map[f] == null) map[f] = c;
    });
    if (map.description == null || map.rate == null) continue;
    const score = Object.keys(map).length;
    if (!best || score > best.score) best = { row: r, map, score };
  }
  return best;
}

const TOTAL = /^(grand )?total( amount| value| price)?( inr| rs| \(inr\))?\b|^sub ?total\b|\btotal amount\b/i;
const DISCOUNT = /\bdiscount\b|\bless\b.*\b(disc|rebate)/i;
const NET = /\bnet (total|amount|value|price)\b|^net\b/i;
const TAX = /\b(gst|igst|cgst|sgst|tax|vat)\b/i;
const REMOVED = /\b(removed|cancel+ed|cancel|excluded?|dropped|deleted|not ordered)\b/i;

/** Reads one sheet as a price list, or null when it is not one. Pure. */
export function readPriceSheet(rows, sheetName = 'Sheet1') {
  const h = findPriceHeader(rows);
  if (!h) return null;
  const at = (r, f) => (h.map[f] == null ? null : r[h.map[f]]);
  const entries = [];
  const skipped = [];
  const totals = {};
  for (let i = h.row + 1; i < rows.length; i += 1) {
    const r = rows[i] || [];
    /* The label of a total or a discount row is in the description column or, merged, in any
       column before the money — read the whole row's words. */
    const name = text(at(r, 'description'));
    const words = (r || []).map(text).filter((x) => x && moneyOf(x) == null).join(' ');
    const rate = moneyOf(at(r, 'rate'));
    const qty = numOf(at(r, 'qty'));
    const amount = moneyOf(at(r, 'amount'));
    if (!name && !words && rate == null && amount == null) continue;
    const label = name || words;
    if (DISCOUNT.test(label)) {
      const pct = /(\d+(?:\.\d+)?)\s*%/.exec(label);
      totals.discount = { text: label.slice(0, 120), printedPercent: pct ? Number(pct[1]) : null, amount: amount ?? rate ?? null, row: i + 1 };
      continue;
    }
    if (NET.test(label)) { totals.net = { amount: amount ?? rate ?? null, row: i + 1 }; continue; }
    if (TAX.test(label) && !rate) { totals.tax = { text: label.slice(0, 120), amount: amount ?? null, row: i + 1 }; continue; }
    if (TOTAL.test(label)) { totals.grand = { amount: amount ?? null, qty: qty ?? null, row: i + 1 }; continue; }
    if (!name) { skipped.push({ row: i + 1, text: words.slice(0, 80), reason: 'no description' }); continue; }
    if (rate == null) { skipped.push({ row: i + 1, text: name.slice(0, 80), reason: text(at(r, 'rate')) ? `rate "${text(at(r, 'rate'))}" is not a number` : 'no rate' }); continue; }
    if (rate < 0) { skipped.push({ row: i + 1, text: name.slice(0, 80), reason: 'a negative rate' }); continue; }
    const status = text(at(r, 'status'));
    entries.push({
      row: i + 1, sheet: sheetName, sno: text(at(r, 'sno')) || null, name: name.slice(0, 200),
      boqSheet: text(at(r, 'sheet')) || null, rate: r2(rate), qty: qty != null && qty > 0 ? qty : null,
      amount: amount != null ? r2(amount) : null, status: status || null, excluded: REMOVED.test(status),
    });
  }
  if (!entries.length) return null;
  return { sheet: sheetName, headerRow: h.row + 1, entries, skipped, totals };
}

/**
 * The checks a buyer would do with a calculator, done once: each line's rate × qty against its
 * amount, the lines against the grand total, the quantities against the printed total quantity,
 * and the discount — printed % against the printed amount. Pure. Tested.
 */
export function checkPriceList(list) {
  const warnings = [];
  const live = list.entries;
  for (const e of live) {
    if (e.qty != null && e.amount != null && Math.abs(r2(e.rate * e.qty) - e.amount) > 0.01) {
      warnings.push({ row: e.row, kind: 'LINE', message: `Row ${e.row} (${e.name}): ${fig(e.rate)} × ${e.qty} = ${fig(r2(e.rate * e.qty))}, but the amount says ${fig(e.amount)}.` });
    }
  }
  const lineTotal = r2(live.reduce((t, e) => t + (e.amount ?? (e.qty != null ? e.rate * e.qty : e.rate)), 0));
  const qtyTotal = live.reduce((t, e) => t + (e.qty ?? 0), 0);
  const g = list.totals.grand;
  if (g?.amount != null && Math.abs(g.amount - lineTotal) > 0.01) {
    warnings.push({ row: g.row, kind: 'TOTAL', message: `The lines add up to ${fig(lineTotal)}, but the grand total says ${fig(g.amount)}.` });
  }
  if (g?.qty != null && Math.abs(g.qty - qtyTotal) > 1e-9) {
    warnings.push({ row: g.row, kind: 'QTY', message: `The quantities add up to ${qtyTotal}, but the total quantity says ${g.qty} — ask the customer which is right.` });
  }
  /* The discount: the amount, when printed, is what was agreed; the percentage that reproduces it. */
  const d = list.totals.discount;
  const base = g?.amount ?? lineTotal;
  let discount = null;
  if (d) {
    const fromAmount = d.amount != null && base > 0 ? (d.amount / base) * 100 : null;
    const percent = fromAmount ?? d.printedPercent ?? null;
    discount = { printedPercent: d.printedPercent, amount: d.amount, percent: percent != null ? Math.round(percent * 1e10) / 1e10 : null, text: d.text, row: d.row };
    if (fromAmount != null && d.printedPercent != null && Math.abs(fromAmount - d.printedPercent) > 0.005) {
      warnings.push({ row: d.row, kind: 'DISCOUNT', message: `The discount is printed as ${d.printedPercent}% but its amount, ${fig(d.amount)}, is ${fromAmount.toFixed(4)}% of ${fig(base)} — ${fromAmount.toFixed(4)}% is used, so the net is the printed one. A flat ${d.printedPercent}% would give a different net.` });
    }
    const net = list.totals.net?.amount;
    if (net != null && d.amount != null && Math.abs(r2(base - d.amount) - net) > 0.01) {
      warnings.push({ row: list.totals.net.row, kind: 'NET', message: `Grand total less discount is ${fig(r2(base - d.amount))}, but the net total says ${fig(net)}.` });
    }
  }
  return { warnings, lineTotal, qtyTotal, discount, grandTotal: g?.amount ?? null, net: list.totals.net?.amount ?? null };
}

/** A workbook's price list: the sheet with the most priced lines. Null when it has none. */
export function readPriceList(buffer, fileName = 'prices.xlsx', { required = false } = {}) {
  let wb;
  try { wb = XLSX.read(buffer, { type: 'buffer', cellDates: false }); } catch {
    if (required) throw badRequest(`"${fileName}" could not be read as a spreadsheet.`);
    return null;
  }
  const found = [];
  for (const name of wb.SheetNames) {
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: null, blankrows: true });
    const list = readPriceSheet(rows, name);
    if (list) found.push(list);
  }
  if (!found.length) {
    if (required) throw badRequest(`No price list in "${fileName}": a price sheet needs a header row with a description and a rate column (Rate / Rate each / Unit price), and a line per panel under it.`);
    return null;
  }
  found.sort((a, b) => b.entries.length - a.entries.length);
  const list = found[0];
  return { file: fileName, ...list, check: checkPriceList(list), otherSheets: found.slice(1).map((x) => x.sheet) };
}

/**
 * Price lines ↔ panels, one to one, best matches first. `targets` are [{ key, sheet, name, alt }]
 * (alt: another name the panel goes by — its schedule name, the order line's description). Pure. Tested.
 *
 *   SHEET  the price line names the panel's BOQ sheet                  taken
 *   EXACT  the same name, once filler words are dropped (nameScore 1)   taken
 *   CLOSE  nearly the same (≥ 0.8)                                       offered, to be confirmed
 */
export function matchPrices(targets, entries) {
  const pairs = [];
  entries.forEach((e, ei) => {
    targets.forEach((t, ti) => {
      if (e.boqSheet && t.sheet && norm(e.boqSheet) === norm(t.sheet)) { pairs.push({ ei, ti, s: 2 }); return; }
      const s = Math.max(nameScore(e.name, t.name), t.alt ? nameScore(e.name, t.alt) : 0, t.sheet ? nameScore(e.name, t.sheet) : 0);
      if (s >= 0.8) pairs.push({ ei, ti, s });
    });
  });
  pairs.sort((a, b) => b.s - a.s || a.ei - b.ei || a.ti - b.ti);
  const usedE = new Set(); const usedT = new Set();
  const byKey = new Map();
  for (const p of pairs) {
    if (usedE.has(p.ei) || usedT.has(p.ti)) continue;
    usedE.add(p.ei); usedT.add(p.ti);
    const e = entries[p.ei];
    byKey.set(targets[p.ti].key, {
      row: e.row, sheet: e.sheet, name: e.name, rate: e.rate, qty: e.qty, amount: e.amount, excluded: e.excluded, status: e.status,
      how: p.s >= 2 ? 'SHEET' : p.s >= 1 ? 'EXACT' : 'CLOSE', score: Math.round(Math.min(p.s, 1) * 100) / 100,
    });
  }
  return {
    byKey,
    unmatchedEntries: entries.filter((_, i) => !usedE.has(i)).map((e) => ({ row: e.row, name: e.name, rate: e.rate, qty: e.qty, amount: e.amount, excluded: e.excluded })),
    unpriced: targets.filter((_, i) => !usedT.has(i)).map((t) => t.key),
  };
}

/** One line's value before tax, the way the order will compute it (services/salesTotals.js). Pure. */
export function lineValue(rate, qty, discountPercent = 0) {
  const gross = r2((Number(rate) || 0) * (Number(qty) || 0));
  return r2(gross - r2((gross * (Number(discountPercent) || 0)) / 100));
}

/** A discount percentage from a request: a number from 0 to 100, or null when none was given. */
export function discountOf(v, label = 'The discount') {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw badRequest(`${label} is a percentage from 0 to 100.`);
  return n;
}

export default { readPriceList, readPriceSheet, findPriceHeader, checkPriceList, matchPrices, lineValue, discountOf };
