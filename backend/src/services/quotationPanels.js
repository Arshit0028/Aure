import mongoose from 'mongoose';
import { normalizeSheet, computeSheet, ROUND_STEPS } from './costSheet/engine.js';
import { groupOf } from './productCatalog.js';
import { badRequest } from '../utils/errors.js';

/**
 * Quotation formats and the panel cost sheet on a quotation line (round 100).
 *
 *   STANDARD   the NEMR layout (cover, about, Annexure A commercial offer, terms, technical,
 *              closing) — what transformers (group A) are quoted in.
 *   PANEL      the HT / LT panel layout (Q26566): cover with the offer snapshot, an offer
 *              summary with the general terms, and one bill of material per panel line.
 *
 * A line for an MV (HT) or LV (LT) panel — Product Master groups C and D — carries the costing
 * workbook's panel sheet: enclosure, busbars, item groups, labour days × ₹/day and the margin.
 * The price it gives is worked out HERE with the same engine as the costing desk
 * (services/costSheet/engine.js, the workbook's formulas): what the screen showed is never taken
 * on trust. The salesperson may quote another rate; the calculated one stays on the line beside
 * it with the difference, so nobody has to ask what the sheet said.
 */

export const FORMATS = Object.freeze(['STANDARD', 'PANEL']);
/** Product Master groups priced with a panel cost sheet: C — MV (HT) Panel, D — LV (LT) Panel. */
export const PANEL_GROUPS = Object.freeze(['C', 'D']);

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const toNum = (v) => {
  if (v === '' || v == null) return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : null;
};
const line1 = (v, max) => (v == null ? '' : String(v).replace(/[\u0000-\u001f‪-‮]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max));
const lines = (v, max) => (v == null ? '' : String(v).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f‪-‮]/g, ' ')
  .split('\n').map((x) => x.replace(/\s+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, max));

/** The sheet's figures for one unit, the way the workbook's Summary row works them out. */
export function panelFigures(panel = {}, quantity = 1) {
  let sheet;
  try { sheet = normalizeSheet(panel.sheet || {}); }
  catch (e) { throw badRequest(`Panel cost sheet: ${e.message}`); }
  const markupPct = Math.min(1000, Math.max(-99, toNum(panel.markupPct) ?? 10));
  const roundTo = ROUND_STEPS.includes(toNum(panel.roundTo)) ? toNum(panel.roundTo) : 100;
  const result = computeSheet(sheet, { quantity: toNum(quantity) || 1, markupPct, roundTo });
  return { sheet, markupPct, roundTo, result };
}

/**
 * Prices every line that carries a panel sheet. Returns new line objects; lines without one are
 * returned as they came (a `panel` of null or without a sheet is removed from the line).
 *
 *   followCalculated (default true)  the line's rate IS the calculated price, recomputed on save
 *   followCalculated false           the rate the salesperson typed stands; the calculated price
 *                                    and the difference are recorded beside it
 */
export function applyPanelPricing(input = []) {
  return (input || []).map((line, i) => {
    if (!line || typeof line !== 'object') return line;
    const p = line.panel;
    if (p == null || typeof p !== 'object' || p.sheet == null || typeof p.sheet !== 'object') {
      if ('panel' in line) { const { panel: _drop, ...rest } = line; return rest; }
      return line;
    }
    const { sheet, markupPct, roundTo, result } = panelFigures(p, line.quantity);
    const calculatedRate = result.unitPrice;
    const follow = p.followCalculated !== false;
    const typed = toNum(line.rate);
    if (!follow && (typed == null || typed < 0)) throw badRequest(`Line ${i + 1}: give the rate you are quoting, or use the calculated price.`);
    const rate = follow ? calculatedRate : typed;
    const deviation = r2(rate - calculatedRate);
    return {
      ...line,
      rate,
      panel: {
        title: line1(p.title, 120) || line1(line.productName, 120) || line1(String(line.description || '').split('\n')[0], 120),
        feederDescription: line1(p.feederDescription, 120),
        feederRating: line1(p.feederRating, 60),
        printBom: p.printBom !== false,
        sheet,
        markupPct,
        roundTo,
        followCalculated: follow,
        rmCost: result.rmCost,
        labour: result.labour,
        unitCost: result.unitCost,
        calculatedRate,
        rateSource: deviation === 0 ? 'CALCULATED' : 'OVERRIDE',
        deviation,
        deviationPct: calculatedRate > 0 ? r2((deviation / calculatedRate) * 100) : 0,
        /* The margin the quoted rate actually leaves on the sheet's cost. */
        marginOnCostPct: result.unitCost > 0 ? r2((rate / result.unitCost - 1) * 100) : 0,
        warnings: result.warnings.slice(0, 50).map((w) => ({ code: w.code, message: String(w.message).slice(0, 300) })),
        calculatedAt: new Date(),
      },
    };
  });
}

