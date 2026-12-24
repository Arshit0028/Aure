import { customerFilter, adjustCustomerBalance } from './customerPlant.js';
import { SHIP_TO_KEYS, cleanInvoiceShipTo, invoiceShipToSnapshot } from './invoiceShipTo.js';
import { withTransaction } from '../config/db.js';
import mongoose from 'mongoose';
import {
  computeInvoice, customerStateCode, validStateCode, companyStateCode, journalLines, resolveAccounts,
  invoicedBySoLine, round2, GST_STATES, hsnProblem, invoiceDefaultShipTo,
} from './workOrderBilling.js';
import { postJournal } from './ledgerService.js';
import { nextNumber } from './numberSeries.js';
import { nextDocumentNumber } from './plantNumbering.js';
import { snapshot as termsSnapshot } from './termsLibrary.js';
import { recordAudit } from './audit.js';
import { withLock } from './locks.js';
import { gstinProblem, invoiceable, lineOf, isRef, uomResolver, lineFigures, itemsFor } from './salesInvoicing.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';

/**
 * The sales invoice of a dispatch plan (rounds 107–108).
 *
 *   1. Dispatch   creates the shipment (the dispatch plan): which order lines, how much, when.
 *                 There is no approval on dispatch — it is ready at once.
 *   2. the plan   generates the shipment's sales invoice: a DRAFT attached to the shipment number
 *                 (Shipment.salesInvoice ⇄ SalesInvoice.shipment). One live invoice per shipment:
 *                 the unique `shipmentKey` index and the claim on the shipment hold it even when two
 *                 people act at the same moment.
 *   3. Accounts   completes and posts it: customer PO, place of supply, and the dispatch details the
 *                 invoice carries — mode, transporter and its ID, vehicle, driver, LR, e-way bill,
 *                 freight, destination. Posting numbers the invoice from the plant's series, prices
 *                 the lines from the order and posts the journal and the receivable. It does not move
 *                 the goods. Until the vehicle leaves, Accounts can still add what comes later — the
 *                 LR when the truck is loaded, the e-way bill generated against the invoice.
 *   4. Dispatch   records the packing, then gives the dispatch clearance; the clearance issues the
 *                 delivery challan (FG stock out, gate pass number) on the invoice's details, and
 *                 the shipment is ready for the gate (o2c/logistics.clearShipment).
 *   5. the gate   lets it out with the posted invoice and, above the limit, the e-way bill.
 *
 * A draft has no lines, no amounts and no tax-invoice number (it is "DRAFT-<shipment no.>"):
 * nothing sums it as revenue, as a receivable or as billed quantity, and no number of the GST
 * series is taken until it is posted. Its lines and totals are worked out from the shipment and
 * the order each time it is shown, so they are always the plan's.
 *
 * An order may be dispatched in as many plans as it takes; each plan can only take what is still
 * to go (soDispatch.allocate: ordered − dispatched − planned, within what is released to FG), and
 * each invoice only what is still to bill (ordered − invoiced). A second post of the same plan,
 * the same invoice or the same form is refused or returns the first.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const SYS = { skipPlantScope: true, skipOwnerScope: true, skipDivisionScope: true };
const PLANNED = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'];
const MODES = ['TRANSPORTER', 'OWN_VEHICLE', 'CUSTOMER_PICKUP'];
const FREIGHT = ['PAID', 'TO_PAY', 'INCLUDED'];
const txt = (v, n = 120) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
const EWAY_THRESHOLD = () => Number(process.env.EWAY_BILL_THRESHOLD || 50000);
export const draftNumber = (shipmentNumber) => `DRAFT-${shipmentNumber}`;
const isDraftNumber = (n) => /^DRAFT-/.test(String(n || ''));
const nameOf = (u) => u?.name || u?.email || null;

/** The fields Accounts enters (and nothing else is taken from the form). */
export const DETAIL_KEYS = [
  'mode', 'transporter', 'transporterGstin', 'vehicleNumber', 'driverName', 'driverPhone', 'lrNumber', 'lrDate',
  'ewayBillNumber', 'ewayBillDate', 'ewayExemptReason', 'freightCost', 'freightTerms', 'destination',
  'customerPoNumber', 'customerPoDate', 'placeOfSupplyCode', 'remarks', ...SHIP_TO_KEYS,
];
/* What may still be added or corrected after posting, until the vehicle leaves the gate: the
   transport — never the PO, place of supply or remarks, which the posted tax figures rest on. */
export const TRANSPORT_KEYS = [
  'mode', 'transporter', 'transporterGstin', 'vehicleNumber', 'driverName', 'driverPhone', 'lrNumber', 'lrDate',
  'ewayBillNumber', 'ewayBillDate', 'ewayExemptReason', 'freightCost', 'freightTerms', 'destination',
];

/* -------------------------------------------------------------------------- *
 * Pure checks (tested)
 * -------------------------------------------------------------------------- */

const dateOrNull = (v, label) => {
  if (v === '' || v == null) return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw badRequest(`The ${label} is not a date.`);
  return d;
};

