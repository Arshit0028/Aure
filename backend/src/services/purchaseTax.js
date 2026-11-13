import mongoose from 'mongoose';
import { GST_STATES, validStateCode, companyStateCode } from './workOrderBilling.js';
import { badRequest } from '../utils/errors.js';
import { homePlant, solePlant } from '../tenancy/plantScope.js';

/**
 * GST on purchase documents (PO, supplier quotation, vendor bill).
 *
 *   rate      from the Item Master's tax (Item.tax → Tax.rate). Never typed on
 *             the document. An item with no tax set is refused with the item
 *             named, so the master is fixed once rather than guessed per PO.
 *   override  only by someone with purchase.approve, with a reason; the line
 *             records the item rate, the rate used, who and why.
 *   split     supplier's state vs the delivery plant's state:
 *               same state  → CGST + SGST, half each
 *               other state → IGST
 *             supplier state = GSTIN's first two digits, else Supplier.stateCode.
 *   snapshot  the PO stores rate, taxable value and the split per line; a
 *             finalised PO is never re-priced from a later master change.
 *
 * The arithmetic matches utils/totals.computeTotals (net → tax → lineTotal,
 * grand total rounded), so totals are identical to before; the split is added.
 */
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const r2 = (n) => Number(Number(n || 0).toFixed(2));

export const stateFromGstin = (gstin) => {
  const code = String(gstin || '').trim().slice(0, 2);
  return GST_STATES[code] ? code : null;
};

export function supplierStateCode(supplier) {
  return stateFromGstin(supplier?.gstin) || validStateCode(supplier?.stateCode) || null;
}

/** The delivering plant's GST state (from Setup › Plant documents). Null when not configured. */
/**
 * The plant the goods are delivered into: the one named, else the store's, else the plant this
 * request is working in. Nothing more is guessed — with several plants and no clue, the answer is
 * "unknown", which reads better than a wrong state on the GST split.
 */
export async function deliveryPlantId({ plant, warehouse } = {}) {
  if (plant) return plant;
  if (warehouse) {
    const w = await M('Warehouse').findById(warehouse).select('plant').lean();
    if (w?.plant) return w.plant;
  }
  return (await homePlant()) || (await solePlant()) || null;
}

export async function deliveryStateCode({ plant, warehouse } = {}) {
  const p = await deliveryPlantId({ plant, warehouse });
  try { return await companyStateCode(p || undefined, 'purchase order'); } catch { return null; }
}

/** Pure: INTRA when both states are known and equal, INTER when both known and differ. */
export function supplyTypeOf(supplierState, deliveryState) {
  if (!supplierState || !deliveryState) return null;
  return supplierState === deliveryState ? 'INTRA' : 'INTER';
}

/** Item → { rate, taxId, code, hsnSac } from the Item Master. */
export async function itemTaxes(itemIds) {
  const ids = [...new Set(itemIds.map(S))].filter((x) => mongoose.isValidObjectId(x));
  const items = ids.length ? await M('Item').find({ _id: { $in: ids } }).select('sku name hsnSac tax').populate('tax', 'code rate type').lean() : [];
  return new Map(items.map((i) => [S(i._id), {
    sku: i.sku, name: i.name, hsnSac: i.hsnSac || null,
    taxId: i.tax?._id || null, code: i.tax?.code || null,
    rate: i.tax ? (i.tax.type === 'NONE' ? 0 : Number(i.tax.rate)) : null,
  }]));
}

/**
 * Pure: prices lines and splits GST. lines: [{ quantity, rate, discountPct, taxRate }]
 * Returns new line objects with taxableValue, taxAmount, cgst/sgst/igst, lineTotal, and the totals.
 */
export function splitTotals(lines, supplyType, { freight = 0, otherCharges = 0 } = {}) {
  let subTotal = 0; let discountTotal = 0; let taxTotal = 0; let cgst = 0; let sgst = 0; let igst = 0;
  const out = lines.map((l) => {
    const gross = r2((l.quantity || 0) * (l.rate || 0));
    const discount = r2(gross * ((l.discountPct || 0) / 100));
    const net = r2(gross - discount);
    const tax = r2(net * ((l.taxRate || 0) / 100));
    const c = supplyType === 'INTRA' ? r2(tax / 2) : 0;
    const sg = supplyType === 'INTRA' ? r2(tax - c) : 0;
    const ig = supplyType === 'INTRA' ? 0 : tax;
    subTotal = r2(subTotal + net); discountTotal = r2(discountTotal + discount); taxTotal = r2(taxTotal + tax);
    cgst = r2(cgst + c); sgst = r2(sgst + sg); igst = r2(igst + ig);
    return { ...l, taxableValue: net, taxAmount: tax, cgstAmount: c, sgstAmount: sg, igstAmount: ig, lineTotal: r2(net + tax) };
  });
  const beforeRound = r2(subTotal + taxTotal + Number(freight || 0) + Number(otherCharges || 0));
  const grandTotal = Math.round(beforeRound);
  return { lines: out, subTotal, discountTotal, taxTotal, cgstTotal: cgst, sgstTotal: sgst, igstTotal: igst, roundOff: r2(grandTotal - beforeRound), grandTotal };
}

