import { customerFilter, adjustCustomerBalance } from './customerPlant.js';
import mongoose from 'mongoose';
import fgs from './finishedGoods.js';
import { attachInvoice } from './workOrderHandoff.js';
import { postJournal } from './ledgerService.js';
import { nextNumber } from './numberSeries.js';
import { recordAudit } from './audit.js';
import { snapshot as termsSnapshot } from './termsLibrary.js';
import { loadLetterhead } from './companySettings.js';
import { nextDocumentNumber } from './plantNumbering.js';
import { assertPlantAccess } from '../tenancy/plantScope.js';
import { autoReleaseEnabled, explainFgBlock } from './fgAutoRelease.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';

/**
 * The accounts end of a work order: release to finished goods, raise the tax
 * invoice, post it to the ledger, hand it to dispatch.
 *
 * ── What was broken ───────────────────────────────────────────────────────
 *
 * 1. `finishedGoods.releaseToFinishedGoods` existed with no route and no
 *    button, so a work order that passed quality could never leave quarantine,
 *    and `sendToAccounts` refused every time — correctly.
 * 2. `attachInvoice` only *linked* an invoice number typed by hand. Nothing
 *    raised a SalesInvoice from a work order, nothing posted it, so the trial
 *    balance never saw a sale and `dispatchReadiness` never cleared.
 *
 * This service closes both, and nothing else. It does not re-implement the
 * gates it depends on — FG release is finishedGoods.js, the stage machine is
 * workOrderHandoff.js, the ledger is ledgerService.js.
 *
 * ── Models are resolved by name, at call time ─────────────────────────────
 *
 * The sales upgrade recompiles SalesOrder and SalesInvoice at boot. A static
 * import captured before that holds a class whose added fields read back as
 * undefined. `M('SalesInvoice')` always gets the live one.
 *
 * ── Where invoice-from-WO fields live ─────────────────────────────────────
 *
 * PO reference, transport details, GST split and the terms snapshot are stored
 * under `woBilling` on the invoice, written through the collection. Adding
 * them as schema paths after the model is compiled is the silent-discard trap;
 * when salesUpgrade.js next changes, they can be promoted to declared paths
 * there with no data migration, because the shape is already in the documents.
 */

const M = (name) => {
  const m = mongoose.models[name];
  if (!m) throw badRequest(`Model ${name} is not registered — is its module installed?`);
  return m;
};
const optionalModel = (name) => mongoose.models[name] || null;

export const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * HSN on a tax invoice: digits only, 4, 6 or 8 of them (transformers are
 * 8504xxxx). Returns null when valid, otherwise the sentence to show — naming
 * the code so "HSN001" reads as a wrong code, not a missing one.
 */
export function hsnProblem(hsn, what = 'This item') {
  const v = String(hsn || '').trim();
  if (!v) return `${what}: HSN is missing on the order line and the item master.`;
  if (!/^\d{4}(\d{2}){0,2}$/.test(v)) {
    return `${what}: "${v}" is not a valid HSN — use 4, 6 or 8 digits (transformers: 8504…). Correct it on the item master or the order line.`;
  }
  return null;
}

/**
 * The HSN for an invoice line: an explicit override, then the sales-order line, then the item
 * master. The item master (the Product Master and the Item Master are one record) stores HSN as
 * `hsnSac` — the field the product screen writes and shows; `hsnCode`/`hsn` are tolerated in case
 * older data used them. `||` throughout, so a blank at one level falls through to the next rather
 * than stopping at an empty string — which is exactly why HSN set on the product only, after the
 * order line was created blank, used to read as missing.
 */
export function resolveHsn({ payload, soLine, item } = {}) {
  return String(payload?.hsn || soLine?.hsnCode || soLine?.hsnSac || item?.hsnSac || item?.hsnCode || item?.hsn || '').trim();
}

/* -------------------------------------------------------------------------- *
 * GST states
 * -------------------------------------------------------------------------- */

export const GST_STATES = {
  '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand',
  '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim',
  '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya',
  '18': 'Assam', '19': 'West Bengal', '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh',
  '24': 'Gujarat', '26': 'Dadra and Nagar Haveli and Daman and Diu', '27': 'Maharashtra', '28': 'Andhra Pradesh (old)',
  '29': 'Karnataka', '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands', '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh', '97': 'Other Territory',
};

export const validStateCode = (c) => (c && GST_STATES[String(c).padStart(2, '0')] ? String(c).padStart(2, '0') : null);
const stateFromGstin = (g) => validStateCode(g && String(g).slice(0, 2));

/* -------------------------------------------------------------------------- *
 * Party helpers — tolerant of the several address shapes in the repo
 * -------------------------------------------------------------------------- */

function addressOf(src = {}) {
  const a = src.billingAddress || src.address || src.addresses?.find?.((x) => x.isDefault) || src.addresses?.[0] || {};
  if (typeof a === 'string') return { lines: [a], stateCode: null, state: null };
  return {
    lines: [
      [a.line1 || a.street, a.line2].filter(Boolean).join(', '),
      [a.city, a.district, a.state, a.pincode || a.pin].filter(Boolean).join(', '),
    ].filter(Boolean),
    stateCode: validStateCode(a.stateCode),
    state: a.state || null,
  };
}

function shippingOf(src = {}) {
  const a = src.shippingAddress;
  if (!a) return null;
  return addressOf({ address: a });
}

export function invoiceDefaultShipTo(customer) {
  return (shippingOf(customer || {}) || addressOf(customer || {})).lines;
}

export function customerStateCode(customer) {
  return stateFromGstin(customer?.gstin) || validStateCode(customer?.stateCode) || addressOf(customer).stateCode;
}

/**
 * The supplying plant's GST state code — from that plant's document profile,
 * so an invoice from a plant in another state splits tax correctly.
 */
