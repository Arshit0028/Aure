import crypto from 'node:crypto';
import { allocateCivilTax } from './civilBoqPolicy.js';
import { amountInWords } from './pdf/documentPdf.js';

/**
 * Server-side totals for every sales document. Client-supplied totals are never trusted —
 * routes overwrite them with the output of this function before saving.
 *
 * GST split follows place of supply: same state as the company means CGST + SGST at half
 * the rate each, a different state means IGST at the full rate, and an export or SEZ line
 * carries no GST at all.
 */

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Before-GST value of one sales line — the rule computeSalesTotals applies below: a percentage
 * discount (discountPercent, or discountPct on older lines) when one is set, else the discount
 * amount. Shared so profit and costing read a line's value the way its totals were computed.
 */
export function lineValueOf(l) {
  const gross = r2(Number(l?.quantity || 0) * Number(l?.rate || 0));
  const p = Number(l?.discountPercent ?? l?.discountPct) || 0;
  return r2(gross - (p ? r2((gross * p) / 100) : r2(l?.discountAmount || 0)));
}

export function splitGst({ taxableValue, taxRate, intraState, isExport }) {
  if (isExport || !taxRate) return { cgst: 0, sgst: 0, igst: 0, taxAmount: 0 };
  const total = r2((taxableValue * taxRate) / 100);
  if (intraState) {
    const half = r2(total / 2);
    return { cgst: half, sgst: r2(total - half), igst: 0, taxAmount: total };
  }
  return { cgst: 0, sgst: 0, igst: total, taxAmount: total };
}

/**
 * Recomputes line and document totals in place and returns the document.
 *
 * `companyStateCode` and the document's `placeOfSupply` decide the intra/inter-state split.
 * Header-level charges (freight, packing, other) are added after tax by default; set
 * `taxOnCharges` on the document to bring them into the taxable value instead.
 */
export function computeSalesTotals(doc, { companyStateCode, roundOff = true } = {}) {
  const civil = Boolean(doc.civilImportKey);
  if (civil) { companyStateCode = doc.civilCompanyState; roundOff = false; }
  const stateOf = (s) => String(s || '').trim().slice(0, 2);
  const intraState = Boolean(companyStateCode) && stateOf(doc.placeOfSupply) === stateOf(companyStateCode);
  const isExport = String(doc.currency || 'INR') !== 'INR' || doc.isExport === true;

  let subTotal = 0, discountTotal = 0, taxableValue = 0;
  let cgstTotal = 0, sgstTotal = 0, igstTotal = 0;

  const civilTaxes = civil ? allocateCivilTax((doc.lines || []).map(l => ({net:lineValueOf(l),taxRate:Number(l.taxRate)||0}))) : null;
  const civilHalves = civil && intraState ? allocateCivilTax(civilTaxes.map(t=>({net:t,taxRate:50}))) : null;
  let index = 0;
  for (const line of doc.lines || []) {
    const qty = Number(line.quantity) || 0;
    const rate = Number(line.rate) || 0;
    const gross = r2(qty * rate);

    const pct = Number(line.discountPercent ?? line.discountPct) || 0;
    const discount = pct
      ? r2((gross * pct) / 100)
      : r2(line.discountAmount || 0);

    const net = r2(gross - discount);
    let gst = splitGst({ taxableValue: net, taxRate: Number(line.taxRate) || 0, intraState, isExport });
    if(civil) { const total = civilTaxes[index]; const half = civilHalves ? civilHalves[index] : 0; index++; gst = {cgst:half,sgst:intraState?r2(total-half):0,igst:intraState?0:total,taxAmount:total}; }

    line.discountAmount = discount;
    line.cgst = gst.cgst;
    line.sgst = gst.sgst;
    line.igst = gst.igst;
    line.taxAmount = gst.taxAmount;
    line.lineTotal = r2(net + gst.taxAmount);

    subTotal += gross;
    discountTotal += discount;
    taxableValue += net;
    cgstTotal += gst.cgst;
    sgstTotal += gst.sgst;
    igstTotal += gst.igst;
  }

  const charges = r2(Number(doc.freightCharges || 0) + Number(doc.packingCharges || 0) + Number(doc.otherCharges || 0));
  const taxTotal = r2(cgstTotal + sgstTotal + igstTotal);
  const beforeRound = r2(r2(taxableValue) + taxTotal + charges);
  const rounded = roundOff ? Math.round(beforeRound) : beforeRound;

  Object.assign(doc, {
    subTotal: r2(subTotal),
    discountTotal: r2(discountTotal),
    taxableValue: r2(taxableValue),
    cgstTotal: r2(cgstTotal),
    sgstTotal: r2(sgstTotal),
    igstTotal: r2(igstTotal),
    taxTotal,
    roundOff: r2(rounded - beforeRound),
    grandTotal: r2(rounded),
    amountInWords: amountInWords(rounded, doc.currency || 'INR')
  });

  if (doc.advancePercent != null) {
    doc.advanceAmount = r2((rounded * Number(doc.advancePercent || 0)) / 100);
  }

  return doc;
}

