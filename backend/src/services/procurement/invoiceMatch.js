import mongoose from 'mongoose';
import { SupplierInvoiceMatch } from '../../models/procurementControl.js';
import { positionOf, reconcilePurchaseOrder } from './poPosition.js';
import { recordAudit } from '../audit.js';

/**
 * Three-way match: the supplier's invoice against what was ordered (PO) and
 * what was actually received and accepted (posted GRNs).
 *
 *   quantity   invoiced ≤ accepted and not yet invoiced          else QTY hold
 *   price      invoice rate within tolerance of the PO net rate  else PRICE hold
 *   tax        invoice GST rate = PO GST rate                    else TAX hold
 *   total      lines + tax + charges = invoice total (± ₹1)      else TOTAL hold
 *   charges    freight / other charges not on the PO             → CHARGES hold
 *   duplicate  same supplier + invoice no. in the same financial year → refused
 *
 * A clean invoice is MATCHED. Anything else is ON_HOLD and needs approval by
 * someone other than the person who entered it (maker–checker), with a reason.
 * Each matched quantity is allocated to specific GRNs (oldest first), which is
 * what clears "goods received, not invoiced" (GRNI / GR-IR) for those receipts.
 *
 * Booking: the match is linked to the vendor bill in accounts (BOOKED). The
 * proposed journal is returned for finance — this module never posts journals
 * on its own, because account codes are finance's to choose.
 *
 *   MATCH_PRICE_TOLERANCE_PCT   0.5   allowed price difference per unit, %
 *   MATCH_PRICE_TOLERANCE_ABS   1     …and per line, ₹ (both must be exceeded to hold)
 *   MATCH_TOTAL_TOLERANCE       1     invoice total vs computed, ₹
 *   MATCH_SELF_APPROVAL         off   "allow" lets the maker approve their own hold
 */

const EPS = 0.0005;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const S = (v) => String(v?._id || v || '');
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ''));
const oid = (v) => new mongoose.Types.ObjectId(String(v?._id || v));
const actorName = (a) => a?.name || a?.email || 'system';
const httpError = (status, message, code, details) => Object.assign(new Error(message), { status, statusCode: status, code, details, expose: true });
const bad = (m, c = 'BAD_REQUEST', d) => httpError(400, m, c, d);
const conflict = (m, c = 'CONFLICT', d) => httpError(409, m, c, d);
const notFound = (m) => httpError(404, m, 'NOT_FOUND');
const audit = (e) => recordAudit({ module: 'accounts', ...e }).catch((err) => console.warn(`[procurement] audit: ${err.message}`));

export const tolerances = (env = process.env) => ({
  pricePct: Math.max(0, Number(env.MATCH_PRICE_TOLERANCE_PCT ?? 0.5)),
  priceAbs: Math.max(0, Number(env.MATCH_PRICE_TOLERANCE_ABS ?? 1)),
  totalAbs: Math.max(0, Number(env.MATCH_TOTAL_TOLERANCE ?? 1)),
});

