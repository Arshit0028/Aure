/**
 * Panel orders priced from the customer's price list (round 118) — the screen's arithmetic and
 * labels, kept pure so they are tested (test/boqOrderPricing.test.js). The server
 * (backend/src/services/panelPrices.js, salesTotals.js) recomputes everything on save and its
 * figures stand; these only show the same figures before anything is sent.
 */

export const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (v) => {
  if (v === "" || v == null) return null;
  const n = Number(String(v).replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
};

/** One line's value before tax: qty × rate, less its discount rounded to paise — as the order totals it. */
export function lineValue(rate, qty, discountPercent = 0) {
  const gross = r2((Number(rate) || 0) * (Number(qty) || 0));
  return r2(gross - r2((gross * (Number(discountPercent) || 0)) / 100));
}

/** Where a panel's quantity came from, in words. */
export const QTY_SOURCE = {
  SCHEDULE: { label: "Schedule", hint: "From the panel schedule in the BOQ" },
  TITLE: { label: "Sheet title", hint: "From the sheet's title, e.g. (QTY-12NOS)" },
  SHEET: { label: "Panel sheet", hint: "From \"Panel qty\" written beside the panel's table" },
  RANGE: { label: "Range", hint: "Counted from the name, e.g. 1 TO 5 or 12.1 TO 12.7" },
  PRICE_LIST: { label: "Price list", hint: "The BOQ gave no quantity; the price list's is used" },
  DEFAULT: { label: "Assumed 1", hint: "Nothing in the BOQ gives a quantity — check it" },
};
export const qtySource = (key) => QTY_SOURCE[key] || { label: key || "—", hint: "" };

/**
 * The state each panel line starts in: ordered unless the price list marks it removed, the
 * quantity read, the listed rate filled in (a close match too — it is flagged until confirmed).
 */
export function initialLines(panels = []) {
  return Object.fromEntries(panels.map((p) => [p.sheet, {
    include: !p.price?.excluded,
    quantity: p.quantity,
    rate: p.price ? String(p.price.rate) : "",
    confirmed: p.price?.how !== "CLOSE",
  }]));
}

/** What a line's rate is and where it came from: the price list, a close match to check, typed, none. */
export function rateState(line = {}, price = null) {
  const rate = num(line.rate);
  if (rate == null || rate === 0) return { key: "NONE", label: "No rate", tone: "warn", rate: 0 };
  if (price && Math.abs(rate - price.rate) < 0.005) {
    if (price.how === "CLOSE" && !line.confirmed) return { key: "CLOSE", label: "Close match — check", tone: "warn", rate };
    return { key: "LISTED", label: `Price list, row ${price.row}`, tone: "good", rate };
  }
  return { key: "TYPED", label: price ? `Typed (list ${price.rate.toLocaleString("en-IN", { maximumFractionDigits: 2 })})` : "Typed", tone: "info", rate };
}

/** The order's figures before tax, line by line as the server will total them. */
export function orderTotals(rows = [], discountPercent = 0) {
  let gross = 0; let net = 0; let units = 0; let unpriced = 0;
  for (const r of rows) {
    const qty = Number(r.quantity) || 0;
    const rate = Number(r.rate) || 0;
    units += qty;
    if (!(rate > 0)) unpriced += 1;
    gross = r2(gross + r2(rate * qty));
    net = r2(net + lineValue(rate, qty, r.discountPercent ?? discountPercent));
  }
  return { lines: rows.length, units, unpriced, gross, discount: r2(gross - net), net };
}

/** Why the order cannot be created yet — each a sentence for the screen; empty when it can. */
export function createBlockers({ customer, missingTypes = [], rows = [], badQty = [] } = {}) {
  const out = [];
  if (!customer) out.push("Choose the customer.");
  if (missingTypes.length) out.push(`Choose the product for: ${missingTypes.join(", ")}.`);
  if (!rows.length) out.push("Tick at least one panel.");
  if (badQty.length) out.push(`Quantity must be more than 0: ${badQty.slice(0, 4).join(", ")}${badQty.length > 4 ? ` and ${badQty.length - 4} more` : ""}.`);
  const close = rows.filter((r) => r.state?.key === "CLOSE").map((r) => r.name);
  if (close.length) out.push(`Confirm the close price matches: ${close.slice(0, 4).join(", ")}${close.length > 4 ? ` and ${close.length - 4} more` : ""}.`);
  return out;
}

/** A discount typed on the screen: null when blank, else a number from 0 to 100 (NaN when it is not). */
export function discountInput(v) {
  const n = num(v);
  if (n == null) return null;
  return n >= 0 && n <= 100 ? n : NaN;
}

/** The request body for POST /panel-orders/boq/order. A blank rate is sent as null (the server takes the listed one). */
export function createBody({ head, products, panels = [], lines = {}, discountPercent }) {
  return {
    ...head, products,
    discountPercent: discountInput(discountPercent),
    lines: panels.map((p) => {
      const l = lines[p.sheet] || {};
      return { sheet: p.sheet, include: l.include !== false, quantity: num(l.quantity) ?? p.quantity, rate: num(l.rate) };
    }),
  };
}

/** Re-pricing an order: the value before → after, from the preview rows and the rates typed over them. */
export function repriceTotals(rows = [], edits = {}, discountPercent = null) {
  let before = 0; let after = 0; let changed = 0;
  for (const r of rows) {
    const e = edits[r.lineId] || {};
    const rate = num(e.rate) ?? r.proposed.rate;
    const disc = discountPercent ?? r.proposed.discountPercent;
    before = r2(before + r.current.value);
    after = r2(after + lineValue(rate, r.quantity, disc));
    if (Math.abs(rate - r.current.rate) > 0.004 || Math.abs(disc - r.current.discountPercent) > 1e-9) changed += 1;
  }
  return { before, after, changed, delta: r2(after - before) };
}

/** Money in a tile: ₹21.65 Cr, ₹8.56 L, ₹45,373 — the full figure goes beside it. */
export function inrShort(n) {
  const v = Number(n || 0); const a = Math.abs(v);
  if (a >= 1e7) return `₹${(v / 1e7).toLocaleString("en-IN", { maximumFractionDigits: 2 })} Cr`;
  if (a >= 1e5) return `₹${(v / 1e5).toLocaleString("en-IN", { maximumFractionDigits: 2 })} L`;
  return `₹${v.toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;
}

/** Indian-style money for the screen: ₹ 21,47,25,474.85. */
export const inr = (n, d = 2) => `₹${Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: d, maximumFractionDigits: d })}`;