export async function companyStateCode(plant, documentLabel) {
  const lh = await loadLetterhead({ plant, documentLabel });
  const code = stateFromGstin(lh.company.gstin) || validStateCode(lh.company.address?.stateCode);
  if (!code) {
    throw badRequest(
      `${lh.plant?.label ? `Plant ${lh.plant.label}` : 'The company'} has no GST state code. Set the GSTIN or state in ` +
      'Setup › Plant documents — without it the invoice cannot tell CGST/SGST from IGST.',
    );
  }
  return code;
}

/* -------------------------------------------------------------------------- *
 * Tax arithmetic — one function, used for the ledger and the PDF alike
 * -------------------------------------------------------------------------- */

export function computeInvoice(lines, supplyType) {
  const out = lines.map((l, i) => {
    const gross = round2(l.qty * l.rate);
    const taxable = round2(gross * (1 - (Number(l.discountPct) || 0) / 100));
    const tax = round2((taxable * (Number(l.taxRate) || 0)) / 100);
    const cgst = supplyType === 'INTRA' ? round2(tax / 2) : 0;
    const sgst = supplyType === 'INTRA' ? round2(tax - cgst) : 0;
    const igst = supplyType === 'INTER' ? tax : 0;
    return { ...l, sno: i + 1, gross, taxable, tax, cgst, sgst, igst, total: round2(taxable + tax) };
  });

  const sum = (k) => round2(out.reduce((s, l) => s + l[k], 0));
  const taxable = sum('taxable');
  const cgst = sum('cgst');
  const sgst = sum('sgst');
  const igst = sum('igst');
  const taxTotal = round2(cgst + sgst + igst);
  const exact = round2(taxable + taxTotal);
  const grandTotal = Math.round(exact);
  const roundOff = round2(grandTotal - exact);

  const byHsn = new Map();
  for (const l of out) {
    const k = `${l.hsn || '—'}|${l.taxRate}`;
    const h = byHsn.get(k) || { hsn: l.hsn || '—', rate: Number(l.taxRate) || 0, taxable: 0, cgst: 0, sgst: 0, igst: 0, tax: 0 };
    h.taxable = round2(h.taxable + l.taxable);
    h.cgst = round2(h.cgst + l.cgst);
    h.sgst = round2(h.sgst + l.sgst);
    h.igst = round2(h.igst + l.igst);
    h.tax = round2(h.tax + l.tax);
    byHsn.set(k, h);
  }

  return { lines: out, totals: { taxable, cgst, sgst, igst, taxTotal, roundOff, grandTotal }, hsnSummary: [...byHsn.values()] };
}

/* -------------------------------------------------------------------------- *
 * Reading the chain
 * -------------------------------------------------------------------------- */

async function loadWorkOrder(workOrderId) {
  if (!mongoose.isValidObjectId(workOrderId)) throw notFound('Work order not found');
  const wo = await M('WorkOrder').findById(workOrderId).lean();
  if (!wo) throw notFound('Work order not found');
  return wo;
}

async function loadSalesOrder(id) {
  if (!id) return null;
  return M('SalesOrder').findById(id).lean();
}

async function findInvoiceForWorkOrder(woId) {
  return M('SalesInvoice').collection.findOne(
    { 'woBilling.workOrder': new mongoose.Types.ObjectId(String(woId)), status: { $nin: ['CANCELLED', 'VOID'] } },
    { sort: { _id: -1 } },
  );
}

/**
 * The latest transport record against the order — LR number, and the LR date
 * and time exactly as the dispatch desk recorded them.
 *
 * LR date/time is read here and never written by billing. The invoice form
 * shows it read-only; the only transport field accounts may enter is the LR
 * number, and only when dispatch has not already recorded one.
 */
export async function latestTransport(salesOrderId) {
  if (!salesOrderId) return {};
  const models = ['Shipment', 'DeliveryChallan'].map(optionalModel).filter(Boolean);
  for (const Model of models) {
    const d = await Model.findOne({ salesOrder: salesOrderId, status: { $nin: ['CANCELLED'] } }).sort({ createdAt: -1 }).lean();
    if (d) {
      return {
        source: Model.modelName,
        sourceId: d._id,
        sourceNumber: d.number,
        lrNumber: d.lrNumber || d.lrNo || null,
        lrDate: d.lrDateTime || d.lrDate || d.lrAt || null,
        transporter: d.transporter || d.transporterName || null,
        vehicleNumber: d.vehicleNumber || d.vehicleNo || null,
        ewayBillNumber: d.ewayBillNumber || d.eWayBillNo || d.ewayBillNo || null,
      };
    }
  }
  return {};
}

/**
 * Quantity already invoiced against each line of a sales order, across BOTH
 * routes — invoices raised from the order (Sales › Invoices) and from its work
 * orders (Finance › WO billing). One function, so neither route can invoice
 * what the other already has.
 *
 *   SO-raised invoices record exactly which line each quantity was for.
 *   WO-raised invoices are attributed to the order line with the same item.
 *
 * Cancelled and void invoices do not count. `exceptInvoice` leaves one invoice
 * out, so a draft being resumed is not counted against itself.
 */
export async function invoicedBySoLine(so, { exceptInvoice, session } = {}) {
  const lines = so?.lines || [];
  const map = new Map(lines.map((l) => [String(l._id), 0]));
  if (!so?._id) return map;
  const filter = { salesOrder: new mongoose.Types.ObjectId(String(so._id)), status: { $nin: ['CANCELLED', 'VOID'] } };
  if (exceptInvoice) filter._id = { $ne: new mongoose.Types.ObjectId(String(exceptInvoice)) };
  const invoices = await M('SalesInvoice').collection.find(filter, session ? { session } : {}).project({ soBilling: 1, lines: 1 }).toArray();
  for (const inv of invoices) {
    if (inv.soBilling?.lines?.length) {
      for (const l of inv.soBilling.lines) {
        const k = String(l.soLine);
        map.set(k, round2((map.get(k) || 0) + (Number(l.quantity) || 0)));
      }
      continue;
    }
    for (const il of inv.lines || []) {
      const target = lines.find((sl) => String(sl.item?._id || sl.item) === String(il.item));
      if (!target) continue;
      const k = String(target._id);
      map.set(k, round2((map.get(k) || 0) + (Number(il.quantity) || 0)));
    }
  }
  return map;
}