/**
 * Stable hash of the commercially meaningful content of a document.
 *
 * Stored on a revision the moment it locks. If a stored PDF is ever re-rendered, the hash
 * proves whether the underlying figures still match what the customer was sent.
 */
export function contentHash(doc) {
  const material = {
    customer: String(doc.customer || ''),
    currency: doc.currency,
    validUntil: doc.validUntil ? new Date(doc.validUntil).toISOString().slice(0, 10) : null,
    placeOfSupply: doc.placeOfSupply,
    lines: (doc.lines || []).map((l) => ({
      item: String(l.item || ''),
      description: l.description,
      hsn: l.hsnCode,
      qty: Number(l.quantity) || 0,
      rate: Number(l.rate) || 0,
      discount: Number(l.discountAmount) || 0,
      taxRate: Number(l.taxRate) || 0
    })),
    charges: [doc.freightCharges, doc.packingCharges, doc.otherCharges].map((n) => Number(n) || 0),
    grandTotal: Number(doc.grandTotal) || 0,
    terms: (doc.terms || []).map((t) => `${t.heading}:${t.body}`),
    paymentTerms: doc.paymentTerms,
    deliveryTerms: doc.deliveryTerms,
    warrantyTerms: doc.warrantyTerms,
    warrantyMonths: doc.warrantyMonths
  };
  return crypto.createHash('sha256').update(JSON.stringify(material)).digest('hex');
}

/** Copies commercial content from one document to another — the basis of every conversion. */
/**
 * `keepPanels`: a quotation copied to a quotation (revision, duplicate) keeps each HT / LT line's
 * cost sheet; a proforma or order made from it does not — the sheet's list prices, discounts and
 * margin are the quotation's working, not something every reader of the order should see.
 */
export function copyCommercials(from, overrides = {}, { keepPanels = false } = {}) {
  return {
    customer: from.customer,
    lead: from.lead,
    currency: from.currency || 'INR',
    exchangeRate: from.exchangeRate || 1,
    placeOfSupply: from.placeOfSupply,
    customerGstin: from.customerGstin,
    billingAddress: from.billingAddress,
    shippingAddress: from.shippingAddress,
    lines: (from.lines || []).map((l) => {
      const { _id, panel, ...rest } = (l.toObject ? l.toObject() : l);
      return keepPanels && panel ? { ...rest, panel } : rest;
    }),
    freightCharges: from.freightCharges || 0,
    packingCharges: from.packingCharges || 0,
    otherCharges: from.otherCharges || 0,
    paymentTerms: from.paymentTerms,
    deliveryTerms: from.deliveryTerms,
    warrantyTerms: from.warrantyTerms,
    warrantyMonths: from.warrantyMonths,
    terms: (from.terms || []).map((t) => ({ heading: t.heading, body: t.body, sortOrder: t.sortOrder, key: t.key, mandatory: t.mandatory, source: t.source })),
    bankAccount: from.bankAccount,
    notes: from.notes,
    /* Quotation layout and panel cover (round 100); schemas without them drop them. */
    ...(from.format ? { format: from.format } : {}),
    ...(from.offerCover ? { offerCover: from.offerCover.toObject ? from.offerCover.toObject() : from.offerCover } : {}),
    ...overrides
  };
}

export default { computeSalesTotals, splitGst, contentHash, copyCommercials };
