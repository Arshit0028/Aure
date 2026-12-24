import { customerFilter, adjustCustomerBalance } from './customerPlant.js';
import mongoose from 'mongoose';
import { invoiceShipToSnapshot } from './invoiceShipTo.js';
import billing, {
  computeInvoice, customerStateCode, validStateCode, companyStateCode, latestTransport,
  journalLines, resolveAccounts, invoicedBySoLine, round2, GST_STATES, hsnProblem, resolveHsn, invoiceDefaultShipTo,
} from './workOrderBilling.js';
import { postJournal } from './ledgerService.js';
import { nextNumber } from './numberSeries.js';
import { nextDocumentNumber } from './plantNumbering.js';
import { snapshot as termsSnapshot } from './termsLibrary.js';
import { recordAudit } from './audit.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';
import { isConfirmed } from './salesOrderLifecycle.js';

/**
 * Sales invoices raised from a sales order.
 *
 * ── Raised by Finance, from a dispatched shipment ──────────────────────────
 *
 * An invoice bills one shipment that has left the plant (Dispatch desk,
 * POSTED or delivered). Its quantities are the shipment's, and the LR number,
 * LR date & time, transporter and vehicle are the ones Dispatch recorded —
 * Finance cannot type different ones. A shipment is billed once: the invoice
 * claims it (Shipment.salesInvoice) and a second invoice for it is refused.
 * Advances Sales recorded against the order are applied to the invoice as soon
 * as it posts (customerReceipts.applyAdvances).
 *
 * ── The order is the source of truth ──────────────────────────────────────
 *
 * Every invoice line points at the sales order line it bills (soBilling.lines
 * [{ soLine, quantity }]). Item, description, rate, discount, GST rate and HSN
 * come from that order line and cannot be edited here — a price change is a
 * sales order amendment, not something typed into an invoice. What the user
 * chooses is how much of each line to bill now.
 *
 *   billed so far = SO-raised + WO-raised invoices on the line  (workOrderBilling.invoicedBySoLine)
 *   can bill now  = ordered − billed so far
 *
 * Both invoicing routes use that one function, so a unit billed from Finance ›
 * WO billing cannot be billed again from here, and vice versa.
 *
 * ── Same machinery as every other invoice ─────────────────────────────────
 *
 * GST split (computeInvoice), supplying plant's state (companyStateCode),
 * plant number series (nextDocumentNumber), journal (journalLines →
 * postJournal), PDF (/api/billing/invoices/:id/pdf). An invoice looks and posts
 * the same whichever route raised it.
 *
 * ── Concurrency ───────────────────────────────────────────────────────────
 *
 * Two clerks billing the last units of a line at the same moment: both pass the
 * first check, both create drafts. After creating, the count is taken again
 * including the new draft; if the line is now over-billed, the draft is
 * withdrawn and the clerk told. Nothing over-billed is ever posted.
 */

const M = (name) => {
  const m = mongoose.models[name];
  if (!m) throw badRequest(`Model ${name} is not registered.`);
  return m;
};

/*
 * Orders that may be invoiced: confirmed by the facts, not by the status field
 * alone — an order released to production is confirmed even where its stored
 * status lagged behind (see salesOrderLifecycle.js).
 */
export async function hasWorkOrder(soId) {
  return Boolean(await mongoose.model('WorkOrder').exists({ salesOrder: soId }).setOptions({ skipPlantScope: true }));
}
export async function invoiceable(so) {
  if (!so || ['CANCELLED', 'REJECTED', 'CLOSED'].includes(so.status)) return false;
  return isConfirmed(so, await hasWorkOrder(so._id));
}

/**
 * A GSTIN that cannot be right: wrong shape, unknown state code, or a check
 * digit that does not match (the GSTN mod-36 checksum). Returns the reason, or
 * null when it is valid or blank (blank = unregistered buyer, a B2C invoice).
 * Exported for tests.
 */
export function gstinProblem(gstin) {
  const g = String(gstin || '').trim().toUpperCase();
  if (!g) return null;
  if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(g)) return `GSTIN ${g} is not in the 15-character format (e.g. 27AAPFU0939F1ZV).`;
  if (!GST_STATES[g.slice(0, 2)]) return `GSTIN ${g} starts with ${g.slice(0, 2)}, which is not a GST state code.`;
  const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    const p = chars.indexOf(g[i]) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(p / 36) + (p % 36);
  }
  const check = chars[(36 - (sum % 36)) % 36];
  if (check !== g[14]) return `GSTIN ${g} fails its check digit (expected ${check} at the end) — it has a typo.`;
  return null;
}