/** The order line a work order is for: by its recorded line id, else by item. Never a guess. */
export function exactSalesLine(so, wo, itemId) {
  const lines = so?.lines || [];
  const lineId = wo?.salesOrderLine || wo?.soLine || wo?.salesOrderLineId || wo?.lineId;
  if (lineId) {
    const byId = lines.find((l) => String(l._id) === String(lineId));
    if (byId) return byId;
  }
  return lines.find((l) => String(l.item?._id || l.item || l.product) === String(itemId)) || null;
}

function salesLineFor(so, itemId) {
  const lines = so?.lines || so?.items || [];
  return lines.find((l) => String(l.item?._id || l.item || l.product) === String(itemId)) || lines[0] || null;
}

/* -------------------------------------------------------------------------- *
 * Workbench — everything the WO billing panel shows, in one call
 * -------------------------------------------------------------------------- */

export async function workbench(workOrderId) {
  const wo = await loadWorkOrder(workOrderId);
  const [so, fg, invoiceRaw, item] = await Promise.all([
    loadSalesOrder(wo.salesOrder),
    fgs.quarantineStatus(wo._id).catch((e) => ({ error: e.message })),
    findInvoiceForWorkOrder(wo._id),
    M('Item').findById(wo.item?._id || wo.item).lean(),
  ]);
  const customerId = so?.customer || wo.customer;
  const customer = customerId ? await M('Customer').findOne(customerFilter(customerId, wo.plant)).lean() : null;
  const transport = await latestTransport(so?._id);
  const soLine = salesLineFor(so, item?._id);

  const stage = wo.productionStage;
  const releasedQty = Number(wo.releasedToFgQty) || 0;
  const invoice = invoiceRaw || (wo.invoice ? await M('SalesInvoice').findById(wo.invoice).lean() : null);

  const blockers = [];
  if (!wo.qcApprovedAt) blockers.push('Quality has not approved this work order.');
  /* With auto-release on, stock still in quarantine is not a blocker — it moves
     into FG the moment the work order is sent to accounts. Only an empty
     quarantine with nothing released is. */
  /* Auto-release finds accepted output in quarantine, the WO's output
     warehouse or FG itself, so anything quality accepted counts as releasable. */
  const autoReleasable = Math.min(Number(fg.acceptedQty) || 0, Number(wo.producedQty) || 0) - releasedQty;
  if (fg.configured && releasedQty === 0 && !(autoReleaseEnabled() && autoReleasable > 0)) {
    blockers.push(explainFgBlock(wo.number, fg));
  }
  if (!['INVOICING', 'CLOSED'].includes(stage)) blockers.push('It has not been sent to accounts.');
  if (!customer) blockers.push('The work order is not linked to a customer through a sales order.');

  const posCode = customerStateCode(customer);
  /* The supplying plant's GST state. If it cannot be read, keep the exact
     reason — it names the plant and the screen that fixes it. */
  let companyProblem = null;
  const companyCode = await companyStateCode(wo.plant, wo.number).catch((err) => { companyProblem = err.message; return null; });

  return {
    workOrder: {
      _id: wo._id, number: wo.number, stage, quantity: wo.quantity, producedQty: wo.producedQty,
      releasedToFgQty: releasedQty, qcApprovedAt: wo.qcApprovedAt, sentToAccountsAt: wo.sentToAccountsAt,
    },
    finishedGoods: fg.error ? { error: fg.error } : {
      configured: Boolean(fg.configured), quarantine: fg.quarantine?.code, store: fg.fg?.code,
      inQuarantine: fg.inQuarantine ?? 0, acceptedQty: fg.acceptedQty ?? 0,
      releasedQty: fg.releasedQty ?? releasedQty, releasableQty: fg.releasableQty ?? 0,
    },
    salesOrder: so ? {
      _id: so._id, number: so.number,
      customerPoNumber: so.customerPoNumber || so.poNumber || so.customerPo?.number || null,
      customerPoDate: so.customerPoDate || so.poDate || so.customerPo?.date || null,
      dispatchDecision: so.dispatchDecision || 'PENDING', dispatchDecisionReason: so.dispatchDecisionReason || null,
    } : null,
    customer: customer ? { _id: customer._id, name: customer.name, gstin: customer.gstin, stateCode: posCode } : null,
    transport,
    invoice: invoice ? {
      _id: invoice._id, number: invoice.number, date: invoice.date, status: invoice.status,
      grandTotal: invoice.grandTotal, journalEntry: invoice.journalEntry,
    } : null,
    draft: {
      quantity: releasedQty,
      rate: Number(soLine?.rate ?? soLine?.unitPrice ?? item?.sellingPrice ?? 0),
      discountPct: Number(soLine?.discountPct ?? 0),
      taxRate: Number(soLine?.taxRate ?? item?.gstRate ?? item?.taxRate ?? 18),
      hsn: resolveHsn({ soLine, item }),
      uom: soLine?.uom || item?.uom || 'NOS',
      description: soLine?.description || item?.name || '',
      placeOfSupplyCode: posCode,
      customerPoNumber: so?.customerPoNumber || so?.poNumber || '',
      customerPoDate: so?.customerPoDate || so?.poDate || null,
      lrNumber: transport.lrNumber || '',
    },
    can: {
      releaseFg: Boolean(fg.configured) && (fg.releasableQty || 0) > 0,
      sendToAccounts: stage === 'QC_PASSED' && (!fg.configured || releasedQty > 0 || (autoReleaseEnabled() && autoReleasable > 0)),
      raiseInvoice: stage === 'INVOICING' && !invoice && releasedQty > 0 && Boolean(customer),
    },
    blockers: invoice ? [] : (companyCode ? blockers : [...blockers, companyProblem || 'The supplying plant has no GSTIN / state code — set it in Setup › Plant documents.']),
    companyStateCode: companyCode,
    states: GST_STATES,
  };
}