/** Cleans what Accounts typed. Formats are checked here; completeness when posting and at clearance. */
export function cleanDetails(body = {}, before = {}) {
  const out = { ...before };
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  if (has('mode')) out.mode = MODES.includes(body.mode) ? body.mode : 'TRANSPORTER';
  for (const [k, n] of [['transporter', 120], ['driverName', 80], ['destination', 160], ['remarks', 500], ['ewayExemptReason', 200], ['customerPoNumber', 60]]) {
    if (has(k)) out[k] = txt(body[k], n) || null;
  }
  if (has('driverPhone')) out.driverPhone = txt(body.driverPhone, 20).replace(/[^\d+\- ]/g, '') || null;
  if (has('vehicleNumber')) out.vehicleNumber = txt(body.vehicleNumber, 20).toUpperCase().replace(/[\s-]+/g, '') || null;
  if (has('lrNumber')) out.lrNumber = txt(body.lrNumber, 40) || null;
  if (has('transporterGstin')) {
    const g = txt(body.transporterGstin, 15).toUpperCase().replace(/\s+/g, '');
    if (g && !/^[0-9A-Z]{15}$/.test(g)) throw badRequest('The transporter ID (GSTIN or TRANSIN) has 15 letters and digits.');
    out.transporterGstin = g || null;
  }
  if (has('ewayBillNumber')) {
    const e = String(body.ewayBillNumber || '').replace(/\s+/g, '');
    if (e && !/^\d{12}$/.test(e)) throw badRequest('An e-way bill number has 12 digits.');
    out.ewayBillNumber = e || null;
  }
  if (has('freightCost')) {
    const f = body.freightCost === '' || body.freightCost == null ? null : Number(body.freightCost);
    if (f != null && (!Number.isFinite(f) || f < 0)) throw badRequest('Freight is an amount of zero or more.');
    out.freightCost = f;
  }
  if (has('freightTerms')) out.freightTerms = FREIGHT.includes(body.freightTerms) ? body.freightTerms : null;
  if (has('lrDate')) out.lrDate = dateOrNull(body.lrDate, 'LR date');
  if (has('ewayBillDate')) out.ewayBillDate = dateOrNull(body.ewayBillDate, 'e-way bill date');
  if (has('customerPoDate')) out.customerPoDate = dateOrNull(body.customerPoDate, 'PO date');
  if (has('placeOfSupplyCode')) {
    const c = String(body.placeOfSupplyCode || '').trim();
    if (c && !GST_STATES[c]) throw badRequest(`${c} is not a GST state code.`);
    out.placeOfSupplyCode = c || null;
  }
  if (SHIP_TO_KEYS.some(has)) Object.assign(out, cleanInvoiceShipTo(body, before, GST_STATES));
  if (out.lrDate && out.lrDate > new Date(Date.now() + 5 * 60000)) throw badRequest('The LR date is in the future.');
  if (out.ewayBillDate && out.ewayBillDate > new Date(Date.now() + 5 * 60000)) throw badRequest('The e-way bill date is in the future.');
  if (out.customerPoDate && out.customerPoDate > new Date()) throw badRequest('The PO date is in the future.');
  return out;
}

/** What the tax invoice itself needs before it is posted, as plain sentences. */
export function missingForInvoice(d = {}, { gstinError = null, lineProblems = [] } = {}) {
  const out = [];
  if (!d.customerPoNumber) out.push("Customer's PO number");
  if (!d.customerPoDate) out.push('PO date');
  if (!d.placeOfSupplyCode) out.push('Place of supply');
  if (gstinError) out.push(`Customer GSTIN — ${gstinError} (correct it on the customer master)`);
  if (d.ewayBillNumber && !d.ewayBillDate) out.push('E-way bill date');
  out.push(...lineProblems);
  return out;
}

/**
 * What the goods need before the delivery challan is issued (at dispatch clearance): the vehicle,
 * and for a transporter its name, LR number and date. The e-way bill is checked at the gate where
 * the dispatch controls apply (`ewayAtGate`); otherwise here, above the limit, on the consignment
 * value with GST.
 */
export function missingForDispatch(d = {}, { value = 0, ewayAtGate = true } = {}) {
  const out = [];
  const mode = d.mode || 'TRANSPORTER';
  if (!d.vehicleNumber) out.push('Vehicle number');
  if (mode === 'TRANSPORTER') {
    if (!d.transporter) out.push('Transporter');
    if (!d.lrNumber || !d.lrDate) out.push('LR number and LR date');
  } else if (Boolean(d.lrNumber) !== Boolean(d.lrDate)) out.push('LR number and LR date together (or neither)');
  if (!ewayAtGate && !d.ewayBillNumber && value > EWAY_THRESHOLD() && txt(d.ewayExemptReason, 200).length < 5) {
    out.push(`E-way bill number — the consignment is worth ₹${Number(value).toLocaleString('en-IN')} with GST, above ₹${EWAY_THRESHOLD().toLocaleString('en-IN')} (or the reason none is needed)`);
  }
  return out;
}

/** Both lists — what a complete invoice would carry. */
export const missingDetails = (d = {}, opts = {}) => [...missingForDispatch(d, { ...opts, ewayAtGate: false }), ...missingForInvoice(d, opts)];

/* -------------------------------------------------------------------------- *
 * Loading
 * -------------------------------------------------------------------------- */

async function liveInvoiceFor(sh) {
  const SI = M('SalesInvoice');
  const byKey = await SI.findOne({ shipmentKey: S(sh._id) }).setOptions(SYS).lean();
  if (byKey) return byKey;
  if (sh.salesInvoice) {
    const inv = await SI.findOne({ _id: sh.salesInvoice, status: { $nin: ['CANCELLED', 'VOID'] } }).setOptions(SYS).lean();
    if (inv) return inv;
  }
  return null;
}

async function loadInvoice(id) {
  if (!mongoose.isValidObjectId(S(id))) throw badRequest('That is not an invoice id.');
  /* Through the model: plant scoping applies — a plant works on its own invoices. */
  const inv = await M('SalesInvoice').findById(id).lean();
  if (!inv) throw notFound('Invoice not found');
  if (inv.origin !== 'DISPATCH_PLAN' || !inv.shipment) throw conflict(`${inv.number} was not raised from a dispatch plan — it is posted from Finance.`);
  return inv;
}

/** The order, customer, priced lines and totals of a shipment's invoice — never stored on a draft. */
async function context(inv, sh) {
  const so = await M('SalesOrder').findById(sh.salesOrder || inv.salesOrder).setOptions(SYS).lean();
  if (!so) throw notFound('The sales order of this shipment no longer exists.');
  const customer = so.customer ? await M('Customer').findOne(customerFilter(so.customer, so.plant)).setOptions(SYS).lean() : null;
  const itemOf = await itemsFor(so);
  const uomOf = await uomResolver(so, itemOf);
  const d = { ...(inv.dispatchDetails || {}) };
  const placeOfSupplyCode = validStateCode(d.placeOfSupplyCode) || validStateCode(so.placeOfSupplyCode || so.placeOfSupply) || customerStateCode(customer) || null;
  const companyCode = await companyStateCode(so.plant, so.number).catch(() => null);
  const supplyType = placeOfSupplyCode && companyCode && placeOfSupplyCode === companyCode ? 'INTRA' : 'INTER';
  const lineProblems = [];
  const chosen = (sh.lines || []).filter((l) => Number(l.quantity) > 0).map((l) => {
    const sl = lineOf(so, l.salesOrderLine);
    const item = itemOf(sl?.item || l.item);
    const f = lineFigures(sl || {}, item, uomOf);
    const label = f.description || item?.sku || l.sku || l.name || 'A line';
    if (!sl) lineProblems.push(`${label}: no longer on the sales order`);
    else if (!(f.rate > 0)) lineProblems.push(`${label}: the order line has no rate — amend the sales order`);
    const hsn = hsnProblem(f.hsn, label);
    if (hsn) lineProblems.push(hsn);
    const uomId = isRef(sl?.uom) ? sl.uom : isRef(item?.uom) ? item.uom : undefined;
    return { soLine: l.salesOrderLine, item: item?._id || l.item, sku: item?.sku || l.sku, qty: Number(l.quantity), uomId, ordered: Number(sl?.quantity) || 0, ...f };
  });
  if (!chosen.length) lineProblems.push('The shipment has no quantities.');
  const calc = computeInvoice(chosen.map((c) => ({
    item: c.item, sku: c.sku, description: c.description, hsn: c.hsn, qty: c.qty, uom: c.uom,
    rate: c.rate, discountPct: c.discountPct, taxRate: c.taxRate,
  })), supplyType);
  return {
    so, customer, chosen, calc, supplyType, companyCode, placeOfSupplyCode, lineProblems,
    details: {
      ...d,
      customerPoNumber: d.customerPoNumber || so.customerPoNumber || so.poNumber || null,
      customerPoDate: d.customerPoDate || so.customerPoDate || so.poDate || null,
      placeOfSupplyCode,
    },
    gstinError: customer ? gstinProblem(customer.gstin) : 'there is no customer on the order',
  };
}

