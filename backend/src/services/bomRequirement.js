import mongoose from 'mongoose';

/**
 * Material required by a work order, from its BOM — exactly.
 *
 *   required = BOM line quantity ÷ BOM output quantity × work-order quantity
 *              × (1 + scrap % ÷ 100)
 *              × unit conversion (BOM line unit → the item's stock unit)
 *              rounded UP to the stock unit's decimal places
 *
 * Every step is exact (fractions of whole numbers, no floating point), so
 * 10 × 0.1 is 1 and not 0.9999999999999999, and a third of a kilo is a third
 * until the very last step. The only rounding is the last one, it is always
 * up (a work order is never issued less than its BOM asks for), and the
 * amount it added is returned with the line so the screens can show it
 * instead of hiding it.
 *
 * Nothing is guessed. A BOM line in a unit that cannot be converted to the
 * item's stock unit (different base units, or no conversion set on the unit)
 * is a problem the caller must refuse on, not a factor of 1.
 *
 * The old explosion (`round2(qty × ratio × (1 + scrap))`) is kept as
 * `legacyRequired` so work orders raised before this can be reconciled against
 * the rule they were actually raised under.
 */

const S = (v) => String(v?._id ?? v ?? '');

/* ------------------------------------------------------------------------ *
 * Exact decimals: a fraction n / d of BigInts, always reduced, d > 0.
 * ------------------------------------------------------------------------ */

const gcd = (a, b) => { a = a < 0n ? -a : a; b = b < 0n ? -b : b; while (b) [a, b] = [b, a % b]; return a || 1n; };
const make = (n, d = 1n) => {
  if (d === 0n) throw new Error('Division by zero');
  if (d < 0n) { n = -n; d = -d; }
  const g = gcd(n, d);
  return { n: n / g, d: d / g };
};
const pow10 = (k) => 10n ** BigInt(k);

