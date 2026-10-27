/**
 * Quotation terms — the client side of backend/services/quotationTerms.js: filling
 * {{terms.<variable>}} for previews, and the words for variable types and deviations.
 * The server renders, validates and records the terms; this only shows them as they will print.
 */

export const VAR_TYPES = [
  ["percent", "%"], ["weeks", "weeks"], ["days", "days"], ["months", "months"], ["number", "number"], ["text", "text"],
];
export const UNIT = { percent: "%", weeks: " weeks", days: " days", months: " months", number: "", text: "" };
export const CATEGORIES = ["Commercial", "Delivery", "Technical", "Warranty", "Legal"];
export const GROUPS = [
  ["A", "Transformer"], ["B", "Compact Sub-Station"], ["C", "MV (HT) Panel"], ["D", "LV (LT) Panel"], ["E", "Bus Duct"], ["F", "Medical Equipment"],
];
export const STATUS = {
  DRAFT: ["Draft", "neutral"], PENDING: ["Waiting for approval", "signal"], APPROVED: ["Approved", "ok"], RETIRED: ["Retired", "neutral"],
};
export const DEVIATION = {
  VALUE: "Value changed", HEADLINE: "Headline term reworded", CLAUSE_EDITED: "Clause reworded",
  CLAUSE_ADDED: "Special clause added", CLAUSE_REMOVED: "Optional clause left out",
};

export const statusOf = (t) => (t?.isActive === false ? "RETIRED" : t?.status || "DRAFT");

/** Values worked out from another variable — mirrors DERIVED in backend/services/quotationTerms.js. */
export const DERIVED = {
  balancePct: { from: "advancePct", label: "Balance % (100 − advance)", calc: (v) => Math.round((100 - Number(v.advancePct)) * 100) / 100 },
};

/** The values with the derived ones worked out again (a template's own variable of that name wins). */
export function withDerived(template, values) {
  const out = { ...values };
  const own = new Set((template?.variables || []).map((v) => v.key));
  for (const [k, d] of Object.entries(DERIVED)) {
    if (own.has(k) || !own.has(d.from)) continue;
    const from = out[d.from];
    if (from === undefined || from === null || from === "" || Number.isNaN(Number(from))) delete out[k];
    else out[k] = d.calc(out);
  }
  return out;
}

/** The standard value of each variable, or the given one, plus the derived values. */
export function valuesOf(template, given = {}) {
  const out = {};
  for (const v of template?.variables || []) {
    const raw = given?.[v.key];
    out[v.key] = raw === undefined || raw === null || raw === "" ? v.default : raw;
  }
  return withDerived(template, out);
}

export function fillTerms(text, values = {}) {
  return String(text ?? "").replace(/\{\{\s*terms\.([a-zA-Z0-9_]+)\s*\}\}/g, (m, k) => (values[k] === undefined || values[k] === null || values[k] === "" ? m : String(values[k])));
}

/** A value outside the variable's range, as a sentence; null when fine. */
export function rangeProblem(v, value) {
  if (v.type === "text") return null;
  const n = Number(value);
  if (value === "" || value === null || value === undefined || Number.isNaN(n)) return "Give a number.";
  if (v.min != null && n < v.min) return `At least ${v.min}${UNIT[v.type] || ""}.`;
  if (v.max != null && n > v.max) return `At most ${v.max}${UNIT[v.type] || ""}.`;
  return null;
}

/** The template rendered with values, as the quotation will carry it. */
export function render(template, values) {
  return {
    paymentTerms: fillTerms(template?.paymentTerms, values),
    deliveryTerms: fillTerms(template?.deliveryTerms, values),
    warrantyTerms: fillTerms(template?.warrantyTerms, values),
    clauses: [...(template?.clauses || [])].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)).map((c) => ({
      key: c.key, heading: fillTerms(c.heading, values), body: fillTerms(c.body, values), mandatory: Boolean(c.mandatory), editable: c.editable !== false,
    })),
  };
}