/** What stops Accounts posting that is not on the invoice: only the plan itself. Packing,
    clearance and QC are checked at clearance, after the invoice. */
async function waitingFor(sh) {
  if (sh.status === 'CANCELLED') return [`${sh.number} was cancelled.`];
  if (['DRAFT', 'REJECTED', 'PENDING_APPROVAL'].includes(sh.status)) return [`${sh.number} is not released to dispatch yet — Dispatch releases it from the shipment.`];
  return [];
}

/** The transport on an invoice, in the shape soDispatch.postShipment takes. */
export const transportBody = (d = {}) => ({
  mode: d.mode || 'TRANSPORTER', transporter: d.transporter, vehicleNumber: d.vehicleNumber,
  driverName: d.driverName, driverPhone: d.driverPhone, lrNumber: d.lrNumber, lrDate: d.lrDate,
  ewayBillNumber: d.ewayBillNumber, ewayExemptReason: d.ewayExemptReason, freightCost: d.freightCost, remarks: d.remarks,
});

/**
 * For dispatch clearance (o2c/logistics.js): is this a plan with its own invoice, is it posted, and
 * what is still missing for the challan. Null for a shipment planned before (no plan invoice).
 */
export async function clearanceFacts(sh, { controls = true } = {}) {
  const inv = sh.salesInvoice ? await M('SalesInvoice').findById(sh.salesInvoice).setOptions(SYS).lean() : null;
  if (!inv || inv.origin !== 'DISPATCH_PLAN' || inv.status === 'CANCELLED') return null;
  const d = inv.dispatchDetails || {};
  const value = inv.status === 'POSTED' ? round2(inv.grandTotal) : 0;
  return {
    invoice: { _id: inv._id, number: inv.number, status: inv.status },
    posted: inv.status === 'POSTED',
    missing: missingForDispatch(d, { value, ewayAtGate: controls }),
    body: transportBody(d),
  };
}

/* -------------------------------------------------------------------------- *
 * Generate with the plan
 * -------------------------------------------------------------------------- */

/**
 * The shipment's invoice — generated now if it has none. Idempotent: a second call (a double
 * click, two people, a retried request) returns the same invoice.
 */