/** "2.5", 2.5, "1e-3", 0.001 → exact fraction. Refuses NaN, Infinity and text. */
export function exact(value) {
  if (value && typeof value === 'object' && typeof value.n === 'bigint') return value;
  const s = typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : String(value ?? '').trim();
  const m = /^([+-])?(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(s);
  if (!m || (!m[2] && !m[3])) throw new Error(`"${value}" is not a number`);
  const [, sign, int = '', frac = '', exp = '0'] = m;
  let n = BigInt((int || '0') + frac);
  let d = pow10(frac.length);
  const e = Number(exp);
  if (e > 0) n *= pow10(e); else if (e < 0) d *= pow10(-e);
  return make(sign === '-' ? -n : n, d);
}

export const add = (a, b) => make(a.n * b.d + b.n * a.d, a.d * b.d);
export const sub = (a, b) => make(a.n * b.d - b.n * a.d, a.d * b.d);
export const mul = (a, b) => make(a.n * b.n, a.d * b.d);
export const div = (a, b) => make(a.n * b.d, a.d * b.n);
export const cmp = (a, b) => { const x = a.n * b.d - b.n * a.d; return x === 0n ? 0 : x > 0n ? 1 : -1; };
export const ZERO = make(0n);
export const ONE = make(1n);

/** Smallest multiple of 10^-dp that is ≥ r (for r ≥ 0). */
export function ceilTo(r, dp) {
  const scale = pow10(dp);
  const x = r.n * scale;
  let q = x / r.d;
  if (x % r.d !== 0n && x > 0n) q += 1n;
  return make(q, scale);
}

/** Decimal text of r, cut (not rounded) to `dp` places, trailing zeros dropped. For display and Number(). */
export function text(r, dp = 9) {
  const neg = r.n < 0n;
  const abs = neg ? -r.n : r.n;
  const scale = pow10(dp);
  const q = (abs * scale) / r.d;
  const whole = q / scale;
  const frac = (q % scale).toString().padStart(dp, '0').replace(/0+$/, '');
  const out = frac ? `${whole}.${frac}` : `${whole}`;
  return neg && out !== '0' ? `-${out}` : out;
}

/** Does r terminate within dp decimal places? */
export const fitsDecimals = (r, dp) => cmp(ceilTo(r, dp), r) === 0;

export const num = (r, dp = 9) => Number(text(r, dp));

/**
 * Cleans floating noise off a sum of already-valid quantities (0.1 + 0.2 →
 * 0.3). Not a business rounding: quantities are validated to at most four
 * decimals (the stock ledger's precision), so six places loses nothing.
 */
export const q6 = (n) => Math.round((Number(n) || 0) * 1e6) / 1e6;

/** Places the stock ledger keeps (services/stockService.js rounds to 4). */
export const LEDGER_DECIMALS = 4;

/** Decimal places allowed for quantities in this unit (never more than the ledger keeps). */
export const unitDecimals = (uom) => Math.min(Number.isInteger(uom?.decimals) ? uom.decimals : 3, LEDGER_DECIMALS);

/**
 * Purchase keeps quantities to two decimals (requisition → RFQ → PO →
 * receipt all round with round2 in procurementWorkflow.js). A shortfall of
 * 10.752 kg bought as 10.75 leaves the store issue 2 g short for ever, while
 * the 0.002 still open on the requisition makes the work order look covered.
 * So the quantity to buy is rounded UP to what purchase can order, and never
 * finer than the unit takes (a NOS shortfall is a whole number).
 */
export const PURCHASE_DECIMALS = 2;
export const buyQuantity = (qty, uom) =>
  num(ceilTo(exact(q6(Math.max(0, Number(qty) || 0))), Math.min(PURCHASE_DECIMALS, unitDecimals(uom))));

/**
 * A quantity typed for an item: positive, finite, and no more decimals than
 * its unit takes. Returns the reason it is not, or null.
 */
export function quantityProblem(value, uom) {
  let r;
  try { r = exact(value); } catch { return 'is not a number'; }
  if (cmp(r, ZERO) <= 0) return 'must be greater than zero';
  const dp = unitDecimals(uom);
  if (!fitsDecimals(r, dp)) {
    return dp === 0
      ? `must be a whole number of ${uom?.code || 'units'}`
      : `allows at most ${dp} decimal place${dp === 1 ? '' : 's'} in ${uom?.code || 'this unit'}`;
  }
  return null;
}

/* ------------------------------------------------------------------------ *
 * Units
 * ------------------------------------------------------------------------ */

/**
 * Factor that turns a quantity in `from` into the same quantity in `to` (the
 * item's stock unit).
 *
 * Three ways, in order:
 *   same unit                  1
 *   the item's own conversion  "1 NOS of this spacer = 0.35 KG" — set once per
 *                              item by a person (Item.uomConversions), because
 *                              no unit table can know what one piece weighs
 *   related units              a unit with `baseUom` is `conversionToBase` of
 *                              that base (1 GM = 0.001 KG); two units convert
 *                              when they share a base
 * Anything else has no conversion and says so. A missing BOM line unit means
 * "the item's stock unit" — which is what the BOM screens default it to.
 */
export function uomFactor(from, to, itemConversions = []) {
  if (!from || !to || S(from) === S(to)) return { ok: true, factor: ONE, same: true, via: 'SAME' };
  const own = (itemConversions || []).find((c) => S(c.uom) === S(from) && Number(c.factor) > 0);
  if (own) return { ok: true, factor: exact(own.factor), same: false, via: 'ITEM' };
  const base = (u) => (u.baseUom ? S(u.baseUom) : S(u._id));
  const toBase = (u) => (u.baseUom ? exact(u.conversionToBase ?? 0) : ONE);
  if (base(from) !== base(to)) {
    return { ok: false, reason: `no conversion from ${from.code || 'the BOM unit'} to ${to.code || 'the stock unit'} for this item — say how many ${to.code || 'stock units'} one ${from.code || 'BOM unit'} is` };
  }
  const f = toBase(from);
  const t = toBase(to);
  if (cmp(f, ZERO) <= 0 || cmp(t, ZERO) <= 0) {
    return { ok: false, reason: `the conversion of ${cmp(f, ZERO) <= 0 ? from.code : to.code} to its base unit is not set (zero)` };
  }
  return { ok: true, factor: div(f, t), same: false, via: 'UNIT' };
}

/* ------------------------------------------------------------------------ *
 * One BOM line
 * ------------------------------------------------------------------------ */

/**
 * Pure. Quantities may be numbers or decimal strings. Throws on input that is
 * not a non-negative number, so a corrupt BOM cannot produce a figure.
 */
export function scaleLine({ quantity, bomOutputQty = 1, woQty, scrapPct = 0, factor = ONE, decimals = 3 }) {
  const q = exact(quantity);
  const out = exact(bomOutputQty || 1);
  const w = exact(woQty);
  const s = exact(scrapPct || 0);
  const f = exact(factor);
  if (cmp(q, ZERO) < 0 || cmp(w, ZERO) < 0 || cmp(s, ZERO) < 0) throw new Error('BOM quantities cannot be negative');
  if (cmp(out, ZERO) <= 0) throw new Error('BOM output quantity must be greater than zero');

  const perUnit = div(q, out);
  const net = mul(perUnit, w);
  const scrap = mul(net, div(s, exact(100)));
  const gross = add(net, scrap);
  const inStock = mul(gross, f);
  const dp = Math.min(Number.isInteger(decimals) ? decimals : 3, LEDGER_DECIMALS);
  const required = ceilTo(inStock, dp);
  const rounding = sub(required, inStock);
  return {
    perUnitQty: num(perUnit), netQty: num(net), scrapQty: num(scrap), grossQty: num(gross),
    uomFactor: num(f, 12), requiredQty: num(required), roundingQty: num(rounding, 12), decimals: dp,
    exact: { perUnit: text(perUnit, 12), gross: text(gross, 12), inStock: text(inStock, 12), required: text(required, dp) },
  };
}

/** What the explosion produced before this module (orderWorkflow.applyBom, releaseProduction, from-bom). */
export function legacyRequired({ quantity, bomOutputQty = 1, woQty, scrapPct = 0 }) {
  const ratio = Number(woQty || 0) / Number(bomOutputQty || 1);
  return Number((Number(quantity || 0) * ratio * (1 + Number(scrapPct || 0) / 100)).toFixed(2));
}

/* ------------------------------------------------------------------------ *
 * A whole BOM
 * ------------------------------------------------------------------------ */

/**
 * Pure. `items` maps item id → { sku, name, uom (the stock unit document) };
 * `uoms` maps unit id → unit document. Returns one row per BOM line, in BOM
 * order, and the problems that make the explosion unusable (never a guess).
 */
export function explode({ bom, woQty, items, uoms }) {
  const problems = [];
  const notes = [];
  const lines = (bom?.components || []).map((c, i) => {
    const itemId = S(c.item);
    const item = items.get(itemId);
    const stockUom = item?.uom ? uoms.get(S(item.uom)) || item.uom : null;
    const lineUom = c.uom ? uoms.get(S(c.uom)) || null : null;
    const label = item ? `${item.sku || ''} ${item.name || ''}`.trim() : `line ${i + 1}`;
    const base = {
      bomLine: i, item: itemId, sku: item?.sku, name: item?.name,
      bomQty: Number(c.quantity), bomOutputQty: Number(bom.quantity || 1), scrapPct: Number(c.scrapPct || 0),
      bomUom: lineUom ? { _id: lineUom._id, code: lineUom.code } : null,
      stockUom: stockUom ? { _id: stockUom._id, code: stockUom.code, decimals: stockUom.decimals } : null,
      isCritical: Boolean(c.isCritical),
    };
    if (!item) { problems.push({ bomLine: i, code: 'ITEM_MISSING', message: `BOM line ${i + 1}: the item is not on the item master.` }); return { ...base, ok: false }; }
    if (c.uom && !lineUom) { problems.push({ bomLine: i, code: 'UOM_MISSING', message: `${label}: the BOM line's unit no longer exists.` }); return { ...base, ok: false }; }
    const conv = uomFactor(lineUom, stockUom, item.uomConversions);
    if (!conv.ok) {
      problems.push({
        bomLine: i, code: 'UOM_NO_CONVERSION', message: `${label}: ${conv.reason}.`,
        itemId, sku: item.sku, name: item.name,
        from: lineUom ? { _id: lineUom._id, code: lineUom.code } : null,
        to: stockUom ? { _id: stockUom._id, code: stockUom.code, decimals: stockUom.decimals } : null,
      });
      return { ...base, ok: false };
    }
    let scaled;
    try {
      scaled = scaleLine({ quantity: c.quantity, bomOutputQty: bom.quantity || 1, woQty, scrapPct: c.scrapPct || 0, factor: conv.factor, decimals: stockUom?.decimals });
    } catch (err) {
      problems.push({ bomLine: i, code: 'BAD_QUANTITY', message: `${label}: ${err.message}.` });
      return { ...base, ok: false };
    }
    /* A zero line asks for nothing; it is kept (the BOM says so) and pointed out, not refused. */
    if (!(scaled.requiredQty > 0)) notes.push({ bomLine: i, code: 'ZERO_QUANTITY', message: `${label}: the BOM asks for none of this.` });
    return { ...base, ...scaled, uomVia: conv.via, ok: true, legacyRequiredQty: legacyRequired({ quantity: c.quantity, bomOutputQty: bom.quantity || 1, woQty, scrapPct: c.scrapPct || 0 }) };
  });
  return { lines, problems, notes, ok: problems.length === 0 };
}

/** Loads the items and units a BOM refers to, then explodes it. */
export async function explodeBom(bom, woQty, { session } = {}) {
  const itemIds = [...new Set((bom?.components || []).map((c) => S(c.item)).filter((id) => mongoose.isValidObjectId(id)))];
  const items = await mongoose.model('Item').find({ _id: { $in: itemIds } }).select('sku name uom uomConversions').session(session || null).lean();
  const uomIds = [...new Set([...items.map((i) => S(i.uom)), ...(bom?.components || []).map((c) => S(c.uom))].filter((id) => mongoose.isValidObjectId(id)))];
  const uomDocs = await mongoose.model('Uom').find({ _id: { $in: uomIds } }).select('code decimals baseUom conversionToBase').session(session || null).lean();
  const uoms = new Map(uomDocs.map((u) => [S(u._id), u]));
  return explode({ bom, woQty, items: new Map(items.map((i) => [S(i._id), i])), uoms });
}

/** The work-order component rows for an explosion (the snapshot the work order keeps). */
export function componentRows(exploded) {
  return exploded.lines.map((l) => ({
    item: l.item,
    uom: l.stockUom?._id,
    requiredQty: l.requiredQty,
    issuedQty: 0, consumedQty: 0, returnedQty: 0, availableQty: 0, shortageQty: 0, orderedQty: 0,
    scrapPct: l.scrapPct,
    isCritical: l.isCritical,
    bomLine: l.bomLine,
    bomQty: l.bomQty,
    bomOutputQty: l.bomOutputQty,
    bomUom: l.bomUom?._id,
    perUnitQty: l.perUnitQty,
    netQty: l.netQty,
    scrapQty: l.scrapQty,
    grossQty: l.grossQty,
    uomFactor: l.uomFactor,
    uomVia: l.uomVia,
    roundingQty: l.roundingQty,
    basis: 'EXACT_V1',
  }));
}

/** Refusal text for an explosion that has problems. */
export const problemText = (exploded, prefix = 'The BOM cannot be scaled') =>
  `${prefix}: ${exploded.problems.map((p) => p.message).join(' ')}`;

export default {
  exact, add, sub, mul, div, cmp, ceilTo, text, num, q6, fitsDecimals, unitDecimals, quantityProblem, buyQuantity, PURCHASE_DECIMALS,
  uomFactor, scaleLine, legacyRequired, explode, explodeBom, componentRows, problemText, LEDGER_DECIMALS,
};
