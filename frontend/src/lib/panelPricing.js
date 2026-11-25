import { normalizeSheet, computeSheet, blankSheet, ROUND_STEPS } from "./costSheetEngine.js";

/**
 * An HT / LT panel line's price from its cost sheet (round 100) — the screen's copy of
 * backend/src/services/quotationPanels.js panelFigures(): the costing workbook's formulas
 * (lib/costSheetEngine.js, byte-identical to the server's engine), margin 10 % and rounding up to
 * ₹100 unless the line says otherwise. The server recomputes on save and its figure stands.
 */

/** Product Master groups priced with a panel cost sheet: C — MV (HT) Panel, D — LV (LT) Panel. */
export const PANEL_GROUPS = ["C", "D"];
const toNum = (v) => { if (v === "" || v == null) return null; const n = Number(String(v).replace(/,/g, "")); return Number.isFinite(n) ? n : null; };

/** "C – MV (HT) Panel" (a picker row's group), or a product's spec sheet / category. */
export function isPanelProduct(p) {
  if (!p) return false;
  const g = typeof p.group === "string" ? p.group : p.group?.letter || "";
  if (PANEL_GROUPS.includes(String(g).trim().charAt(0).toUpperCase()) && /panel/i.test(String(g))) return true;
  const spec = (p.specSheet || []).find((r) => /^group$/i.test(String(r?.label || "").trim()))?.value;
  if (spec && PANEL_GROUPS.includes(String(spec).trim().charAt(0).toUpperCase())) return true;
  return /^(mv|lv)\s*\((ht|lt)\)\s*panels?$/i.test(String(p.category || "").trim());
}

export function panelCalc(panel, quantity = 1) {
  if (!panel?.sheet) return null;
  let sheet;
  try { sheet = normalizeSheet(panel.sheet); } catch (e) { return { error: e.message }; }
  const markupPct = Math.min(1000, Math.max(-99, toNum(panel.markupPct) ?? 10));
  const roundTo = ROUND_STEPS.includes(toNum(panel.roundTo)) ? toNum(panel.roundTo) : 100;
  const result = computeSheet(sheet, { quantity: toNum(quantity) || 1, markupPct, roundTo });
  return { result, markupPct, roundTo, calculatedRate: result.unitPrice };
}

/** A fresh panel for a line: an empty sheet named after the product, 10 % margin, ₹100 rounding. */
export function newPanel(title = "") {
  return { title, feederDescription: "", feederRating: "", printBom: true, sheet: blankSheet(title), markupPct: 10, roundTo: 100, followCalculated: true };
}

/** The line with its rate following the calculated price (when it follows). */
export function priceLine(line) {
  if (!line?.panel?.sheet) return line;
  const c = panelCalc(line.panel, line.quantity);
  if (!c || c.error) return line;
  const follow = line.panel.followCalculated !== false;
  return { ...line, rate: follow ? c.calculatedRate : line.rate, panel: { ...line.panel, calculatedRate: c.calculatedRate } };
}