export async function ensureDraft({ shipmentId, actor } = {}) {
  if (!mongoose.isValidObjectId(S(shipmentId))) throw badRequest('That is not a shipment id.');
  const sh = await M('Shipment').findById(shipmentId).setOptions(SYS).lean();
  if (!sh) throw notFound('Shipment not found');
  if (!sh.salesOrder) throw conflict(`${sh.number} is not against a sales order — it has no sales invoice.`);
  if (sh.status === 'CANCELLED') throw conflict(`${sh.number} was cancelled — it has no invoice.`);
  const live = await liveInvoiceFor(sh);
  if (live) return live;

  const so = await M('SalesOrder').findById(sh.salesOrder).setOptions(SYS).lean();
  if (!so) throw notFound('The sales order of this shipment no longer exists.');
  if (!(await invoiceable(so))) throw conflict(`${so.number} is not confirmed — only a confirmed order is invoiced.`);
  const customer = so.customer ? await M('Customer').findOne(customerFilter(so.customer, so.plant)).setOptions(SYS).lean() : null;
  if (!customer) throw conflict(`${so.number} has no customer.`);

  /* Whatever Dispatch already knew (a transporter, a vehicle) is the starting point; Accounts owns it from here. */
  const dispatchDetails = {
    mode: MODES.includes(sh.mode) ? sh.mode : 'TRANSPORTER',
    transporter: sh.transporter || null, vehicleNumber: sh.vehicleNumber || null,
    driverName: sh.driverName || null, driverPhone: sh.driverPhone || null,
    lrNumber: sh.lrNumber || null, lrDate: sh.lrDate || null,
    ewayBillNumber: sh.ewayBillNumber || null, ewayExemptReason: sh.ewayExemptReason || null,
    freightCost: sh.freightCost || null,
    customerPoNumber: so.customerPoNumber || so.poNumber || null,
    customerPoDate: so.customerPoDate || so.poDate || null,
    placeOfSupplyCode: validStateCode(so.placeOfSupplyCode || so.placeOfSupply) || customerStateCode(customer) || null,
  };
  /* Less typing (round 109): when Dispatch knew no transporter, start from how this customer's last
     shipment went — mode, transporter and its ID, freight terms, destination. Accounts can change any
     of it; the vehicle, LR and e-way bill are never carried over (they belong to one trip). */
  if (!dispatchDetails.transporter) {
    const last = await M('SalesInvoice').findOne({ customer: customer._id, origin: 'DISPATCH_PLAN', status: 'POSTED', 'dispatchDetails.mode': { $exists: true } })
      .sort({ postedAt: -1, createdAt: -1 }).select('number dispatchDetails').setOptions(SYS).lean();
    const ld = last?.dispatchDetails;
    if (ld && (ld.transporter || ld.destination || ld.mode !== 'TRANSPORTER')) {
      if (!sh.mode && MODES.includes(ld.mode)) dispatchDetails.mode = ld.mode;
      if (dispatchDetails.mode === 'TRANSPORTER' && ld.mode === 'TRANSPORTER') {
        dispatchDetails.transporter = ld.transporter || null;
        dispatchDetails.transporterGstin = ld.transporterGstin || null;
      }
      dispatchDetails.freightTerms = FREIGHT.includes(ld.freightTerms) ? ld.freightTerms : null;
      dispatchDetails.destination = ld.destination || null;
      dispatchDetails.prefilledFrom = last.number;
    }
  }
  const make = (number) => M('SalesInvoice').create({
    number, customer: customer._id, salesOrder: so._id, plant: so.plant || undefined,
    date: new Date(), status: 'DRAFT', origin: 'DISPATCH_PLAN',
    shipment: sh._id, shipmentNumber: sh.number, shipmentKey: S(sh._id),
    lines: [], subTotal: 0, taxTotal: 0, grandTotal: 0, amountPaid: 0, outstanding: 0,
    dispatchDetails, createdBy: actor?._id,
  });
  let doc;
  try {
    doc = await make(draftNumber(sh.number));
  } catch (err) {
    if (err?.code !== 11000) throw err;
    const again = await liveInvoiceFor(sh);
    if (again) return again;
    /* The draft number is held by a withdrawn draft of this shipment: a fresh draft number. */
    if (!err.keyPattern?.number) throw err;
    doc = await make(`${draftNumber(sh.number)}-${Date.now().toString(36).toUpperCase()}`);
  }
  /* Claim the shipment for it — unless another invoice took it a moment ago. */
  const claimable = sh.salesInvoice ? { salesInvoice: sh.salesInvoice } : { $or: [{ salesInvoice: { $exists: false } }, { salesInvoice: null }] };
  const claim = await M('Shipment').collection.updateOne({ _id: sh._id, ...claimable }, { $set: { salesInvoice: doc._id, salesInvoiceNumber: doc.number } });
  if (!claim.matchedCount) {
    await withdraw(doc, 'another invoice claimed the shipment a moment ago');
    const other = await liveInvoiceFor({ ...sh, salesInvoice: (await M('Shipment').findById(sh._id).select('salesInvoice').setOptions(SYS).lean())?.salesInvoice });
    if (other) return other;
    throw conflict(`${sh.number} was invoiced by someone else a moment ago. Reload.`);
  }
  await recordAudit({ action: 'CREATE', module: 'sales', entityType: 'SalesInvoice', entityId: doc._id, entityNumber: doc.number, actor,
    message: `Sales invoice generated with dispatch plan ${sh.number} (${so.number}) — draft for Accounts to complete and post` });
  /* Its own notice per invoice — not folded into the order's running order-to-cash notice, which
     the next step (packing, gate-out) would overwrite before Accounts has read it. */
  try {
    const { notify, usersWithPermission } = await import('./salesNotifications.js');
    const to = [...await usersWithPermission('accounts.post')].filter(Boolean);
    await notify({
      recipients: to, type: 'SALES_INVOICE_TO_COMPLETE', module: 'accounts', severity: 'INFO',
      title: `${sh.number}: raise and post the sales invoice`,
      body: `Dispatch created shipment ${sh.number} for ${so.number}. Complete its sales invoice (PO, vehicle, LR, e-way bill) and post it; Dispatch then packs and clears it for the gate.`,
      entityType: 'SalesInvoice', entityId: doc._id, entityNumber: doc.number, link: `/accounts/sales-invoices?draft=${doc._id}`,
    });
  } catch { /* the Invoices › To complete list shows it */ }
  return doc.toObject();
}

async function withdraw(inv, reason) {
  await M('SalesInvoice').collection.updateOne({ _id: inv._id, status: 'DRAFT' }, {
    $set: { status: 'CANCELLED', cancelReason: `Withdrawn: ${reason}`, number: isDraftNumber(inv.number) ? `${inv.number}-X${Date.now().toString(36).toUpperCase()}` : inv.number },
    $unset: { shipmentKey: 1 },
  });
}

/** Called when a dispatch plan is cancelled: its draft invoice goes with it. */
export async function cancelForShipment({ shipmentId, reason, actor }) {
  const inv = await M('SalesInvoice').findOne({ shipmentKey: S(shipmentId) }).setOptions(SYS).lean();
  if (!inv) return null;
  if (inv.status !== 'DRAFT') throw conflict(`${inv.number} is ${String(inv.status).toLowerCase()} — the plan cannot be cancelled with a posted invoice.`);
  await withdraw(inv, `dispatch plan ${inv.shipmentNumber} cancelled — ${reason}`);
  await M('Shipment').collection.updateOne({ _id: new mongoose.Types.ObjectId(S(shipmentId)), salesInvoice: inv._id }, { $unset: { salesInvoice: 1, salesInvoiceNumber: 1 } });
  await recordAudit({ action: 'CANCEL', module: 'sales', entityType: 'SalesInvoice', entityId: inv._id, entityNumber: inv.number, actor, message: `Draft invoice withdrawn with its dispatch plan — ${reason}` });
  return inv;
}

/* -------------------------------------------------------------------------- *
 * The Accounts form
 * -------------------------------------------------------------------------- */