export const lineOf = (so, id) => (so.lines || []).find((l) => String(l._id) === String(id));
export const isRef = (v) => v != null && (typeof v === 'object' ? Boolean(v._bsontype) : /^[a-f0-9]{24}$/i.test(String(v)));

/*
 * Unit of measure as a CODE. Order lines and items store either the code or a
 * reference to the Uom master; a reference printed as-is showed up on the
 * invoice as "1 6aac549b…". References are resolved against the master once.
 */
export async function uomResolver(so, itemOf) {
  const refs = new Set();
  for (const l of so.lines || []) {
    if (isRef(l.uom)) refs.add(String(l.uom));
    const iu = itemOf(l.item)?.uom;
    if (isRef(iu)) refs.add(String(iu));
  }
  const Uom = mongoose.models.Uom || mongoose.models.UOM || mongoose.models.UnitOfMeasure;
  const rows = refs.size && Uom ? await Uom.find({ _id: { $in: [...refs] } }).select('code name').lean() : [];
  const byId = new Map(rows.map((u) => [String(u._id), u.code || u.name]));
  return (v) => {
    if (v == null || v === '') return null;
    if (typeof v === 'object' && !v._bsontype) return v.code || v.name || null;
    return isRef(v) ? byId.get(String(v)) || null : String(v);
  };
}

/**
 * LR / transport typed on the invoice form (only used when dispatch has not
 * recorded it). Number and date go together; the date cannot be in the future
 * or before the order. Exported for the transport update and tests.
 */
export function transportFromPayload(payload = {}, so = {}) {
  const lrNumber = String(payload.lrNumber || '').trim().slice(0, 40) || null;
  const rawDate = payload.lrDate ? new Date(payload.lrDate) : null;
  if (rawDate && Number.isNaN(rawDate.getTime())) throw badRequest('The LR date is not a valid date.');
  if (lrNumber && !rawDate) throw badRequest('Enter the LR date with the LR number — or leave both blank for dispatch to record.');
  if (rawDate && !lrNumber) throw badRequest('Enter the LR number for that LR date — or leave both blank.');
  if (rawDate && rawDate > new Date(Date.now() + 5 * 60000)) throw badRequest('The LR date is in the future.');
  const soDate = so.date || so.createdAt;
  if (rawDate && soDate && rawDate < new Date(new Date(soDate).toISOString().slice(0, 10))) throw badRequest('The LR date is before the sales order.');
  return {
    lrNumber, lrDate: rawDate,
    transporter: String(payload.transporter || '').trim().slice(0, 120) || null,
    vehicleNumber: String(payload.vehicleNumber || '').trim().toUpperCase().replace(/\s+/g, '').slice(0, 20) || null,
  };
}

export const lineFigures = (l, item, uomOf) => ({
  rate: Number(l.rate ?? l.unitPrice ?? 0),
  discountPct: Number(l.discountPercent ?? l.discountPct ?? 0),
  taxRate: Number(l.taxRate ?? item?.gstRate ?? item?.taxRate ?? 18),
  hsn: resolveHsn({ soLine: l, item }),
  uom: uomOf(l.uom) || uomOf(item?.uom) || 'NOS',
  description: l.description || item?.name || '',
});

export async function loadOrder(soId) {
  if (!mongoose.isValidObjectId(soId)) throw notFound('Sales order not found');
  /* Read through the model, so plant scoping applies: a clerk cannot invoice another plant's order. */
  const so = await M('SalesOrder').findById(soId).lean();
  if (!so) throw notFound('Sales order not found');
  return so;
}

export async function itemsFor(so) {
  const ids = (so.lines || []).map((l) => l.item?._id || l.item).filter(Boolean);
  const items = ids.length ? await M('Item').find({ _id: { $in: ids } }).select('sku name hsnSac hsnCode hsn uom gstRate taxRate').lean() : [];
  return (id) => items.find((i) => String(i._id) === String(id?._id || id)) || null;
}

/* -------------------------------------------------------------------------- *
 * Picker and draft
 * -------------------------------------------------------------------------- */