/* -------------------------------------------------------------------------- *
 * Finished goods release — the missing route behind the missing button
 * -------------------------------------------------------------------------- */

export async function releaseFinishedGoods(workOrderId, { quantity, batchNo, remarks } = {}, actor) {
  const wo = await loadWorkOrder(workOrderId);
  if (!wo.qcApprovedAt) {
    throw conflict(`${wo.number} has not been approved by quality. Only inspection-accepted output can leave quarantine.`);
  }
  const q = quantity === undefined || quantity === null || quantity === '' ? undefined : Number(quantity);
  if (q !== undefined && !(q > 0)) throw badRequest('Release quantity must be greater than zero.');
  return fgs.releaseToFinishedGoods({ workOrder: wo._id, quantity: q, batchNo, remarks, actor });
}

/* -------------------------------------------------------------------------- *
 * Raise the invoice
 * -------------------------------------------------------------------------- */

export async function resolveAccounts() {
  const Account = M('Account');
  const all = await Account.find({ isActive: { $ne: false } }).select('code name type').lean();
  const byCode = (codes) => all.find((a) => codes.includes(String(a.code)));
  const byName = (types, re) => all.find((a) => types.includes(a.type) && re.test(a.name || ''));

  const receivable = byCode(['1200']) || byName(['ASSET'], /receivable|debtor/i);
  const revenue = byCode(['4000', '4100']) || byName(['INCOME', 'REVENUE'], /sales|revenue/i);
  const outputTax = byCode(['2200', '2100']) || byName(['LIABILITY'], /output|gst|tax payable|duties/i);
  const cgst = byName(['LIABILITY'], /output.*cgst|cgst.*output|^cgst/i);
  const sgst = byName(['LIABILITY'], /output.*[su]gst|[su]gst.*output|^[su]gst/i);
  const igst = byName(['LIABILITY'], /output.*igst|igst.*output|^igst/i);
  const roundOff = byName(['INCOME', 'REVENUE', 'EXPENSE'], /round/i);

  const missing = [!receivable && 'Accounts receivable (1200)', !revenue && 'Sales revenue (INCOME)', !outputTax && 'Output GST (LIABILITY)'].filter(Boolean);
  if (missing.length) {
    throw badRequest(`The chart of accounts is missing: ${missing.join(', ')}. Add them with Finance › Chart of accounts › Standard accounts before invoicing.`);
  }
  return { receivable, revenue, outputTax, cgst, sgst, igst, roundOff };
}

export function journalLines(inv, calc, accounts, customerId) {
  const { totals } = calc;
  const lines = [
    { account: accounts.receivable._id, debit: totals.grandTotal, credit: 0, party: customerId, partyType: 'Customer', narration: `Invoice ${inv.number}` },
    { account: accounts.revenue._id, debit: 0, credit: totals.taxable, narration: 'Sales revenue' },
  ];
  const taxLine = (acc, amount, label) => amount > 0 && lines.push({ account: (acc || accounts.outputTax)._id, debit: 0, credit: amount, narration: label });
  taxLine(accounts.cgst, totals.cgst, 'Output CGST');
  taxLine(accounts.sgst, totals.sgst, 'Output SGST');
  taxLine(accounts.igst, totals.igst, 'Output IGST');
  if (totals.roundOff) {
    const acc = (accounts.roundOff || accounts.revenue)._id;
    lines.push(totals.roundOff > 0
      ? { account: acc, debit: 0, credit: totals.roundOff, narration: 'Round off' }
      : { account: acc, debit: -totals.roundOff, credit: 0, narration: 'Round off' });
  }
  return lines;
}

/**
 * Raises, posts and links the tax invoice for a work order.
 *
 * Safe to retry. Every step checks for its own prior completion — an invoice
 * already created is reused, a journal already posted is found by its
 * idempotency key, a link already made is left alone — because on a
 * standalone mongod there is no transaction to roll a half-finished attempt
 * back, and a retry must finish the job rather than duplicate it.
 */