export async function draftView(id) {
  const inv = await loadInvoice(id);
  const sh = await M('Shipment').findById(inv.shipment).setOptions(SYS).lean();
  if (!sh) throw notFound('The shipment of this invoice no longer exists.');
  const ctx = await context(inv, sh);
  const value = round2(inv.status === 'POSTED' ? inv.grandTotal : ctx.calc.totals.grandTotal);
  const missing = inv.status === 'DRAFT' ? missingForInvoice(ctx.details, { gstinError: ctx.gstinError, lineProblems: ctx.lineProblems }) : [];
  const waiting = inv.status === 'DRAFT' ? await waitingFor(sh) : [];
  const logistics = await import('./o2c/logistics.js');
  const controls = await logistics.controlsApply(sh);
  const transportOpen = ['DRAFT', 'POSTED'].includes(inv.status) && !sh.gateOut?.at && sh.status !== 'COMPLETED' && sh.status !== 'CANCELLED';
  return {
    invoice: {
      _id: inv._id, number: inv.number, status: inv.status, draft: isDraftNumber(inv.number), postingError: inv.postingError || null,
      createdAt: inv.createdAt, postedAt: inv.postedAt || null, grandTotal: inv.status === 'DRAFT' ? null : inv.grandTotal,
    },
    shipment: {
      _id: sh._id, number: sh.number, status: sh.status, plannedDate: sh.plannedDate || null, createdAt: sh.createdAt,
      challanNumber: sh.challanNumber || null, gatePassNumber: sh.gatePass?.number || null, postedAt: sh.postedAt || null,
      gateOutAt: sh.gateOut?.at || null, approval: sh.approval?.status || null,
      packing: sh.packing?.at ? { packingListNo: sh.packing.packingListNo, packages: (sh.packages || []).length, weightKg: round2((sh.packages || []).reduce((t, p) => t + (Number(p.weightKg) || 0), 0)) } : null,
      cleared: Boolean(sh.clearance?.at), controls,
      lines: (sh.lines || []).map((l) => ({ salesOrderLine: l.salesOrderLine, sku: l.sku, name: l.name, quantity: l.quantity })),
    },
    salesOrder: { _id: ctx.so._id, number: ctx.so.number },
    customer: ctx.customer ? { _id: ctx.customer._id, name: ctx.customer.name, gstin: ctx.customer.gstin || null, gstinError: ctx.gstinError } : null,
    details: ctx.details,
    defaultShipTo: invoiceDefaultShipTo(ctx.customer),
    lines: ctx.chosen.map((c, i) => ({ ...ctx.calc.lines[i], soLine: c.soLine, sku: c.sku, ordered: c.ordered })),
    totals: ctx.calc.totals,
    supplyType: ctx.supplyType,
    companyStateCode: ctx.companyCode,
    eway: { threshold: EWAY_THRESHOLD(), value, required: value > EWAY_THRESHOLD() },
    readiness: {
      canPost: inv.status === 'DRAFT' && !missing.length && !waiting.length, missing, waitingFor: waiting,
      /* Needed later, at dispatch clearance (vehicle, LR) and at the gate (e-way bill) — not to post. */
      forDispatch: missingForDispatch(ctx.details, { value, ewayAtGate: controls }),
      ewayAtGate: controls,
      transportEditable: transportOpen,
    },
    states: GST_STATES,
  };
}

/**
 * Saves what Accounts entered. On a draft: everything. On a posted invoice: the transport only
 * (vehicle, LR, e-way bill… — what comes when the truck is loaded), until the vehicle has left the
 * gate; the invoice's printed transport block and, once the challan is issued, the shipment follow.
 */
export async function saveDraft({ id, body = {}, actor }) {
  const inv = await loadInvoice(id);
  if (!['DRAFT', 'POSTED'].includes(inv.status)) throw conflict(`${inv.number} is ${String(inv.status).toLowerCase()}.`);
  const posted = inv.status === 'POSTED';
  const sh = await M('Shipment').findById(inv.shipment).select('number status gateOut challanNumber').setOptions(SYS).lean();
  const allowed = posted ? TRANSPORT_KEYS : DETAIL_KEYS;
  const offered = Object.keys(body || {}).filter((k) => DETAIL_KEYS.includes(k));
  const before = { ...(inv.dispatchDetails || {}) };
  if (posted) {
    /* The form may send the whole invoice back: only a changed PO / place of supply / remark is refused. */
    const probe = cleanDetails(Object.fromEntries(offered.filter((k) => !TRANSPORT_KEYS.includes(k)).map((k) => [k, body[k]])), before);
    const same = (a, b) => (a instanceof Date || b instanceof Date ? (a ? new Date(a).toISOString().slice(0, 10) : '') === (b ? new Date(b).toISOString().slice(0, 10) : '') : String(a ?? '') === String(b ?? ''));
    const locked = offered.filter((k) => !TRANSPORT_KEYS.includes(k) && !same(probe[k], before[k]));
    if (locked.length) throw conflict(`${inv.number} is posted — ${locked.join(', ')} cannot change; raise a credit note. Only the transport can still be completed.`);
    if (sh?.gateOut?.at || sh?.status === 'COMPLETED') throw conflict(`${sh.number} has left the gate — its transport details are final.`);
  }
  const picked = Object.fromEntries(Object.entries(body || {}).filter(([k]) => allowed.includes(k)));
  const next = cleanDetails(picked, before);
  const changed = allowed.filter((k) => String(before[k] ?? '') !== String(next[k] ?? ''));
  if (changed.length) {
    const $set = { dispatchDetails: { ...next, updatedAt: new Date(), updatedBy: actor?._id || null, updatedByName: nameOf(actor) }, updatedBy: actor?._id || null };
    if (posted) {
      /* The printed transport block. */
      Object.assign($set, {
        'soBilling.transportMode': next.mode || 'TRANSPORTER',
        'soBilling.transporter': next.transporter || (next.mode === 'OWN_VEHICLE' ? 'Own vehicle' : next.mode === 'CUSTOMER_PICKUP' ? 'Customer pickup' : null),
        'soBilling.transporterGstin': next.transporterGstin || null, 'soBilling.vehicleNumber': next.vehicleNumber || null,
        'soBilling.driverName': next.driverName || null, 'soBilling.driverPhone': next.driverPhone || null,
        'soBilling.lrNumber': next.lrNumber || null, 'soBilling.lrDate': next.lrDate || null,
        'soBilling.ewayBillNumber': next.ewayBillNumber || null, 'soBilling.ewayBillDate': next.ewayBillDate || null,
        'soBilling.ewayExemptReason': next.ewayBillNumber ? null : next.ewayExemptReason || null,
        'soBilling.freightCost': next.freightCost ?? null, 'soBilling.freightTerms': next.freightTerms || null,
        'soBilling.destination': next.destination || null, 'soBilling.transportUpdatedAt': new Date(),
      });
    }
    // A draft address edit must invalidate a concurrent posting snapshot.
    if (!posted) $set.updatedAt = new Date();
    const upd = await M('SalesInvoice').collection.updateOne({ _id: inv._id, status: inv.status, ...(!posted ? { updatedAt: inv.updatedAt ?? null } : {}) }, { $set });
    if (upd.matchedCount !== 1) throw conflict(`${inv.number} changed a moment ago — reload it.`);
    /* The challan is out: the shipment carries the same transport (the gate reads it). */
    if (posted && sh?.challanNumber) {
      const shSet = {};
      for (const [k, v] of Object.entries({ transporter: next.transporter, driverName: next.driverName, driverPhone: next.driverPhone, lrNumber: next.lrNumber, lrDate: next.lrDate, ewayBillNumber: next.ewayBillNumber, ewayExemptReason: next.ewayBillNumber ? null : next.ewayExemptReason })) {
        if (changed.includes(k) || (k === 'ewayExemptReason' && changed.includes('ewayBillNumber'))) shSet[k] = v ?? null;
      }
      if (changed.includes('vehicleNumber')) shSet.vehicleNumber = next.vehicleNumber || null;
      if (Object.keys(shSet).length) await M('Shipment').collection.updateOne({ _id: sh._id, 'gateOut.at': { $exists: false } }, { $set: shSet });
    }
    await recordAudit({ action: 'UPDATE', module: 'accounts', entityType: 'SalesInvoice', entityId: inv._id, entityNumber: inv.number, actor,
      message: `${posted ? 'Transport completed on posted invoice' : 'Details entered on the invoice'} of ${inv.shipmentNumber}: ${changed.join(', ')}` });
  }
  return draftView(inv._id);
}