export const invoiceKey = (no) => String(no || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
/** Indian financial year, April–March: 2026-10-06 → "2026-27". */
export function financialYear(date) {
  const d = new Date(date);
  const y = d.getUTCFullYear();
  const start = d.getUTCMonth() >= 3 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

/** Unbilled accepted quantity per posted GRN line, oldest first. */
export function grnAvailability({ grns = [], matches = [] }) {
  const used = new Map();
  for (const m of matches) {
    if (m.status === 'CANCELLED') continue;
    for (const l of m.lines || []) for (const a of l.allocations || []) used.set(S(a.grnLine), (used.get(S(a.grnLine)) || 0) + Number(a.qty || 0));
  }
  return grns.filter((g) => g.status === 'POSTED')
    .sort((a, b) => new Date(a.postedAt || a.date) - new Date(b.postedAt || b.date))
    .flatMap((g) => (g.lines || []).map((l) => ({
      grn: g._id, grnNumber: g.number, grnLine: l._id, purchaseOrderLine: l.purchaseOrderLine,
      free: r3(Number(l.acceptedQty ?? l.receivedQty ?? 0) - (used.get(S(l._id)) || 0)),
    })))
    .filter((x) => x.free > EPS);
}

/** Pure: evaluates an invoice against a PO position. */
export function evaluateMatch({ position, grns = [], matches = [], po = {}, input, tol = tolerances() }) {
  const available = grnAvailability({ grns, matches });
  const exceptions = [];
  const lines = [];
  const seen = new Set();

  for (const raw of input.lines || []) {
    const pl = position.lines.find((l) => S(l._id) === S(raw.purchaseOrderLine));
    if (!pl) throw bad('An invoice line does not match any line of the purchase order.', 'LINE_MISSING');
    if (seen.has(S(pl._id))) throw bad('Each PO line can appear once per invoice; add the quantities together.', 'LINE_REPEATED');
    seen.add(S(pl._id));
    const qty = r3(raw.qty);
    const rate = Number(raw.rate);
    const taxRate = raw.taxRate == null || raw.taxRate === '' ? pl.taxRate : Number(raw.taxRate);
    if (!(qty > 0)) throw bad('Invoiced quantities must be more than zero.', 'QTY_INVALID');
    if (!(rate >= 0) || !Number.isFinite(rate)) throw bad('Invoice rates must be zero or more.', 'RATE_INVALID');
    if (!(taxRate >= 0 && taxRate <= 100)) throw bad('GST rate must be between 0 and 100.', 'TAX_INVALID');

    const label = pl.sku || pl.description || 'line';
    const lineEx = [];
    if (qty > pl.billable + EPS) {
      lineEx.push('QTY');
      exceptions.push({ code: 'QTY', line: pl._id, message: `${label}: invoiced ${qty}, but only ${pl.billable} accepted and not yet invoiced (ordered ${pl.ordered}, accepted ${pl.accepted}, already invoiced ${pl.billed}${pl.rejected ? `, rejected ${pl.rejected}` : ''}).` });
    }
    const diffUnit = rate - pl.rate;
    if (Math.abs(diffUnit) > (pl.rate * tol.pricePct) / 100 + EPS && Math.abs(diffUnit * qty) > tol.priceAbs) {
      lineEx.push('PRICE');
      exceptions.push({ code: 'PRICE', line: pl._id, message: `${label}: invoice rate ₹${rate} vs PO ₹${pl.rate} (${diffUnit > 0 ? '+' : ''}${pl.rate ? r2((diffUnit / pl.rate) * 100) : '∞'}%, ₹${r2(diffUnit * qty)} on this line).` });
    }
    if (Math.abs(taxRate - pl.taxRate) > EPS) {
      lineEx.push('TAX');
      exceptions.push({ code: 'TAX', line: pl._id, message: `${label}: GST ${taxRate}% on the invoice, ${pl.taxRate}% on the PO.` });
    }

    /* Allocate to GRNs, oldest first — up to what is actually there. */
    let left = Math.min(qty, Math.max(0, pl.billable));
    const allocations = [];
    for (const a of available.filter((x) => S(x.purchaseOrderLine) === S(pl._id))) {
      if (left <= EPS) break;
      const take = r3(Math.min(left, a.free));
      allocations.push({ grn: a.grn, grnNumber: a.grnNumber, grnLine: a.grnLine, qty: take });
      a.free = r3(a.free - take);
      left = r3(left - take);
    }

    const value = r2(qty * rate);
    const poValue = r2(qty * pl.rate);
    lines.push({
      purchaseOrderLine: pl._id, item: pl.item?._id || pl.item, description: pl.description || pl.sku,
      qty, rate, poRate: pl.rate, taxRate, poTaxRate: pl.taxRate, value, poValue,
      taxAmount: r2((value * taxRate) / 100), priceVariance: r2(value - poValue), exceptions: lineEx, allocations,
    });
  }
  if (!lines.length) throw bad('Add at least one invoice line.', 'NO_LINES');

  const freight = r2(input.freight || 0);
  const otherCharges = r2(input.otherCharges || 0);
  const roundOff = r2(input.roundOff || 0);
  if (Math.abs(roundOff) > 1) exceptions.push({ code: 'TOTAL', message: `Round-off of ₹${roundOff} is more than ₹1.` });
  const plannedCharges = r2(Number(po.freight || po.freightCharges || 0) + Number(po.otherCharges || 0));
  if (freight + otherCharges > plannedCharges + 0.005) {
    exceptions.push({ code: 'CHARGES', message: `Freight / other charges of ₹${r2(freight + otherCharges)} on the invoice; the PO provides for ₹${plannedCharges}.` });
  }
  const subTotal = r2(lines.reduce((s, l) => s + l.value, 0));
  const taxTotal = r2(lines.reduce((s, l) => s + l.taxAmount, 0));
  const computedTotal = r2(subTotal + taxTotal + freight + otherCharges + roundOff);
  const invoiceTotal = r2(input.invoiceTotal);
  if (!(invoiceTotal >= 0)) throw bad('Enter the invoice total as printed.', 'TOTAL_REQUIRED');
  const totalDifference = r2(invoiceTotal - computedTotal);
  if (Math.abs(totalDifference) > tol.totalAbs) {
    exceptions.push({ code: 'TOTAL', message: `Invoice total ₹${invoiceTotal} differs from the lines, tax and charges (₹${computedTotal}) by ₹${totalDifference}.` });
  }

  return {
    lines, exceptions, freight, otherCharges, roundOff, subTotal, taxTotal, computedTotal, invoiceTotal, totalDifference,
    priceVarianceTotal: r2(lines.reduce((s, l) => s + l.priceVariance, 0)),
    status: exceptions.length ? 'ON_HOLD' : 'MATCHED',
  };
}

/** The entry finance books for this invoice (roles, not account codes). */
export function postingPreview(m) {
  const grir = r2(m.lines.reduce((s, l) => s + l.poValue, 0));
  const ppv = r2(m.lines.reduce((s, l) => s + l.priceVariance, 0));
  const rows = [
    { account: 'GR/IR clearing — goods received, not invoiced', debit: grir, credit: 0 },
    ppv ? { account: 'Purchase price variance', debit: ppv > 0 ? ppv : 0, credit: ppv < 0 ? -ppv : 0 } : null,
    m.taxTotal ? { account: 'Input GST (CGST/SGST or IGST)', debit: m.taxTotal, credit: 0 } : null,
    m.freight ? { account: 'Freight inward', debit: m.freight, credit: 0 } : null,
    m.otherCharges ? { account: 'Other purchase charges', debit: m.otherCharges > 0 ? m.otherCharges : 0, credit: m.otherCharges < 0 ? -m.otherCharges : 0 } : null,
    m.roundOff ? { account: 'Round off', debit: m.roundOff > 0 ? m.roundOff : 0, credit: m.roundOff < 0 ? -m.roundOff : 0 } : null,
    { account: 'Supplier payable', debit: 0, credit: m.invoiceTotal },
  ].filter(Boolean);
  const debit = r2(rows.reduce((s, r) => s + r.debit, 0));
  const credit = r2(rows.reduce((s, r) => s + r.credit, 0));
  return { rows, debit, credit, balanced: Math.abs(debit - credit) < 0.01 };
}

/* ------------------------------------------------------------------------ *
 * Operations
 * ------------------------------------------------------------------------ */

function readInput(body = {}) {
  const invoiceNo = String(body.invoiceNo || '').trim().slice(0, 40);
  if (!invoiceKey(invoiceNo)) throw bad("Enter the supplier's invoice number.", 'INVOICE_NO_REQUIRED');
  const dateText = String(body.invoiceDate || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateText) || Number.isNaN(Date.parse(`${dateText}T00:00:00Z`))) throw bad('Enter the invoice date.', 'DATE_REQUIRED');
  const invoiceDate = new Date(`${dateText}T00:00:00Z`);
  if (invoiceDate > new Date(Date.now() + 36 * 3600 * 1000)) throw bad('The invoice date is in the future.', 'DATE_FUTURE');
  if (!Array.isArray(body.lines)) throw bad('Add the invoice lines.', 'NO_LINES');
  return {
    purchaseOrder: body.purchaseOrder, invoiceNo, invoiceDate, lines: body.lines.slice(0, 200),
    freight: body.freight, otherCharges: body.otherCharges, roundOff: body.roundOff, invoiceTotal: body.invoiceTotal,
    remarks: body.remarks ? String(body.remarks).slice(0, 1000) : undefined,
  };
}

async function evaluate(body) {
  const input = readInput(body);
  const { po, facts, position } = await positionOf(input.purchaseOrder);
  if (['DRAFT', 'PENDING_APPROVAL', 'REJECTED', 'CANCELLED'].includes(po.status)) throw conflict(`${po.number} is ${String(po.status).toLowerCase().replace(/_/g, ' ')}; invoices are matched against issued orders.`, 'PO_NOT_OPEN');
  const result = evaluateMatch({ position, grns: facts.grns, matches: facts.matches, po, input });
  if (po.date && input.invoiceDate < new Date(new Date(po.date).toISOString().slice(0, 10))) {
    result.exceptions.push({ code: 'DATE', message: `Invoice dated ${input.invoiceDate.toISOString().slice(0, 10)}, before the PO (${new Date(po.date).toISOString().slice(0, 10)}).` });
    result.status = 'ON_HOLD';
  }
  const supplier = po.supplier?._id || po.supplier;
  const duplicate = await SupplierInvoiceMatch.findOne({ supplier, invoiceKey: invoiceKey(input.invoiceNo), financialYear: financialYear(input.invoiceDate), active: true })
    .setOptions({ skipPlantScope: true }).select('number poNumber status').lean();
  return { input, po, position, result, duplicate, supplier };
}

export async function previewMatch(body) {
  const { result, duplicate, position } = await evaluate(body);
  return { ...result, duplicate: duplicate ? { number: duplicate.number, poNumber: duplicate.poNumber, status: duplicate.status } : null, posting: postingPreview(result), position };
}

async function nextMatchNumber() {
  const year = new Date().getFullYear();
  const res = await mongoose.connection.db.collection('procurement_counters')
    .findOneAndUpdate({ _id: `IM-${year}` }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' });
  const seq = res?.value?.seq ?? res?.seq;
  return `IM/${year}/${String(seq).padStart(5, '0')}`;
}

export async function createMatch({ body, actor }) {
  const { input, po, result, duplicate, supplier } = await evaluate(body);
  if (duplicate) throw conflict(`Invoice ${input.invoiceNo} of this supplier is already recorded (${duplicate.number}${duplicate.poNumber ? ` on ${duplicate.poNumber}` : ''}) in this financial year.`, 'DUPLICATE_INVOICE', duplicate);
  let doc;
  try {
    doc = await SupplierInvoiceMatch.create({
      number: await nextMatchNumber(), supplier, purchaseOrder: po._id, poNumber: po.number, plant: po.plant || undefined,
      invoiceNo: input.invoiceNo, invoiceKey: invoiceKey(input.invoiceNo), invoiceDate: input.invoiceDate, financialYear: financialYear(input.invoiceDate),
      ...result, active: true, createdBy: actor?._id, createdByName: actorName(actor), remarks: input.remarks,
    });
  } catch (err) {
    if (err?.code === 11000) throw conflict(`Invoice ${input.invoiceNo} of this supplier was recorded a moment ago.`, 'DUPLICATE_INVOICE');
    throw err;
  }
  await audit({ action: 'CREATE', entityType: 'PurchaseOrder', entityId: po._id, entityNumber: po.number, actor, message: `Supplier invoice ${input.invoiceNo} (₹${result.invoiceTotal}) ${result.status === 'MATCHED' ? 'matched' : `on hold: ${result.exceptions.map((e) => e.code).join(', ')}`} — ${doc.number}` });
  await reconcilePurchaseOrder(po._id);
  return { match: doc.toObject(), posting: postingPreview(doc) };
}

async function loadMatch(id) {
  if (!isId(id)) throw notFound('Invoice match not found.');
  const m = await SupplierInvoiceMatch.findById(id).lean();
  if (!m) throw notFound('Invoice match not found.');
  return m;
}

export async function getMatch(id) {
  const m = await loadMatch(id);
  return { match: m, posting: postingPreview(m) };
}

export async function listMatches({ status, purchaseOrder, supplier, limit = 100 } = {}) {
  const f = {};
  if (status) f.status = { $in: String(status).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean) };
  if (purchaseOrder && isId(purchaseOrder)) f.purchaseOrder = oid(purchaseOrder);
  if (supplier && isId(supplier)) f.supplier = oid(supplier);
  return SupplierInvoiceMatch.find(f).sort({ createdAt: -1 }).limit(Math.min(Number(limit) || 100, 500)).populate('supplier', 'code name').lean();
}

export async function approveMatch({ id, reason, actor }) {
  const m = await loadMatch(id);
  if (m.status !== 'ON_HOLD') throw conflict(`${m.number} is ${m.status.toLowerCase()}, not on hold.`, 'NOT_ON_HOLD');
  const why = String(reason || '').trim();
  if (why.length < 5) throw bad('Say why the variance is accepted (at least 5 characters).', 'REASON_REQUIRED');
  if (process.env.MATCH_SELF_APPROVAL !== 'allow' && S(m.createdBy) && S(m.createdBy) === S(actor?._id)) {
    throw httpError(403, 'The person who entered the invoice cannot approve its own hold. Ask an accounts or purchase manager.', 'MAKER_CHECKER');
  }
  const res = await SupplierInvoiceMatch.updateOne({ _id: m._id, status: 'ON_HOLD' }, { $set: { status: 'APPROVED', approval: { by: actor?._id, byName: actorName(actor), at: new Date(), reason: why.slice(0, 500) } } });
  if (!res.modifiedCount) throw conflict('This invoice changed a moment ago. Refresh.', 'NOT_ON_HOLD');
  await audit({ action: 'UPDATE', entityType: 'PurchaseOrder', entityId: m.purchaseOrder, entityNumber: m.poNumber, actor, message: `Invoice ${m.invoiceNo} hold approved (${m.exceptions.map((e) => e.code).join(', ')}): ${why}` });
  return getMatch(m._id);
}

export async function cancelMatch({ id, reason, actor }) {
  const m = await loadMatch(id);
  if (m.status === 'CANCELLED') throw conflict(`${m.number} is already cancelled.`, 'CANCELLED');
  if (m.status === 'BOOKED') throw conflict(`${m.number} is booked against vendor bill ${m.vendorBillNumber || ''}. Reverse the bill in accounts first.`, 'BOOKED');
  const why = String(reason || '').trim();
  if (why.length < 5) throw bad('Give a reason for cancelling.', 'REASON_REQUIRED');
  const cancelled=await SupplierInvoiceMatch.updateOne({ _id: m._id, vendorBill:null,status:m.status }, { $set: { status: 'CANCELLED', active: false, cancelledAt: new Date(), cancelledBy: actor?._id, cancelReason: why.slice(0, 500) } });
  if(!cancelled.modifiedCount) throw conflict('Cancel the linked draft bill first or refresh this match.', 'BILL_LINKED');
  await audit({ action: 'UPDATE', entityType: 'PurchaseOrder', entityId: m.purchaseOrder, entityNumber: m.poNumber, actor, message: `Invoice match ${m.number} (${m.invoiceNo}) cancelled: ${why}` });
  await reconcilePurchaseOrder(m.purchaseOrder);
  return getMatch(m._id);
}

/** Ties the match to the vendor bill finance posted; the amounts must agree. */
export async function linkVendorBill({ id, vendorBillId, actor }) {
  const m = await loadMatch(id);
  if (!['MATCHED', 'APPROVED'].includes(m.status)) throw conflict(m.status === 'ON_HOLD' ? 'Approve the hold first.' : `${m.number} is ${m.status.toLowerCase()}.`, 'NOT_BOOKABLE');
  const VB = mongoose.models.VendorBill;
  if (!VB) throw httpError(503, 'The vendor bill model is not loaded.', 'MODULE_MISSING');
  if (!isId(vendorBillId)) throw notFound('Vendor bill not found.');
  const bill = await VB.findById(vendorBillId).lean();
  if (!bill) throw notFound('Vendor bill not found.');
  if(S(bill.purchaseOrder)!==S(m.purchaseOrder) || invoiceKey(bill.supplierBillNo)!==m.invoiceKey ||
     !['POSTED','PARTIAL','CLOSED','COMPLETED'].includes(bill.status))
    throw conflict('Select the posted bill for this PO and invoice.', 'BILL_MISMATCH');
  if (S(bill.supplier) !== S(m.supplier)) throw conflict('That vendor bill is for a different supplier.', 'SUPPLIER_MISMATCH');
  const billTotal = Number(bill.grandTotal ?? bill.total ?? bill.amount ?? NaN);
  if (!Number.isFinite(billTotal) || Math.abs(billTotal - m.invoiceTotal) > 1) throw conflict(`The bill total (₹${Number.isFinite(billTotal) ? billTotal : '?'}) does not equal the matched invoice (₹${m.invoiceTotal}).`, 'AMOUNT_MISMATCH');
  const taken = await SupplierInvoiceMatch.exists({ vendorBill: bill._id, active: true, _id: { $ne: m._id } });
  if (taken) throw conflict('That vendor bill is already linked to another invoice match.', 'BILL_TAKEN');
  const linked=await SupplierInvoiceMatch.updateOne({ _id: m._id, vendorBill:null,status:m.status }, { $set: { status: 'BOOKED', vendorBill: bill._id, vendorBillNumber: bill.number, bookedAt: new Date(), bookedBy: actor?._id } });
  if(!linked.modifiedCount) throw conflict('This invoice already has a bill.', 'BILL_LINKED');
  await audit({ action: 'UPDATE', entityType: 'PurchaseOrder', entityId: m.purchaseOrder, entityNumber: m.poNumber, actor, message: `Invoice ${m.invoiceNo} booked as vendor bill ${bill.number}` });
  return getMatch(m._id);
}

/**
 * GR/IR — the money check across purchase orders:
 *   ordered = received + pending + short-closed     (per PO)
 *   received at PO rate − invoiced at PO rate = GRNI (goods received, not invoiced)
 */
export async function grirReport({ supplier, onlyOpen = true, limit = 300 } = {}) {
  const PO = mongoose.models.PurchaseOrder;
  if (!PO) throw httpError(503, 'PurchaseOrder model is not loaded.', 'MODULE_MISSING');
  const f = { status: { $nin: ['DRAFT', 'PENDING_APPROVAL', 'REJECTED', 'CANCELLED'] } };
  if (supplier && isId(supplier)) f.supplier = oid(supplier);
  const pos = await PO.find(f).sort({ createdAt: -1 }).limit(Math.min(Number(limit) || 300, 1000)).select('_id').lean();
  const rows = [];
  for (const { _id } of pos) {
    const { po, position: p } = await positionOf(_id);
    const t = p.totals;
    if (onlyOpen && Math.abs(t.grni) < 0.01 && t.pending < 0.01 && t.inProcess < 0.01) continue;
    rows.push({
      purchaseOrder: po._id, number: po.number, supplier: po.supplier, receiptState: p.receiptState, billingState: p.billingState,
      ordered: t.ordered, received: t.accepted, inProcess: t.inProcess, pending: t.pending, shortClosed: t.shortClosed,
      invoiced: t.billedValue, invoicedAtPo: t.billedAtPo, priceVariance: t.priceVariance, grni: t.grni, balanced: t.balanced,
    });
  }
  const sum = (k) => r2(rows.reduce((s, r) => s + r[k], 0));
  return { rows, totals: { ordered: sum('ordered'), received: sum('received'), pending: sum('pending'), shortClosed: sum('shortClosed'), invoiced: sum('invoiced'), priceVariance: sum('priceVariance'), grni: sum('grni') } };
}

export default { evaluateMatch, grnAvailability, postingPreview, previewMatch, createMatch, getMatch, listMatches, approveMatch, cancelMatch, linkVendorBill, grirReport, financialYear, invoiceKey, tolerances };