export async function raiseInvoice(workOrderId, payload = {}, actor) {
  const wo = await loadWorkOrder(workOrderId);

  if (wo.productionStage === 'QC_PASSED') {
    throw conflict(`${wo.number} has not been sent to accounts yet. Release it to finished goods, then use "Send to accounts".`);
  }
  if (wo.productionStage !== 'INVOICING') {
    throw conflict(`${wo.number} is ${String(wo.productionStage || 'unknown').toLowerCase().replace(/_/g, ' ')}. Invoices are raised once it is with accounts.`);
  }

  const released = Number(wo.releasedToFgQty) || 0;
  if (!(released > 0)) {
    throw conflict(`Nothing from ${wo.number} is in the finished goods store. Only released goods can be invoiced.`);
  }

  const SalesInvoice = M('SalesInvoice');
  let existing = await findInvoiceForWorkOrder(wo._id);
  if (existing?.status === 'POSTED' || existing?.journalEntry) {
    if (!wo.invoice) await attachInvoice({ workOrder: wo._id, invoice: existing._id, invoiceNumber: existing.number, actor });
    throw conflict(`${wo.number} is already invoiced on ${existing.number}.`, { invoice: existing._id });
  }
  if (!existing && (wo.invoice || wo.invoiceNumber)) {
    throw conflict(`${wo.number} already has invoice ${wo.invoiceNumber || wo.invoice} attached.`);
  }

  const so = await loadSalesOrder(wo.salesOrder);
  const customerId = so?.customer || wo.customer;
  if (!customerId) throw badRequest(`${wo.number} is not against a sales order with a customer, so there is nobody to bill.`);
  const [customer, item] = await Promise.all([
    M('Customer').findOne(customerFilter(customerId, wo.plant)).lean(),
    M('Item').findById(wo.item?._id || wo.item).lean(),
  ]);
  if (!customer) throw badRequest('The customer on the sales order no longer exists.');

  /* ---- Inputs, validated ---------------------------------------------- */
  const soLine = salesLineFor(so, item?._id);
  const qty = payload.quantity === undefined || payload.quantity === '' ? released : Number(payload.quantity);
  if (!(qty > 0)) throw badRequest('Invoice quantity must be greater than zero.');
  if (qty > released) throw conflict(`Only ${released} of ${wo.number} is in the finished goods store; ${qty} cannot be invoiced.`);

  /* The order caps every route: what Sales › Invoices already billed on this
     line counts here too, so the same unit cannot be invoiced twice. */
  const orderLine = exactSalesLine(so, wo, item?._id);
  if (orderLine) {
    const invoiced = (await invoicedBySoLine(so, { exceptInvoice: existing?._id })).get(String(orderLine._id)) || 0;
    const left = round2((Number(orderLine.quantity) || 0) - invoiced);
    if (qty > left) {
      throw conflict(`${so.number} ordered ${orderLine.quantity} of this item; ${invoiced} already invoiced. At most ${Math.max(0, left)} more can be invoiced.`);
    }
  }

  const rate = Number(payload.rate ?? soLine?.rate ?? soLine?.unitPrice ?? item?.sellingPrice);
  if (!(rate > 0)) throw badRequest('The rate is zero. Enter the selling rate, or set it on the sales order line.');
  const discountPct = Number(payload.discountPct ?? soLine?.discountPct ?? 0);
  if (discountPct < 0 || discountPct >= 100) throw badRequest('Discount must be between 0 and 100 percent.');
  const taxRate = Number(payload.taxRate ?? soLine?.taxRate ?? item?.gstRate ?? 18);
  if (![0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 7.5, 12, 18, 28].includes(taxRate)) {
    throw badRequest(`${taxRate}% is not a GST rate. Use 0, 0.25, 3, 5, 12, 18 or 28.`);
  }
  const hsn = resolveHsn({ payload, soLine, item });
  const hsnError = hsnProblem(hsn, item?.name || wo.number);
  if (hsnError) throw badRequest(hsnError);

  const placeOfSupplyCode = validStateCode(payload.placeOfSupplyCode) || customerStateCode(customer);
  if (!placeOfSupplyCode) {
    throw badRequest('Choose the place of supply (state). The customer has no GSTIN or state code to derive it from.');
  }
  const companyCode = await companyStateCode(wo.plant, wo.number);
  const supplyType = placeOfSupplyCode === companyCode ? 'INTRA' : 'INTER';

  const customerPoNumber = String(payload.customerPoNumber ?? so?.customerPoNumber ?? so?.poNumber ?? '').trim();
  const customerPoDate = payload.customerPoDate || so?.customerPoDate || so?.poDate || null;
  if (!customerPoNumber) throw badRequest("Enter the customer's PO number — it is printed on the invoice and their accounts team matches against it.");
  if (!customerPoDate || Number.isNaN(new Date(customerPoDate).getTime())) throw badRequest('Enter the PO date.');
  if (new Date(customerPoDate) > new Date()) throw badRequest('The PO date is in the future.');

  const transport = await latestTransport(so?._id);
  /* Dispatch owns transport. LR number is accepted from accounts only when
     dispatch has not recorded one; LR date/time is never taken from here. */
  const lrNumber = transport.lrNumber || String(payload.lrNumber || '').trim() || null;

  const terms = await termsSnapshot('SALES_INVOICE', payload.termsTemplate || null);

  const calc = computeInvoice([{
    item: item?._id, sku: item?.sku, description: String(payload.description || soLine?.description || item?.name || wo.number).trim(),
    hsn, qty, uom: soLine?.uom || item?.uom || 'NOS', rate, discountPct, taxRate,
  }], supplyType);

  const soRate = Number(soLine?.rate ?? soLine?.unitPrice);
  const rateNote = soRate && soRate !== rate ? `Rate ${rate} differs from sales order rate ${soRate}.` : null;

  /* ---- Create (or resume) the invoice ---------------------------------- */
  const now = new Date();
  let invoice = existing;
  if (!invoice) {
    /* The plant's own GST series (Setup › Plant documents › Numbering); the
       global series only where the plant has none configured. */
    const number = await nextDocumentNumber('SALES_INVOICE', {
      plant: wo.plant,
      date: now,
      actor,
      fallback: () => nextNumber('SalesInvoice', { date: now }),
      exists: async (n) => Boolean(await SalesInvoice.exists({ number: n })),
    });
    const creditDays = Number(customer.creditDays ?? customer.paymentTermsDays ?? 30) || 30;
    const doc = await SalesInvoice.create({
      number,
      customer: customer._id,
      salesOrder: so?._id,
      date: now,
      dueDate: new Date(now.getTime() + creditDays * 86400000),
      lines: calc.lines.map((l) => ({
        item: l.item, description: l.description, quantity: l.qty, uom: l.uom, rate: l.rate,
        discountPct: l.discountPct, taxRate: l.taxRate, hsnCode: l.hsn, amount: l.total,
      })),
      subTotal: calc.totals.taxable,
      taxTotal: calc.totals.taxTotal,
      roundOff: calc.totals.roundOff,
      grandTotal: calc.totals.grandTotal,
      amountPaid: 0,
      outstanding: calc.totals.grandTotal,
      placeOfSupply: placeOfSupplyCode,
      plant: wo.plant || undefined, // the invoice belongs to the supplying plant, not the clerk's home plant
      status: 'DRAFT',
      remarks: payload.remarks,
      createdBy: actor?._id,
    });
    invoice = doc.toObject();
  }

  /* The billing block and authoritative totals, written through the driver so
     no pre-save hook written for another flow can move them. */
  const woBilling = {
    workOrder: wo._id,
    workOrderNumber: wo.number,
    salesOrderNumber: so?.number || null,
    customerPoNumber,
    customerPoDate: new Date(customerPoDate),
    lrNumber,
    lrDate: transport.lrDate || null, // as recorded by dispatch — never edited here
    transporter: transport.transporter || null,
    vehicleNumber: transport.vehicleNumber || null,
    ewayBillNumber: transport.ewayBillNumber || null,
    transportSource: transport.source ? { model: transport.source, id: transport.sourceId, number: transport.sourceNumber } : null,
    plant: wo.plant || null, // the plant whose header, GSTIN and signatory print on it
    placeOfSupplyCode,
    companyStateCode: companyCode,
    supplyType,
    gst: { cgst: calc.totals.cgst, sgst: calc.totals.sgst, igst: calc.totals.igst },
    taxableValue: calc.totals.taxable,
    hsnSummary: calc.hsnSummary,
    terms,
    rateNote,
    raisedAt: invoice.createdAt || now,
    raisedBy: actor?._id || null,
  };
  await SalesInvoice.collection.updateOne(
    { _id: invoice._id },
    {
      $set: {
        woBilling,
        subTotal: calc.totals.taxable,
        taxTotal: calc.totals.taxTotal,
        roundOff: calc.totals.roundOff,
        grandTotal: calc.totals.grandTotal,
        taxableValue: calc.totals.taxable,
        cgstTotal: calc.totals.cgst,
        sgstTotal: calc.totals.sgst,
        igstTotal: calc.totals.igst,
        placeOfSupply: placeOfSupplyCode,
        plant: wo.plant || null,
      },
    },
  );

  /* ---- Post to the ledger --------------------------------------------- */
  let journal;
  try {
    const accounts = await resolveAccounts();
    journal = await postJournal({
      date: invoice.date || now,
      type: 'SALES',
      lines: journalLines(invoice, calc, accounts, customer._id),
      narration: `Sales invoice ${invoice.number} — ${wo.number}`,
      referenceType: 'SalesInvoice',
      referenceId: invoice._id,
      referenceNumber: invoice.number,
      user: actor,
      idempotencyKey: `wo-invoice:${wo._id}:${invoice._id}`,
    });
  } catch (err) {
    /* Nothing reached the books; leave the draft for the retry to resume, and
       say so, rather than an orphan the next attempt would duplicate. */
    err.message = `${invoice.number} was created as a draft but could not be posted: ${err.message}`;
    throw err;
  }

  await SalesInvoice.collection.updateOne(
    { _id: invoice._id },
    { $set: { status: 'POSTED', journalEntry: journal._id, postedAt: new Date(), outstanding: calc.totals.grandTotal } },
  );
  /* Customer outstanding moves exactly once per invoice, however many retries
     it took to get here: the flag flip is the lock. */
  const claimed = await SalesInvoice.collection.updateOne(
    { _id: invoice._id, woOutstandingApplied: { $ne: true } },
    { $set: { woOutstandingApplied: true } },
  );
  if (claimed.modifiedCount === 1) {
    await adjustCustomerBalance(customer._id, wo.plant, calc.totals.grandTotal);
  }

  await attachInvoice({ workOrder: wo._id, invoice: invoice._id, invoiceNumber: invoice.number, actor });

  await recordAudit({
    action: 'POST', module: 'accounts', entityType: 'SalesInvoice', entityId: invoice._id, entityNumber: invoice.number, actor,
    message: `Tax invoice raised for ${wo.number}: ${qty} × ${rate}, ${supplyType === 'INTRA' ? 'CGST+SGST' : 'IGST'} ${taxRate}%, ` +
      `total ${calc.totals.grandTotal}. PO ${customerPoNumber}${lrNumber ? `, LR ${lrNumber}` : ''}.${rateNote ? ` ${rateNote}` : ''}`,
  });

  return {
    invoice: { _id: invoice._id, number: invoice.number, grandTotal: calc.totals.grandTotal, status: 'POSTED' },
    journalEntry: { _id: journal._id, number: journal.number },
    totals: calc.totals,
  };
}