/* -------------------------------------------------------------------------- *
 * Post the tax invoice (Accounts). The goods go later, on dispatch clearance.
 * -------------------------------------------------------------------------- */

export async function postInvoice({ id, body = {}, actor }) {
  const first = await loadInvoice(id);
  if (first.status === 'POSTED') throw Object.assign(conflict(`${first.number} is already posted.`), { code: 'ALREADY_POSTED' });
  if (first.status !== 'DRAFT') throw conflict(`${first.number} is ${String(first.status).toLowerCase()}.`);
  if (Object.keys(body || {}).some((k) => DETAIL_KEYS.includes(k))) await saveDraft({ id, body, actor });
  return withLock(`invoice:so:${S(first.salesOrder)}`, () => postLocked(first._id, actor), {
    ttlMs: 120_000, waitMs: 20_000, busyMessage: 'Another invoice for this order is being posted — try again in a moment.',
  });
}

async function postLocked(id, actor) {
  const SalesInvoice = M('SalesInvoice');
  const inv = await SalesInvoice.findById(id).setOptions(SYS).lean();
  if (inv.status !== 'DRAFT') throw Object.assign(conflict(`${inv.number} was posted by someone else a moment ago.`), { code: 'ALREADY_POSTED' });
  const sh = await M('Shipment').findById(inv.shipment).setOptions(SYS).lean();
  if (!sh || sh.status === 'CANCELLED') throw conflict(`The dispatch plan ${inv.shipmentNumber} was cancelled.`);
  if (S(sh.salesInvoice) !== S(inv._id)) throw conflict(`${sh.number} is attached to another invoice (${sh.salesInvoiceNumber || '—'}).`);

  const ctx = await context(inv, sh);
  const missing = missingForInvoice(ctx.details, { gstinError: ctx.gstinError, lineProblems: ctx.lineProblems });
  if (missing.length) throw Object.assign(badRequest(`Before posting, enter: ${missing.join('; ')}.`), { code: 'INVOICE_INCOMPLETE', details: { missing } });
  const waiting = await waitingFor(sh);
  if (waiting.length) throw Object.assign(conflict(`${sh.number}: ${waiting.join(' ')}`), { code: 'NOT_READY', details: { waitingFor: waiting } });

  /* Never bill a unit twice: what is left to bill on each order line, without this invoice. */
  const billed = await invoicedBySoLine(ctx.so, { exceptInvoice: inv._id });
  for (const c of ctx.chosen) {
    const left = round2(c.ordered - (billed.get(S(c.soLine)) || 0));
    if (c.qty > left + 1e-9) throw Object.assign(conflict(`${c.description || c.sku}: ordered ${c.ordered}, invoiced ${billed.get(S(c.soLine)) || 0} — at most ${Math.max(0, left)} more can be billed.`), { code: 'OVER_BILLED' });
  }
  const accounts = await resolveAccounts();
  const customer = ctx.customer;
  {
    const preview = journalLines({ number: 'PREVIEW' }, ctx.calc, accounts, customer._id);
    const dr = preview.reduce((t, l) => t + Number(l.debit || 0), 0);
    const cr = preview.reduce((t, l) => t + Number(l.credit || 0), 0);
    if (Math.abs(dr - cr) > 0.01) throw conflict(`The invoice would post unbalanced (debit ${dr.toFixed(2)}, credit ${cr.toFixed(2)}). Nothing was posted.`);
  }

  /* ---- The tax invoice: number, lines, journal. The goods leave later, on dispatch clearance. ---- */
  const d = ctx.details;
  const now = new Date();
  const number = isDraftNumber(inv.number) ? await nextDocumentNumber('SALES_INVOICE', {
    plant: ctx.so.plant, date: now, actor,
    fallback: () => nextNumber('SalesInvoice', { date: now }),
    exists: async (n) => Boolean(await SalesInvoice.exists({ number: n }).setOptions({ skipPlantScope: true })),
  }) : inv.number;
  const creditDays = Number(customer.creditDays ?? customer.paymentTermsDays ?? 30) || 30;
  const terms = await termsSnapshot('SALES_INVOICE', null);
  const lines = ctx.calc.lines.map((l, i) => ({
    item: l.item, description: l.description, quantity: l.qty, uom: ctx.chosen[i]?.uomId, rate: l.rate,
    discountPct: l.discountPct, taxRate: l.taxRate, hsnCode: l.hsn, amount: l.total,
  }));
  const check = new SalesInvoice({ number, customer: customer._id, salesOrder: ctx.so._id, lines, status: 'DRAFT' });
  await check.validate();
  const packages = sh.packages || [];
  const soBilling = {
    salesOrder: ctx.so._id, salesOrderNumber: ctx.so.number, plant: ctx.so.plant || null,
    shipment: sh._id, shipmentNumber: sh.number, dispatchedAt: sh.postedAt || sh.dispatchedAt || null, transportMode: d.mode || 'TRANSPORTER',
    challanNumber: sh.challanNumber || null, gatePassNumber: sh.gatePass?.number || null,
    lines: ctx.chosen.map((c) => ({ soLine: c.soLine, quantity: c.qty })),
    customerPoNumber: d.customerPoNumber, customerPoDate: new Date(d.customerPoDate),
    lrNumber: d.lrNumber || null, lrDate: d.lrDate || null, transporter: d.transporter || (d.mode === 'OWN_VEHICLE' ? 'Own vehicle' : d.mode === 'CUSTOMER_PICKUP' ? 'Customer pickup' : null),
    transporterGstin: d.transporterGstin || null, vehicleNumber: d.vehicleNumber || null,
    driverName: d.driverName || null, driverPhone: d.driverPhone || null,
    ewayBillNumber: d.ewayBillNumber || null, ewayBillDate: d.ewayBillDate || null, ewayExemptReason: d.ewayBillNumber ? null : d.ewayExemptReason || null,
    freightCost: d.freightCost ?? null, freightTerms: d.freightTerms || null, destination: d.destination || null,
    ...(packages.length ? { packages: { count: packages.length, weightKg: round2(packages.reduce((t, p) => t + (Number(p.weightKg) || 0), 0)), packingListNo: sh.packing?.packingListNo || null } } : {}),
    placeOfSupplyCode: ctx.placeOfSupplyCode, companyStateCode: ctx.companyCode, supplyType: ctx.supplyType,
    gst: { cgst: ctx.calc.totals.cgst, sgst: ctx.calc.totals.sgst, igst: ctx.calc.totals.igst },
    taxableValue: ctx.calc.totals.taxable, hsnSummary: ctx.calc.hsnSummary, terms,
    buyerGstin: String(customer.gstin || '').trim().toUpperCase() || null, invoiceType: customer.gstin ? 'B2B' : 'B2C',
    raisedAt: now, raisedBy: actor?._id || null, raisedByName: nameOf(actor), origin: 'DISPATCH_PLAN',
  };
  const invoiceShipTo = invoiceShipToSnapshot(d, customer, GST_STATES);
  const t = ctx.calc.totals;
  const journal = await withTransaction(async (session) => {
    // Serialize all invoice postings on the same order, not just a single process's lock.
    const claim = await M('SalesOrder').collection.updateOne({ _id: ctx.so._id }, { $inc: { billingPostingVersion: 1 } }, { session });
    if (!claim.matchedCount) throw conflict('Sales order no longer exists.');
    const live = await SalesInvoice.collection.findOne({ _id: inv._id, status: 'DRAFT' }, { session });
    if (!live || String(live.updatedAt || '') !== String(inv.updatedAt || '')) throw conflict('Invoice changed; refresh before posting.');
    const currentShipment=await M('Shipment').findById(sh._id).setOptions(SYS).session(session).lean();
    if(!currentShipment||currentShipment.status==='CANCELLED'||S(currentShipment.salesInvoice)!==S(inv._id))throw conflict('Shipment changed; refresh.');
    const serialSnapshot=await (await import('./productSerials.js')).selectedSerialSnapshot(currentShipment,session);
    if(serialSnapshot.length){
      soBilling.productSerials=serialSnapshot;
      const locked=await M('Shipment').collection.updateOne({_id:sh._id,salesInvoice:inv._id,serialSelectionLockedAt:null},{$set:{serialSelectionLockedAt:now,productSerials:serialSnapshot.map(r=>r.serial)}},{session});
      if(!locked.matchedCount)throw conflict('Serial selection already locked; review the invoice.');
    }
    const billedNow = await invoicedBySoLine(ctx.so, { exceptInvoice: inv._id, session });
    for (const c of ctx.chosen) if (c.qty > round2(c.ordered - (billedNow.get(S(c.soLine)) || 0)) + 1e-9) throw conflict('Another invoice consumed the remaining quantity. Refresh.');
  const upd = await SalesInvoice.collection.updateOne({ _id: inv._id, status: 'DRAFT' }, { $set: {
    number, date: now, dueDate: new Date(now.getTime() + creditDays * 86400000), lines: check.toObject().lines,
    subTotal: t.taxable, taxTotal: t.taxTotal, roundOff: t.roundOff, grandTotal: t.grandTotal, taxableValue: t.taxable,
    cgstTotal: t.cgst, sgstTotal: t.sgst, igstTotal: t.igst, amountPaid: 0, outstanding: t.grandTotal,
    placeOfSupply: ctx.placeOfSupplyCode, remarks: d.remarks || inv.remarks || null, soBilling, invoiceShipTo, updatedBy: actor?._id || null,
  } }, { session });
  if (upd.modifiedCount !== 1) throw Object.assign(conflict(`${inv.number} was posted by someone else a moment ago.`), { code: 'ALREADY_POSTED' });
  await M('Shipment').collection.updateOne({ _id: sh._id, salesInvoice: inv._id }, { $set: { salesInvoiceNumber: number } }, { session });

    const journal = await postJournal({
      date: now, type: 'SALES', lines: journalLines({ number }, ctx.calc, accounts, customer._id),
      narration: `Sales invoice ${number} — ${ctx.so.number} / ${sh.number}`,
      referenceType: 'SalesInvoice', referenceId: inv._id, referenceNumber: number,
      user: actor, idempotencyKey: `so-invoice:${inv._id}`,
    }, session);
    const done = await SalesInvoice.collection.updateOne({ _id: inv._id, status: 'DRAFT' }, { $set: { status: 'POSTED', journalEntry: journal._id, postedAt: new Date() }, $unset: { postingError: 1 } }, { session });
    if (done.modifiedCount !== 1) throw conflict('Invoice changed before posting completed.');
    const customerUpdate = await adjustCustomerBalance(customer._id, ctx.so.plant, t.grandTotal, { session });
    if (customerUpdate.matchedCount !== 1) throw conflict('Customer account is missing.');
    return journal;
  });

  const { applyAdvances } = await import('./customerReceipts.js');
  const applied = await applyAdvances({ invoiceId: inv._id, actor }).catch((e) => ({ error: e.message }));
  /* The order's invoiced quantity and amount (what the control tower and dashboards read). */
  try { const { reconcileSalesOrder } = await import('./salesOrderLifecycle.js'); await reconcileSalesOrder(ctx.so._id, { actor, trigger: `invoice ${number} posted` }); } catch (err) { console.error(`[invoice] ${number}: order not reconciled:`, err.message); }

  await recordAudit({ action: 'POST', module: 'sales', entityType: 'SalesInvoice', entityId: inv._id, entityNumber: number, actor,
    message: `Tax invoice ${number} posted for shipment ${sh.number} (${ctx.so.number}): ${ctx.chosen.length} line(s), ${ctx.supplyType === 'INTRA' ? 'CGST+SGST' : 'IGST'}, total ${t.grandTotal}${d.vehicleNumber ? `; vehicle ${d.vehicleNumber}` : ''}${d.lrNumber ? `, LR ${d.lrNumber}` : ''}${d.ewayBillNumber ? `, e-way bill ${d.ewayBillNumber}` : ''}.` });
  await recordAudit({ action: 'UPDATE', module: 'dispatch', entityType: 'Shipment', entityId: sh._id, entityNumber: sh.number, actor,
    message: `Tax invoice ${number} posted by Accounts and attached — next: packing, then dispatch clearance` });
  try {
    const { tell } = await import('./o2c/lifecycle.js');
    await tell('dispatch.update', { order: { _id: ctx.so._id, number: ctx.so.number }, title: `${sh.number}: invoice ${number} posted — pack and clear`, body: `Accounts posted tax invoice ${number}. Record the packing and give the dispatch clearance: the delivery challan is issued and the shipment is ready for the gate.`, link: `/dispatch/desk/shipments/${sh._id}` });
  } catch { /* the dispatch desk shows it */ }

  return {
    invoice: { _id: inv._id, number, grandTotal: t.grandTotal, status: 'POSTED' },
    shipment: { _id: sh._id, number: sh.number, status: sh.status, challanNumber: sh.challanNumber || null },
    journalEntry: { _id: journal._id, number: journal.number },
    advancesApplied: applied?.applied || 0,
    ...(applied?.error ? { advanceWarning: `Advances were not applied: ${applied.error}` } : {}),
  };
}