/** Confirmed orders with something left to bill. */
/** The draft a failed attempt left for this order (at most one), whose units are not yet billed.
 *  An invoice generated with a dispatch plan (shipmentInvoice.js) is its shipment's own and never
 *  taken over here. */
async function pendingDraft(so) {
  return M('SalesInvoice').findOne({ salesOrder: so._id, status: 'DRAFT', origin: { $ne: 'DISPATCH_PLAN' } }).sort({ createdAt: -1 }).select('_id number postingError').lean();
}

/** Shipments of this order that have left the plant and are not on a live invoice. */
const BILLABLE_SHIPMENT = ['POSTED', 'COMPLETED'];
export async function uninvoicedShipments(so, { exceptInvoice } = {}) {
  const Shipment = mongoose.models.Shipment;
  if (!Shipment) return [];
  const ships = await Shipment.find({ salesOrder: so._id, status: { $in: BILLABLE_SHIPMENT }, 'lines.0': { $exists: true } })
    .select('number status dispatchedAt lines lrNumber lrDate transporter vehicleNumber ewayBillNumber mode salesInvoice salesInvoiceNumber')
    .sort({ dispatchedAt: 1 }).lean();
  const claimed = ships.map((x) => x.salesInvoice).filter(Boolean);
  const live = claimed.length
    ? new Set((await M('SalesInvoice').find({ _id: { $in: claimed }, status: { $nin: ['CANCELLED', 'VOID'] } }).select('_id').lean()).map((i) => String(i._id)))
    : new Set();
  return ships.filter((x) => !x.salesInvoice || !live.has(String(x.salesInvoice)) || String(x.salesInvoice) === String(exceptInvoice || ''));
}

const transportOfShipment = (sh) => ({
  lrNumber: sh?.lrNumber || null, lrDate: sh?.lrDate || null,
  transporter: sh?.transporter || null, vehicleNumber: sh?.vehicleNumber || null,
  ewayBillNumber: sh?.ewayBillNumber || null, mode: sh?.mode || null,
  source: sh ? { model: 'Shipment', id: sh._id, number: sh.number } : null,
});