/** Product Master group letter of each product id on the lines. */
async function groupsOf(lines = []) {
  const Item = mongoose.models.Item;
  const ids = [...new Set(lines.map((l) => String(l?.item?._id || l?.item || '')).filter((id) => /^[a-f0-9]{24}$/i.test(id)))];
  if (!Item || !ids.length) return new Map();
  const rows = await Item.find({ _id: { $in: ids } }).select('category specSheet').lean();
  return new Map(rows.map((r) => [String(r._id), groupOf(r).letter]));
}

/** True when any line is an HT / LT panel (by its sheet or by its product's group). */
export async function hasPanelLines(lines = []) {
  if ((lines || []).some((l) => l?.panel?.sheet)) return true;
  const g = await groupsOf(lines || []);
  return [...g.values()].some((x) => PANEL_GROUPS.includes(x));
}

/** The cover's subject and offer snapshot, cleaned. */
export function cleanCover(c) {
  if (c == null || typeof c !== 'object') return undefined;
  const snapshot = (Array.isArray(c.snapshot) ? c.snapshot : [])
    .map((r) => ({ label: line1(r?.label, 60), value: line1(r?.value, 120) }))
    .filter((r) => r.label && r.value)
    .slice(0, 8);
  return { subject: lines(c.subject, 300), snapshot };
}

/**
 * Settles format, cover and panel pricing on a create / update payload. On update, `current` is
 * the saved quotation: a payload without `format` keeps the saved one.
 */
export async function preparePanelPayload(payload, { current } = {}) {
  if (payload.format != null && payload.format !== '') {
    const f = String(payload.format).toUpperCase();
    if (!FORMATS.includes(f)) throw badRequest(`Quotation format must be one of ${FORMATS.join(', ')}.`);
    payload.format = f;
  } else if (current?.format) {
    delete payload.format;
  } else {
    payload.format = (await hasPanelLines(payload.lines || current?.lines || [])) ? 'PANEL' : 'STANDARD';
  }
  if ('offerCover' in payload) payload.offerCover = cleanCover(payload.offerCover);
  if (Array.isArray(payload.lines)) payload.lines = applyPanelPricing(payload.lines);
  return payload;
}

/**
 * A reader who neither writes quotations nor sees cost (costing desk, profit) gets each panel
 * line without its sheet and cost figures — the BOM title, feeder and the price stay. Same rule
 * as the costing desk's own redaction (modules/costing/routes.js). Mutates and returns `quotation`.
 */
export function redactPanelsFor(user, quotation, hasSalesPermission) {
  const held = user?.permissionSet instanceof Set ? user.permissionSet : new Set(user?.permissions || []);
  const sees = held.has('*') || ['costing.update', 'costing.approve', 'profit.read'].some((k) => held.has(k))
    || hasSalesPermission(user, 'sales.quotation.create') || hasSalesPermission(user, 'sales.quotation.edit');
  if (sees) return quotation;
  for (const l of quotation?.lines || []) {
    if (!l?.panel) continue;
    const { sheet, rmCost, labour, unitCost, markupPct, roundTo, marginOnCostPct, deviation, deviationPct, warnings, ...keep } = l.panel;
    l.panel = { ...keep, redacted: true };
  }
  return quotation;
}

export default { FORMATS, PANEL_GROUPS, panelFigures, applyPanelPricing, hasPanelLines, cleanCover, preparePanelPayload, redactPanelsFor };