/* -------------------------------------------------------------------------- *
 * Accounts' list: invoices to raise, and posted ones whose transport is still to come
 * -------------------------------------------------------------------------- */

export async function toComplete({ q, limit = 100 } = {}) {
  const n = Math.min(Number(limit) || 100, 300);
  const rx = q ? new RegExp(String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
  const and = (...parts) => ({ $and: parts.filter(Boolean) });
  /* Through the models: a plant sees its own. */
  const invoices = await M('SalesInvoice').find(and({ origin: 'DISPATCH_PLAN', status: { $in: ['DRAFT', 'POSTED'] } }, rx ? { $or: [{ number: rx }, { shipmentNumber: rx }] } : null))
    .select('number status shipment shipmentNumber salesOrder customer createdAt postedAt postingError dispatchDetails grandTotal')
    .populate('customer', 'name').populate('salesOrder', 'number').sort({ createdAt: 1 }).limit(n * 2).lean();
  const ships = invoices.length ? await M('Shipment').find({ _id: { $in: invoices.map((d) => d.shipment) } }).select('number status plannedDate lines.quantity lines.sku lines.name packing.at clearance.at gateOut.at challanNumber').setOptions(SYS).lean() : [];
  const byId = new Map(ships.map((x) => [S(x._id), x]));
  const logistics = await import('./o2c/logistics.js');
  const rows = [];
  for (const i of invoices) {
    const sh = byId.get(S(i.shipment)) || {};
    const forDispatch = missingForDispatch(i.dispatchDetails || {}, { value: i.status === 'POSTED' ? Number(i.grandTotal) || 0 : 0, ewayAtGate: false });
    /* A posted invoice stays on the list while its shipment has not left and something is missing. */
    if (i.status === 'POSTED' && (sh.gateOut?.at || ['COMPLETED', 'CANCELLED'].includes(sh.status) || !forDispatch.length)) continue;
    rows.push({
      _id: i._id, number: i.number, status: i.status, postingError: i.postingError || null, createdAt: i.createdAt,
      /* Waiting on Accounts since: the plan (to raise) or the posting (transport to add). */
      since: (i.status === 'POSTED' ? i.postedAt : i.createdAt) || i.createdAt,
      shipment: { _id: i.shipment, number: i.shipmentNumber, status: sh.status || null, plannedDate: sh.plannedDate || null, packed: Boolean(sh.packing?.at), cleared: Boolean(sh.clearance?.at), challanNumber: sh.challanNumber || null },
      salesOrder: i.salesOrder ? { _id: i.salesOrder._id, number: i.salesOrder.number } : null,
      customer: i.customer?.name || null,
      lines: (sh.lines || []).map((l) => ({ item: l.sku || l.name, quantity: l.quantity })),
      transportMissing: forDispatch, vehicleNumber: i.dispatchDetails?.vehicleNumber || null,
      ewayAtGate: i.status === 'POSTED' && sh._id ? await logistics.controlsApply(sh).catch(() => true) : null,
    });
    if (rows.length >= n) break;
  }
  /* Plans made before this change have no invoice yet: Accounts prepares it from here. */
  const older = await M('Shipment').find(and(
    { status: { $in: PLANNED }, salesOrder: { $ne: null } },
    { $or: [{ salesInvoice: { $exists: false } }, { salesInvoice: null }] },
    rx ? { $or: [{ number: rx }, { salesOrderNumber: rx }] } : null,
  )).select('number status salesOrderNumber salesOrder customer plannedDate lines.quantity lines.sku lines.name createdAt').populate('customer', 'name').sort({ createdAt: 1 }).limit(n).lean();
  return {
    drafts: rows.filter((r) => r.status === 'DRAFT'),
    transportPending: rows.filter((r) => r.status === 'POSTED'),
    withoutInvoice: older.map((x) => ({
      shipment: { _id: x._id, number: x.number, status: x.status, plannedDate: x.plannedDate || null },
      salesOrder: { _id: x.salesOrder, number: x.salesOrderNumber }, customer: x.customer?.name || null,
      lines: (x.lines || []).map((l) => ({ item: l.sku || l.name, quantity: l.quantity })),
    })),
  };
}

/**
 * Transporters used before, most used first, each with the ID (GSTIN / TRANSIN) last typed for it —
 * Accounts picks one and the ID fills itself.
 */
export async function transporterSuggestions({ q, limit = 30 } = {}) {
  const rx = q ? new RegExp(String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
  const rows = await M('SalesInvoice').aggregate([
    { $match: { 'dispatchDetails.transporter': rx || { $type: 'string', $ne: '' }, status: { $in: ['DRAFT', 'POSTED'] } } },
    { $sort: { updatedAt: -1 } },
    { $group: { _id: { $toUpper: { $trim: { input: '$dispatchDetails.transporter' } } }, name: { $first: '$dispatchDetails.transporter' },
      /* Newest first (sorted above): the first ID in the list is the one typed last. */
      gstins: { $push: '$dispatchDetails.transporterGstin' }, uses: { $sum: 1 }, lastAt: { $max: '$updatedAt' } } },
    { $sort: { uses: -1, lastAt: -1 } },
    { $limit: Math.min(Number(limit) || 30, 100) },
  ]);
  return rows.map((r) => ({ name: r.name, gstin: (r.gstins || []).find((g) => g) || null, uses: r.uses }));
}

export default { ensureDraft, cancelForShipment, draftView, saveDraft, postInvoice, toComplete, transporterSuggestions, cleanDetails, missingDetails, missingForInvoice, missingForDispatch, clearanceFacts, transportBody, draftNumber, DETAIL_KEYS, TRANSPORT_KEYS };