export async function invoiceableOrders({ search } = {}) {
  const filter = { status: { $nin: ['CANCELLED', 'REJECTED', 'CLOSED'] } };
  if (search) filter.number = new RegExp(String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const orders = await M('SalesOrder').find(filter).select('number customer status confirmedAt lines grandTotal plant date')
    .populate('customer', 'name').sort({ createdAt: -1 }).limit(100).lean();
  const out = [];
  for (const so of orders) {
    if (!(await invoiceable(so))) continue;
    const ships = await uninvoicedShipments(so, { exceptInvoice: (await pendingDraft(so))?._id });
    if (!ships.length) continue;
    const qty = ships.reduce((a, x) => a + (x.lines || []).reduce((b, l) => b + Number(l.quantity || 0), 0), 0);
    out.push({ _id: so._id, number: so.number, customer: so.customer?.name || null, status: so.status, date: so.date || so.confirmedAt, shipments: ships.length, unbilledQty: round2(qty) });
  }
  return out;
}

/** Everything the "new invoice" form shows for one order. */
export async function invoiceDraft(soId, { shipment: shipmentId } = {}) {
  const so = await loadOrder(soId);
  if (!(await invoiceable(so))) throw conflict(`${so.number} is not confirmed; only confirmed orders can be invoiced.`);
  const [customer, itemOf, billed, transport] = await Promise.all([
    so.customer ? M('Customer').findOne(customerFilter(so.customer, so.plant)).lean() : null,
    itemsFor(so),
    pendingDraft(so).then((d) => invoicedBySoLine(so, { exceptInvoice: d?._id })),
    latestTransport(so._id),
  ]);
  const uomOf = await uomResolver(so, itemOf);
  const companyCode = await companyStateCode(so.plant, so.number).catch(() => null);
  const pos = validStateCode(so.placeOfSupplyCode || so.placeOfSupply) || customerStateCode(customer);
  const ships = await uninvoicedShipments(so, { exceptInvoice: (await pendingDraft(so))?._id });
  const chosen = shipmentId ? ships.find((x) => String(x._id) === String(shipmentId)) : ships.length === 1 ? ships[0] : null;
  if (shipmentId && !chosen) throw conflict('That shipment is not a dispatched, un-invoiced shipment of this order.');
  const shipQty = new Map((chosen?.lines || []).map((l) => [String(l.salesOrderLine), Number(l.quantity || 0)]));

  return {
    salesOrder: {
      _id: so._id, number: so.number, status: so.status, plant: so.plant || null,
      customerPoNumber: so.customerPoNumber || so.poNumber || '', customerPoDate: so.customerPoDate || so.poDate || null,
    },
    customer: customer ? { _id: customer._id, name: customer.name, gstin: customer.gstin || null, gstinError: gstinProblem(customer.gstin) } : null,
    defaultShipTo: invoiceDefaultShipTo(customer),
    shipments: ships.map((x) => ({
      _id: x._id, number: x.number, status: x.status, dispatchedAt: x.dispatchedAt,
      quantity: round2((x.lines || []).reduce((a, l) => a + Number(l.quantity || 0), 0)),
      lines: (x.lines || []).map((l) => ({ salesOrderLine: l.salesOrderLine, sku: l.sku, name: l.name, quantity: l.quantity })),
      ...transportOfShipment(x),
    })),
    shipment: chosen ? { _id: chosen._id, number: chosen.number } : null,
    lines: (so.lines || []).map((l) => {
      const item = itemOf(l.item);
      const f = lineFigures(l, item, uomOf);
      const ordered = Number(l.quantity) || 0;
      const done = billed.get(String(l._id)) || 0;
      return {
        soLine: l._id, item: item ? { _id: item._id, sku: item.sku, name: item.name } : null,
        ...f, ordered, invoiced: done, remaining: round2(Math.max(0, ordered - done)),
        /* What this invoice bills: the chosen shipment's quantity for the line. */
        invoiceNow: chosen ? round2(shipQty.get(String(l._id)) || 0) : 0,
        /* Shown up front, so a wrong HSN is fixed before Raise rather than after. */
        hsnError: hsnProblem(f.hsn, f.description || item?.sku),
      };
    }),
    placeOfSupplyCode: pos,
    companyStateCode: companyCode,
    transport: chosen ? transportOfShipment(chosen) : transport,
    states: GST_STATES,
  };
}

/* -------------------------------------------------------------------------- *
 * Raise and post
 * -------------------------------------------------------------------------- */

/*
 * One invoice at a time per order (services/locks.js). Without it, two clerks
 * raising for the same shipment each created a draft, each saw the other's
 * draft in the over-billing re-check, and both withdrew — burning two numbers
 * and raising nothing. Serialised, the second finds the shipment billed and
 * stops before a number is taken.
 */
export async function raiseFromSalesOrder(soId, payload = {}, actor) {
  const { withLock } = await import('./locks.js');
  return withLock(`invoice:so:${String(soId)}`, () => raiseLocked(soId, payload, actor), {
    waitMs: 20_000, busyMessage: 'Another invoice for this order is being raised — try again in a moment.',
  });
}

async function raiseLocked(soId, payload = {}, actor) {
  const so = await loadOrder(soId);
  if (!(await invoiceable(so))) throw conflict(`${so.number} is not confirmed; only confirmed orders can be invoiced.`);
  if (!so.customer) throw badRequest(`${so.number} has no customer.`);
  const customer = await M('Customer').findOne(customerFilter(so.customer, so.plant)).lean();
  if (!customer) throw badRequest('The customer on this order no longer exists.');
  const invoiceShipTo = invoiceShipToSnapshot(payload, customer, GST_STATES);
  /* ---- The shipment being billed: quantities and transport come from it ---- */
  const pendingFirst = await pendingDraft(so);
  if (!payload.shipment) throw badRequest('Choose the dispatched shipment this invoice is for. Invoices are raised from a shipment Dispatch has posted (its delivery challan issued).');
  const ship = (await uninvoicedShipments(so, { exceptInvoice: pendingFirst?._id })).find((x) => String(x._id) === String(payload.shipment));
  if (!ship) throw conflict('That shipment is not a dispatched, un-invoiced shipment of this order — it may have been invoiced a moment ago.');
  const requested = (ship.lines || []).filter((l) => Number(l.quantity) > 0).map((l) => ({ soLine: l.salesOrderLine, quantity: Number(l.quantity) }));
  if (!requested.length) throw badRequest(`${ship.number} has no quantities to bill.`);
  const gstinError = gstinProblem(customer.gstin);
  if (gstinError) throw badRequest(`${gstinError} Correct it on the customer master before invoicing — a wrong GSTIN puts the buyer's tax credit at risk.`);

  /*
   * One order, one pending invoice. If an earlier attempt for this order was
   * saved but could not be posted, that draft (and its number) is used again —
   * a failed attempt never burns a number or leaves a second invoice behind.
   */
  const pending = pendingFirst;
  const [itemOf, billed] = await Promise.all([itemsFor(so), invoicedBySoLine(so, { exceptInvoice: pending?._id })]);
  const uomOf = await uomResolver(so, itemOf);
  const chosen = requested.map((r) => {
    const l = lineOf(so, r.soLine);
    if (!l) throw badRequest('A line does not belong to this sales order.');
    const item = itemOf(l.item);
    const f = lineFigures(l, item, uomOf);
    const qty = Number(r.quantity);
    const left = round2((Number(l.quantity) || 0) - (billed.get(String(l._id)) || 0));
    if (qty > left) throw conflict(`${f.description || item?.sku}: ordered ${l.quantity}, invoiced ${billed.get(String(l._id)) || 0}. At most ${Math.max(0, left)} more.`);
    if (!(f.rate > 0)) throw badRequest(`${f.description || item?.sku}: the order line has no rate. Amend the sales order.`);
    const hsnError = hsnProblem(f.hsn, f.description || item?.sku);
    if (hsnError) throw badRequest(hsnError);
    /* The unit as a reference: lineFigures' `uom` is the display code ("NOS"),
       and writing that into the ObjectId field failed validation. */
    const uomId = isRef(l.uom) ? l.uom : isRef(item?.uom) ? item.uom : undefined;
    return { soLine: l._id, item: item?._id || l.item, sku: item?.sku, qty, uomId, ...f };
  });

  /* ---- Header ---------------------------------------------------------- */
  const placeOfSupplyCode = validStateCode(payload.placeOfSupplyCode) || validStateCode(so.placeOfSupplyCode || so.placeOfSupply) || customerStateCode(customer);
  if (!placeOfSupplyCode) throw badRequest('Choose the place of supply (state).');
  const companyCode = await companyStateCode(so.plant, so.number);
  const supplyType = placeOfSupplyCode === companyCode ? 'INTRA' : 'INTER';

  const customerPoNumber = String(payload.customerPoNumber ?? so.customerPoNumber ?? so.poNumber ?? '').trim();
  const customerPoDate = payload.customerPoDate || so.customerPoDate || so.poDate || null;
  if (!customerPoNumber) throw badRequest("Enter the customer's PO number.");
  if (!customerPoDate || Number.isNaN(new Date(customerPoDate).getTime())) throw badRequest('Enter the PO date.');
  if (new Date(customerPoDate) > new Date()) throw badRequest('The PO date is in the future.');

  /* Transport is Dispatch's: the shipment's LR, LR date & time, transporter and vehicle. */
  const transport = transportOfShipment(ship);
  const lrNumber = transport.lrNumber;
  const lrDate = transport.lrDate;
  const terms = await termsSnapshot('SALES_INVOICE', payload.termsTemplate || null);

  const calc = computeInvoice(chosen.map((c) => ({
    item: c.item, sku: c.sku, description: c.description, hsn: c.hsn, qty: c.qty, uom: c.uom,
    rate: c.rate, discountPct: c.discountPct, taxRate: c.taxRate,
  })), supplyType);

  /* ---- Check the posting BEFORE a number is taken ----------------------- */
  const accounts = await resolveAccounts();
  {
    const preview = journalLines({ number: 'PREVIEW' }, calc, accounts, customer._id);
    const dr = preview.reduce((t, l) => t + Number(l.debit || 0), 0);
    const cr = preview.reduce((t, l) => t + Number(l.credit || 0), 0);
    if (Math.abs(dr - cr) > 0.01) throw conflict(`The invoice would post unbalanced (debit ${dr.toFixed(2)}, credit ${cr.toFixed(2)}). Nothing was created.`);
  }

  /* ---- Create (or reuse the pending draft) ------------------------------ */
  const SalesInvoice = M('SalesInvoice');
  const now = new Date();
  const number = pending ? pending.number : await nextDocumentNumber('SALES_INVOICE', {
    plant: so.plant, date: now, actor,
    fallback: () => nextNumber('SalesInvoice', { date: now }),
    exists: async (n) => Boolean(await SalesInvoice.exists({ number: n }).setOptions({ skipPlantScope: true })),
  });
  const creditDays = Number(customer.creditDays ?? customer.paymentTermsDays ?? 30) || 30;

  const fields = {
    number,
    customer: customer._id,
    salesOrder: so._id,
    plant: so.plant || undefined,
    date: now,
    dueDate: new Date(now.getTime() + creditDays * 86400000),
    lines: calc.lines.map((l, i) => ({
      item: l.item, description: l.description, quantity: l.qty, uom: chosen[i]?.uomId, rate: l.rate,
      discountPct: l.discountPct, taxRate: l.taxRate, hsnCode: l.hsn, amount: l.total,
    })),
    subTotal: calc.totals.taxable, taxTotal: calc.totals.taxTotal, roundOff: calc.totals.roundOff,
    grandTotal: calc.totals.grandTotal, amountPaid: 0, outstanding: calc.totals.grandTotal,
    placeOfSupply: placeOfSupplyCode, status: 'DRAFT', remarks: payload.remarks, createdBy: actor?._id,
  };
  let doc;
  if (pending) {
    /* Same number, current content — validated by the model, then written. */
    const check = new SalesInvoice(fields);
    await check.validate();
    const { _id: ignoredId, createdBy, ...rest } = check.toObject(); // eslint-disable-line no-unused-vars
    await SalesInvoice.collection.updateOne({ _id: pending._id }, { $set: { ...rest, updatedBy: actor?._id || null }, $unset: { postingError: 1 } });
    doc = { _id: pending._id };
  } else {
    doc = await SalesInvoice.create(fields);
  }

  /* Claim the shipment for this invoice — one invoice per shipment, even when two clerks raise at once. */
  const claimable = [{ salesInvoice: { $exists: false } }, { salesInvoice: null }, { salesInvoice: doc._id }];
  if (ship.salesInvoice) claimable.push({ salesInvoice: ship.salesInvoice });
  const claim = await M('Shipment').collection.updateOne({ _id: ship._id, $or: claimable }, { $set: { salesInvoice: doc._id, salesInvoiceNumber: number } });
  if (!claim.matchedCount) {
    await SalesInvoice.collection.updateOne({ _id: doc._id }, { $set: { status: 'CANCELLED', cancelReason: `Withdrawn: ${ship.number} was invoiced by someone else a moment ago` } });
    throw conflict(`${ship.number} was invoiced by someone else a moment ago. Reload.`);
  }

  const soBilling = {
    salesOrder: so._id, salesOrderNumber: so.number, plant: so.plant || null,
    shipment: ship._id, shipmentNumber: ship.number, dispatchedAt: ship.dispatchedAt || null, transportMode: ship.mode || null,
    lines: chosen.map((c) => ({ soLine: c.soLine, quantity: c.qty })),
    customerPoNumber, customerPoDate: new Date(customerPoDate),
    lrNumber: lrNumber || null, lrDate: lrDate || null, transporter: transport.transporter || null,
    vehicleNumber: transport.vehicleNumber || null, ewayBillNumber: transport.ewayBillNumber || null,
    placeOfSupplyCode, companyStateCode: companyCode, supplyType,
    gst: { cgst: calc.totals.cgst, sgst: calc.totals.sgst, igst: calc.totals.igst },
    taxableValue: calc.totals.taxable, hsnSummary: calc.hsnSummary, terms,
    buyerGstin: String(customer.gstin || '').trim().toUpperCase() || null, invoiceType: customer.gstin ? 'B2B' : 'B2C',
    raisedAt: now, raisedBy: actor?._id || null,
  };
  await SalesInvoice.collection.updateOne({ _id: doc._id }, {
    $set: {
      soBilling, invoiceShipTo, plant: so.plant || null,
      subTotal: calc.totals.taxable, taxTotal: calc.totals.taxTotal, roundOff: calc.totals.roundOff,
      grandTotal: calc.totals.grandTotal, taxableValue: calc.totals.taxable,
      cgstTotal: calc.totals.cgst, sgstTotal: calc.totals.sgst, igstTotal: calc.totals.igst,
    },
  });

  /* ---- Re-check after creating: a concurrent invoice may have taken the units ---- */
  const after = await invoicedBySoLine(so);
  const over = chosen.find((c) => (after.get(String(c.soLine)) || 0) > (Number(lineOf(so, c.soLine).quantity) || 0) + 1e-9);
  if (over) {
    await SalesInvoice.collection.updateOne({ _id: doc._id }, { $set: { status: 'CANCELLED', cancelReason: 'Withdrawn: concurrent invoice billed the same units' } });
    await M('Shipment').collection.updateOne({ _id: ship._id, salesInvoice: doc._id }, { $unset: { salesInvoice: 1, salesInvoiceNumber: 1 } });
    throw conflict('Another invoice billed some of these units a moment ago. Reload the order and try again.');
  }

  /* ---- Post ------------------------------------------------------------ */
  let journal;
  try {
    journal = await postJournal({
      date: now, type: 'SALES',
      lines: journalLines({ number }, calc, accounts, customer._id),
      narration: `Sales invoice ${number} — ${so.number}`,
      referenceType: 'SalesInvoice', referenceId: doc._id, referenceNumber: number,
      user: actor, idempotencyKey: `so-invoice:${doc._id}`,
    });
  } catch (err) {
    /* Kept as a DRAFT with the reason — the next attempt for this order reuses it and its number. */
    await SalesInvoice.collection.updateOne({ _id: doc._id }, { $set: { status: 'DRAFT', postingError: err.message } });
    err.message = `${number} is saved as a draft but could not be posted: ${err.message}. Fix that and raise the invoice for ${so.number} again — it will post as ${number}, not under a new number.`;
    throw err;
  }

  await SalesInvoice.collection.updateOne({ _id: doc._id }, { $set: { status: 'POSTED', journalEntry: journal._id, postedAt: new Date() } });
  await adjustCustomerBalance(customer._id, so.plant, calc.totals.grandTotal);

  /* Advances Sales recorded against this order settle the invoice straight away. */
  const { applyAdvances } = await import('./customerReceipts.js');
  const applied = await applyAdvances({ invoiceId: doc._id, actor }).catch((e) => ({ error: e.message }));

  await recordAudit({
    action: 'POST', module: 'accounts', entityType: 'SalesInvoice', entityId: doc._id, entityNumber: number, actor,
    message: `Tax invoice ${number} raised against ${so.number} / ${ship.number}: ${chosen.length} line(s), ${supplyType === 'INTRA' ? 'CGST+SGST' : 'IGST'}, total ${calc.totals.grandTotal}. PO ${customerPoNumber}.`,
  });

  return {
    invoice: { _id: doc._id, number, grandTotal: calc.totals.grandTotal, status: 'POSTED' },
    journalEntry: { _id: journal._id, number: journal.number },
    shipment: { _id: ship._id, number: ship.number },
    advancesApplied: applied?.applied || 0,
    ...(applied?.error ? { advanceWarning: `Advances were not applied: ${applied.error}` } : {}),
  };
}

/* -------------------------------------------------------------------------- *
 * List
 * -------------------------------------------------------------------------- */

export async function listInvoices({ page = 1, limit = 25, search, status, salesOrder } = {}) {
  const p = Math.max(1, Number(page) || 1);
  const l = Math.min(100, Math.max(1, Number(limit) || 25));
  const filter = {};
  if (status) filter.status = String(status).toUpperCase();
  if (salesOrder && mongoose.isValidObjectId(salesOrder)) filter.salesOrder = salesOrder;
  if (search) filter.number = new RegExp(String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

  /* Through the model: plant scoping applies — a plant sees its own invoices only. */
  const SalesInvoice = M('SalesInvoice');
  const [rows, total] = await Promise.all([
    SalesInvoice.find(filter).select('number date createdAt dueDate customer salesOrder status grandTotal amountPaid outstanding plant origin shipment shipmentNumber soBilling.shipmentNumber soBilling.lrNumber soBilling.buyerGstin')
      .populate('customer', 'name gstin').populate('salesOrder', 'number').sort({ createdAt: -1 }).skip((p - 1) * l).limit(l).lean(),
    SalesInvoice.countDocuments(filter),
  ]);
  const plants = mongoose.models.Plant
    ? await mongoose.models.Plant.find({ _id: { $in: rows.map((r) => r.plant).filter(Boolean) } }).select('code').setOptions({ skipPlantScope: true }).lean()
    : [];
  return {
    rows: rows.map((r) => ({
      _id: r._id, number: r.number, date: r.createdAt || r.date, status: r.status,
      customer: r.customer?.name || null, salesOrder: r.salesOrder ? { _id: r.salesOrder._id, number: r.salesOrder.number } : null,
      plant: plants.find((x) => String(x._id) === String(r.plant))?.code || null,
      grandTotal: r.grandTotal, received: round2(r.amountPaid || 0), outstanding: round2(r.outstanding ?? r.grandTotal),
      paymentStatus: paymentStatus(r), dueDate: r.dueDate || null,
      shipmentNumber: r.soBilling?.shipmentNumber || r.shipmentNumber || null, lrNumber: r.soBilling?.lrNumber || null, gstin: r.soBilling?.buyerGstin || (r.status === 'DRAFT' ? r.customer?.gstin || null : null),
      origin: r.origin || null, shipmentId: r.shipment || null, draft: r.status === 'DRAFT' && /^DRAFT-/.test(String(r.number || '')),
    })),
    page: p, limit: l, total,
  };
}

/** Paid / partly paid / unpaid / overdue, from the amounts (status keeps the posting state). */
export function paymentStatus(inv, now = new Date()) {
  if (['CANCELLED', 'VOID'].includes(inv.status)) return 'CANCELLED';
  if (inv.status === 'DRAFT') return 'DRAFT';
  const out = Number(inv.outstanding ?? inv.grandTotal ?? 0);
  if (out <= 0.004) return 'PAID';
  const overdue = inv.dueDate && new Date(inv.dueDate) < now;
  if (Number(inv.amountPaid || 0) > 0.004) return overdue ? 'PARTIAL_OVERDUE' : 'PARTIAL';
  return overdue ? 'OVERDUE' : 'UNPAID';
}

/** The invoice as printed, plus every receipt that settled it and the balance. */
export async function invoiceView(id) {
  const v = await billing.invoiceView(id);
  const inv = await M('SalesInvoice').findById(id).select('grandTotal amountPaid outstanding dueDate status salesOrder soBilling.shipment soBilling.shipmentNumber').lean();
  const receipts = await M('CustomerReceipt').find({ 'allocations.invoice': id, status: { $ne: 'CANCELLED' } })
    .select('number date mode referenceNo amount status salesOrder allocations quotationNumber').lean();
  const mine = (r) => (r.allocations || []).find((x) => String(x.invoice) === String(id) && !x.reversedAt);
  /* Advances received before the invoice and set against it when it posted. */
  const advanceAdjusted = round2(receipts.filter((r) => r.status === 'POSTED').reduce((t, r) => {
    const a = mine(r);
    return t + (a?.auto && a.appliedAt ? Number(a.amount || 0) : 0);
  }, 0));
  return {
    ...v,
    salesOrder: inv?.salesOrder ? { _id: inv.salesOrder, number: v.salesOrderNumber } : null,
    shipment: inv?.soBilling?.shipment ? { _id: inv.soBilling.shipment, number: inv.soBilling.shipmentNumber } : null,
    payment: {
      total: round2(inv?.grandTotal || 0), received: round2(inv?.amountPaid || 0), balance: round2(inv?.outstanding ?? inv?.grandTotal ?? 0),
      status: inv ? paymentStatus(inv) : null, dueDate: inv?.dueDate || null,
      advanceAdjusted, netPayable: round2(Number(inv?.grandTotal || 0) - advanceAdjusted),
      receipts: receipts.map((r) => {
        const a = mine(r);
        return { _id: r._id, number: r.number, date: r.date, mode: r.mode, referenceNo: r.referenceNo, status: r.status, advance: Boolean(a?.auto), quotationNumber: r.quotationNumber || null, amount: round2(a?.amount || 0), applied: Boolean(a?.appliedAt) };
      }),
    },
  };
}

export default { invoiceableOrders, invoiceDraft, raiseFromSalesOrder, listInvoices, invoiceView, uninvoicedShipments, gstinProblem, paymentStatus };