/* -------------------------------------------------------------------------- *
 * Finance › WO billing — the accounts desk's work list
 * -------------------------------------------------------------------------- */

/**
 * Every work order that is past quality, bucketed by what accounts has to do:
 *
 *   AWAITING_FG   quality passed, nothing in the FG store yet (auto-release will
 *                 move it on "Send to accounts"; shown so accounts can see it coming)
 *   TO_ACCOUNTS   in the FG store, not yet sent to accounts
 *   TO_INVOICE    with accounts, no invoice — the working queue
 *   INVOICED      invoice raised and posted
 *
 * Buckets are derived here, not stored, so the list can never disagree with
 * the work order it describes.
 */
export async function billingQueue({ bucket, search, plant, limit = 200 } = {}) {
  const WorkOrder = M('WorkOrder');
  const filter = { productionStage: { $in: ['QC_PASSED', 'INVOICING', 'CLOSED'] } };
  if (plant && mongoose.isValidObjectId(plant)) filter.plant = plant;
  if (search) {
    const rx = new RegExp(String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.number = rx;
  }

  const wos = await WorkOrder.find(filter)
    .select('number item quantity producedQty productionStage qcApprovedAt sentToAccountsAt releasedToFgQty invoice invoiceNumber invoicedAt salesOrder customer plant updatedAt')
    .populate('plant', 'code name')
    .populate('item', 'sku name')
    .populate({ path: 'salesOrder', select: 'number customer customerPoNumber dispatchDecision', populate: { path: 'customer', select: 'name' } })
    .sort({ updatedAt: -1 })
    .limit(Math.min(Number(limit) || 200, 500))
    .lean();

  const ids = wos.map((w) => w._id);
  const invoices = ids.length
    ? await M('SalesInvoice').collection
      .find({ 'woBilling.workOrder': { $in: ids }, status: { $nin: ['CANCELLED', 'VOID'] } })
      .project({ number: 1, date: 1, createdAt: 1, status: 1, grandTotal: 1, outstanding: 1, 'woBilling.workOrder': 1 })
      .toArray()
    : [];
  const invByWo = new Map(invoices.map((i) => [String(i.woBilling.workOrder), i]));

  const rows = wos.map((w) => {
    const inv = invByWo.get(String(w._id)) || null;
    const released = Number(w.releasedToFgQty) || 0;
    const b = inv || w.invoice || w.invoiceNumber ? 'INVOICED'
      : w.productionStage === 'INVOICING' ? 'TO_INVOICE'
        : released > 0 ? 'TO_ACCOUNTS' : 'AWAITING_FG';
    return {
      _id: w._id,
      number: w.number,
      bucket: b,
      stage: w.productionStage,
      plant: w.plant ? { _id: w.plant._id, code: w.plant.code, name: w.plant.name } : null,
      item: w.item ? { sku: w.item.sku, name: w.item.name } : null,
      quantity: w.quantity,
      releasedToFgQty: released,
      qcApprovedAt: w.qcApprovedAt,
      sentToAccountsAt: w.sentToAccountsAt,
      salesOrder: w.salesOrder ? { _id: w.salesOrder._id, number: w.salesOrder.number, customerPoNumber: w.salesOrder.customerPoNumber, dispatchDecision: w.salesOrder.dispatchDecision } : null,
      customer: w.salesOrder?.customer?.name || null,
      invoice: inv
        ? { _id: inv._id, number: inv.number, date: inv.createdAt || inv.date, status: inv.status, grandTotal: inv.grandTotal, outstanding: inv.outstanding }
        : w.invoiceNumber ? { number: w.invoiceNumber } : null,
    };
  });

  const counts = { AWAITING_FG: 0, TO_ACCOUNTS: 0, TO_INVOICE: 0, INVOICED: 0 };
  let invoicedValue = 0;
  for (const r of rows) {
    counts[r.bucket] += 1;
    if (r.bucket === 'INVOICED') invoicedValue += Number(r.invoice?.grandTotal) || 0;
  }

  return {
    counts,
    invoicedValue: round2(invoicedValue),
    rows: bucket ? rows.filter((r) => r.bucket === bucket) : rows,
  };
}

/* -------------------------------------------------------------------------- *
 * The PDF view — any SalesInvoice, raised from a WO or not
 * -------------------------------------------------------------------------- */

export async function invoiceView(invoiceId) {
  if (!mongoose.isValidObjectId(invoiceId)) throw notFound('Invoice not found');
  const inv = await M('SalesInvoice').collection.findOne({ _id: new mongoose.Types.ObjectId(String(invoiceId)) });
  if (!inv) throw notFound('Invoice not found');
  /* Read through the driver, so the plant scope plugin does not see it. */
  await assertPlantAccess(inv.woBilling?.plant || inv.soBilling?.plant || inv.plant, 'Invoice');

  const [customer, so] = await Promise.all([
    M('Customer').findById(inv.customer).lean(),
    inv.salesOrder ? M('SalesOrder').findById(inv.salesOrder).select('number customerPoNumber customerPoDate poNumber poDate').lean() : null,
  ]);
  /* Raised from a work order (woBilling) or from the sales order (soBilling) — same shape. */
  const b = inv.woBilling || inv.soBilling || {};
  const itemIds = (inv.lines || []).map((l) => l.item).filter(Boolean);
  const items = itemIds.length ? await M('Item').find({ _id: { $in: itemIds } }).select('sku name hsnSac hsnCode hsn uom').lean() : [];
  const itemOf = (id) => items.find((i) => String(i._id) === String(id));
  /* Lines carry the unit as the sales order / item had it — a Uom reference. The print shows its
     code (NOS, MTR), never the reference itself; a unit already stored as text is kept as it is. */
  const isRef = (u) => /^[a-f0-9]{24}$/i.test(String(u || ''));
  const uomRefs = [...new Set((inv.lines || []).map((l) => String(l.uom || itemOf(l.item)?.uom || '')).filter(isRef))];
  const uomCodes = uomRefs.length ? new Map((await M('Uom').find({ _id: { $in: uomRefs } }).select('code').lean()).map((u) => [String(u._id), u.code])) : new Map();
  const uomOf = (l, it) => { const u = l.uom || it?.uom || ''; return isRef(u) ? (uomCodes.get(String(u)) || '') : String(u); };

  const plant = b.plant || inv.plant || null;
  const companyCode = b.companyStateCode || (await companyStateCode(plant, inv.number));
  const posCode = validStateCode(b.placeOfSupplyCode || inv.placeOfSupply) || customerStateCode(customer) || companyCode;
  const supplyType = b.supplyType || (posCode === companyCode ? 'INTRA' : 'INTER');

  /* Recomputed from the stored lines with the same function that posted them;
     for invoices raised here the stored totals are asserted equal below. */
  const calc = computeInvoice((inv.lines || []).map((l) => {
    const it = itemOf(l.item);
    return {
      description: l.description || it?.name || '', sku: it?.sku, hsn: l.hsnCode || it?.hsnSac || it?.hsnCode || it?.hsn || '',
      qty: Number(l.quantity) || 0, uom: uomOf(l, it), rate: Number(l.rate) || 0,
      discountPct: Number(l.discountPct) || 0, taxRate: Number(l.taxRate) || 0,
    };
  }), supplyType);

  if ((b.workOrder || b.salesOrder) && inv.status !== 'DRAFT' && Math.abs(calc.totals.grandTotal - Number(inv.grandTotal)) > 0.5) {
    throw conflict(
      `${inv.number}: the stored total (${inv.grandTotal}) does not match its lines (${calc.totals.grandTotal}). ` +
      'The lines have been edited after posting. Printing refused so the PDF cannot disagree with the ledger.',
    );
  }

  const addr = addressOf(customer || {});
  const ship = shippingOf(customer || {});
  /* The dispatch the invoice goes with (round 107): what Sales entered on the invoice (soBilling),
     and for invoices raised before, what the shipment itself recorded. */
  const shipmentId = b.shipment || inv.shipment || null;
  const sh = shipmentId && mongoose.models.Shipment
    ? await mongoose.models.Shipment.collection.findOne({ _id: new mongoose.Types.ObjectId(String(shipmentId)) }, { projection: {
      number: 1, challanNumber: 1, gatePass: 1, postedAt: 1, dispatchedAt: 1, mode: 1, transporter: 1, vehicleNumber: 1, driverName: 1, driverPhone: 1,
      lrNumber: 1, lrDate: 1, ewayBillNumber: 1, ewayExemptReason: 1, freightCost: 1, packages: 1, packing: 1,
    } })
    : null;
  /* Packing is recorded on the shipment — after the invoice, in the round 108 order — so it is read there. */
  const pk = sh && (sh.packages || []).length
    ? { count: sh.packages.length, weightKg: round2(sh.packages.reduce((t, p) => t + (Number(p.weightKg) || 0), 0)), packingListNo: sh.packing?.packingListNo || null }
    : b.packages || null;
  const party = (a) => ({
    name: customer?.name,
    addressLines: a.lines,
    gstin: customer?.gstin,
    stateCode: customerStateCode(customer) || a.stateCode,
    stateName: GST_STATES[customerStateCode(customer) || a.stateCode] || a.state,
    contact: [customer?.contactPerson, customer?.phone, customer?.email].filter(Boolean).join('  |  '),
  });

  return {
    _id: inv._id,
    plant,
    number: inv.number,
    date: inv.createdAt || inv.date, // date and time the invoice was raised
    status: inv.status,
    workOrderNumber: b.workOrderNumber || null,
    salesOrderNumber: b.salesOrderNumber || so?.number || null,
    customerPoNumber: b.customerPoNumber || so?.customerPoNumber || so?.poNumber || null,
    customerPoDate: b.customerPoDate || so?.customerPoDate || so?.poDate || null,
    lrNumber: b.lrNumber || sh?.lrNumber || null,
    lrDate: b.lrDate || sh?.lrDate || null,
    transporter: b.transporter || sh?.transporter || null,
    vehicleNumber: b.vehicleNumber || sh?.vehicleNumber || null,
    ewayBillNumber: b.ewayBillNumber || sh?.ewayBillNumber || null,
    ewayBillDate: b.ewayBillDate || null,
    ewayExemptReason: b.ewayExemptReason || (b.ewayBillNumber ? null : sh?.ewayExemptReason) || null,
    productSerials: Array.isArray(b.productSerials)?b.productSerials:[],
    shipmentNumber: b.shipmentNumber || sh?.number || null,
    challanNumber: b.challanNumber || sh?.challanNumber || null,
    gatePassNumber: b.gatePassNumber || sh?.gatePass?.number || null,
    dispatchedAt: b.dispatchedAt || sh?.postedAt || sh?.dispatchedAt || null,
    transportMode: b.transportMode || sh?.mode || null,
    transporterGstin: b.transporterGstin || null,
    driverName: b.driverName || sh?.driverName || null,
    driverPhone: b.driverPhone || sh?.driverPhone || null,
    freightCost: b.freightCost ?? (sh?.freightCost || null),
    freightTerms: b.freightTerms || null,
    destination: b.destination || null,
    packages: pk && pk.count ? pk : null,
    placeOfSupply: { code: posCode, name: GST_STATES[posCode] },
    supplyType,
    reverseCharge: false,
    billTo: party(addr),
    shipTo: inv.invoiceShipTo?.siteAddress ? inv.invoiceShipTo : (ship ? party(ship) : null),
    lines: calc.lines,
    totals: calc.totals,
    hsnSummary: calc.hsnSummary,
    terms: b.terms || null,
    remarks: inv.remarks || null,
    /* Advances received before this invoice and adjusted against it (printed as "Less: advance"). */
    advances: await advancesOn(inv._id),
  };
}

async function advancesOn(invoiceId) {
  const rows = await M('CustomerReceipt').find({ 'allocations.invoice': invoiceId, status: 'POSTED' }).select('number date allocations quotationNumber').sort({ date: 1 }).lean();
  return rows.map((r) => {
    const a = (r.allocations || []).find((x) => String(x.invoice) === String(invoiceId) && x.auto && x.appliedAt && !x.reversedAt);
    return a ? { number: r.number, date: r.date, quotationNumber: r.quotationNumber || null, amount: round2(a.amount) } : null;
  }).filter(Boolean);
}

export default {
  workbench, releaseFinishedGoods, raiseInvoice, invoiceView, billingQueue, computeInvoice, GST_STATES,
  invoicedBySoLine, exactSalesLine, latestTransport, journalLines, companyStateCode,
};