/**
 * Resolves the tax of every line from the Item Master, applies authorised
 * overrides, splits by supply type. Throws (400) naming every item without a tax.
 *
 * lines: [{ item, quantity, rate, discountPct, taxOverride?: { rate, reason } }]
 * actor: needs purchase.approve (or admin) for an override.
 */
export async function resolvePurchaseTax({ lines, supplier, plant, warehouse, actor, freight, otherCharges }) {
  const sup = supplier && typeof supplier === 'object' && supplier.name ? supplier : await M('Supplier').findById(supplier).select('name gstin stateCode').lean();
  if (!sup) throw badRequest('Supplier not found.');
  const taxes = await itemTaxes(lines.map((l) => l.item));
  const supplierState = supplierStateCode(sup);
  const deliveryPlant = await deliveryPlantId({ plant, warehouse });
  const deliveryState = await deliveryStateCode({ plant: deliveryPlant });
  const supplyType = supplyTypeOf(supplierState, deliveryState);
  const problems = [];
  if (!supplierState) problems.push(`${sup.name} has no GST state — set its GSTIN or state code on the supplier master.`);
  /*
   * Two different problems, and they used to read the same.
   *
   * A plant without a GSTIN is one thing. An order that does not say which plant takes the goods is
   * another, and that is what happens with no store on the order once a second plant has a document
   * profile: the header cannot be chosen, and the buyer was told to set a GSTIN that was already
   * set on both plants (round 70).
   */
  if (!deliveryState) {
    problems.push(deliveryPlant
      ? 'The delivering plant has no GST state — set its GSTIN in Setup › Plant documents.'
      : 'This order does not say which plant takes delivery, and more than one plant can. Choose the store the goods are delivered into.');
  }
  const mayOverride = Boolean(actor?.permissionSet?.has?.('purchase.approve') || actor?.permissionSet?.has?.('admin.update') || actor?.permissionSet?.has?.('*'));
  const priced = lines.map((l) => {
    const t = taxes.get(S(l.item));
    const label = t?.sku || 'an item';
    const ov = l.taxOverride && l.taxOverride.rate !== undefined && l.taxOverride.rate !== null && l.taxOverride.rate !== '' ? l.taxOverride : null;
    if (ov) {
      if (!mayOverride) problems.push(`${label}: changing the tax rate needs purchase.approve.`);
      const rate = Number(ov.rate);
      if (!(rate >= 0 && rate <= 40)) problems.push(`${label}: the override rate must be between 0 and 40%.`);
      if (String(ov.reason || '').trim().length < 5) problems.push(`${label}: give a reason (at least 5 characters) for the tax override.`);
      return { ...l, taxRate: rate, itemTaxRate: t?.rate ?? null, taxSource: 'OVERRIDE', taxOverrideReason: String(ov.reason || '').trim().slice(0, 300), taxOverrideBy: actor?._id, tax: t?.taxId || undefined, hsnSac: t?.hsnSac || undefined };
    }
    if (t?.rate == null) problems.push(`${label}: no GST rate on the Item Master. Set its tax under Store › Item master.`);
    return { ...l, taxRate: t?.rate ?? 0, itemTaxRate: t?.rate ?? null, taxSource: 'ITEM', tax: t?.taxId || undefined, hsnSac: t?.hsnSac || undefined };
  });
  if (problems.length) throw badRequest(problems.join(' '), { code: 'TAX', problems });
  const totals = splitTotals(priced, supplyType, { freight, otherCharges });
  return { ...totals, supplyType, supplierStateCode: supplierState, deliveryStateCode: deliveryState };
}

export default { stateFromGstin, supplierStateCode, deliveryPlantId, deliveryStateCode, supplyTypeOf, itemTaxes, splitTotals, resolvePurchaseTax };
