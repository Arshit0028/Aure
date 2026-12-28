import { paise, storedPaise, settlement } from './procurement/paymentAmounts.js';
import {withTransaction} from '../config/db.js';
import {fromMatch,checkLines,verifyAllocation} from './procurement/billSource.js';
import mongoose from 'mongoose';
import { recordAudit } from './audit.js';
import { nextNumber } from './numberSeries.js';
import { splitTotals } from './purchaseTax.js';
import { badRequest, conflict, forbidden, notFound } from '../utils/errors.js';

/**
 * The purchase desk's work after the PO is issued, and Finance's against it:
 *
 *   cancel remaining   a buyer asks to cancel undelivered quantity; a purchase
 *                      approver decides (an approver can cancel directly);
 *   GRN from gate      Purchase receives against the gate entry NUMBER;
 *   vendor bill        built from posted GRNs at the PO's rates and the PO's tax
 *                      snapshot; PO–GRN–invoice matched (quantity, price, tax,
 *                      total); duplicate supplier invoices refused;
 *   post (bill)        refused unless the match holds (or was overridden by an
 *                      accounts approver with a reason); billed quantities are
 *                      claimed on the GRN and PO lines in the same transaction;
 *   payment            allocations checked: same supplier, posted bill, never
 *                      more than its outstanding, never more than the payment;
 *   supplier 360       commitment (open PO value) kept apart from liability
 *                      (unpaid posted bills) and goods received not billed.
 */
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const PRICE_TOL_PCT = () => Math.max(0, Number(process.env.BILL_PRICE_TOLERANCE_PCT ?? 0.5));
const has = (actor, ...keys) => keys.some((k) => actor?.permissionSet?.has?.(k));

/* -------------------------------------------------------------------------- *
 * Cancel undelivered quantity — request and decision
 * -------------------------------------------------------------------------- */

export async function requestCancelRemaining({ poId, lines = [], reason, supplierReference, actor }) {
  const why = String(reason || '').trim();
  if (why.length < 5) throw badRequest('Give the reason the remaining quantity is cancelled (at least 5 characters).');
  const receiving = await import('./procurement/receiving.js');
  const quantities = Object.fromEntries((lines || []).filter((l) => Number(l.qty) > 0).map((l) => [S(l.line), Number(l.qty)]));
  if (!Object.keys(quantities).length) throw badRequest('Enter the quantity to cancel on at least one line.');

  /* An approver cancels at once; anyone else raises a request for one. */
  if (has(actor, 'purchase.approve', 'admin.update')) {
    const out = await receiving.shortClose({ poId, lineIds: Object.keys(quantities), quantities, reason: why, supplierReference, actor });
    return { applied: true, position: out };
  }
  const poDoc = await M('PurchaseOrder').findById(poId).select('number supplier plant status lines').populate('lines.item', 'sku').lean();
  if (!poDoc) throw notFound('Purchase order not found.');
  const reqLines = Object.entries(quantities).map(([lineId, qty]) => {
    const pl = (poDoc.lines || []).find((l) => S(l._id) === lineId);
    if (!pl) throw badRequest('One of the lines is not on this purchase order.');
    const open = r3(Number(pl.quantity || 0) - Number(pl.receivedQty || 0) - Number(pl.cancelledQty || 0));
    if (qty > open + 0.0005) throw badRequest(`${pl.item?.sku || 'A line'}: at most ${open} is still to come.`);
    return { purchaseOrderLine: pl._id, item: pl.item?._id || pl.item, sku: pl.item?.sku, qty: r3(qty), rate: pl.rate };
  });
  const pending = await M('PoCancelRequest').findOne({ purchaseOrder: poDoc._id, status: 'PENDING' }).select('number').lean();
  if (pending) throw conflict(`${pending.number} is already waiting for a decision on this PO.`);
  const doc = await M('PoCancelRequest').create({
    number: await nextNumber('PoCancelRequest'), purchaseOrder: poDoc._id, poNumber: poDoc.number, supplier: poDoc.supplier, plant: poDoc.plant || undefined,
    lines: reqLines, reason: why.slice(0, 500), supplierReference: supplierReference ? String(supplierReference).trim().slice(0, 120) : undefined,
    requestedBy: actor?._id, requestedByName: actor?.name,
  });
  await recordAudit({ action: 'SUBMIT', module: 'purchase', entityType: 'PurchaseOrder', entityId: poDoc._id, entityNumber: poDoc.number, actor,
    message: `${doc.number}: cancel ${reqLines.map((l) => `${l.sku} × ${l.qty}`).join(', ')} requested — ${why}` });
  return { applied: false, request: doc.toObject() };
}

export async function decideCancelRequest({ id, action, comment, actor }) {
  const req = await M('PoCancelRequest').findById(id).lean();
  if (!req) throw notFound('Cancellation request not found.');
  if (req.status !== 'PENDING') throw conflict(`${req.number} is already ${req.status.toLowerCase()}.`);
  if (S(req.requestedBy) === S(actor?._id) && !has(actor, 'admin.update')) throw forbidden('You raised this request — another purchase approver decides it.');
  const a = String(action || '').toUpperCase();
  if (!['APPROVE', 'REJECT'].includes(a)) throw badRequest('Decide with APPROVE or REJECT.');
  if (a === 'REJECT' && String(comment || '').trim().length < 5) throw badRequest('Say why the cancellation is refused.');
  const claim = await M('PoCancelRequest').updateOne({ _id: req._id, status: 'PENDING' }, { $set: {
    status: a === 'APPROVE' ? 'APPROVED' : 'REJECTED', decidedBy: actor?._id, decidedByName: actor?.name, decidedAt: new Date(), decisionComment: String(comment || '').trim().slice(0, 500),
  } });
  if (claim.modifiedCount !== 1) throw conflict(`${req.number} was decided a moment ago.`);
  if (a === 'APPROVE') {
    try {
      const receiving = await import('./procurement/receiving.js');
      await receiving.shortClose({ poId: req.purchaseOrder, lineIds: req.lines.map((l) => S(l.purchaseOrderLine)), quantities: Object.fromEntries(req.lines.map((l) => [S(l.purchaseOrderLine), l.qty])),
        reason: req.reason, supplierReference: req.supplierReference, actor, viaRequest: req.number });
    } catch (err) {
      await M('PoCancelRequest').updateOne({ _id: req._id }, { $set: { status: 'PENDING', decisionComment: `Could not apply: ${err.message}` }, $unset: { decidedBy: 1, decidedAt: 1 } });
      throw err;
    }
  }
  await recordAudit({ action: a, module: 'purchase', entityType: 'PurchaseOrder', entityId: req.purchaseOrder, entityNumber: req.poNumber, actor,
    message: `${req.number} ${a === 'APPROVE' ? 'approved — remaining quantity cancelled' : `rejected — ${comment}`}` });
  return M('PoCancelRequest').findById(req._id).lean();
}

export const cancelRequests = (filter = {}) => M('PoCancelRequest').find(filter).sort({ createdAt: -1 }).limit(200).lean();

/* -------------------------------------------------------------------------- *
 * GRN from the gate entry number
 * -------------------------------------------------------------------------- */

export async function gateEntryForGrn(number) {
  const n = String(number || '').trim();
  if (!n) throw badRequest('Enter the gate entry number.');
  const gate = await M('GateEntry').findOne({ number: new RegExp(`^${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') })
    .populate('lines.item', 'sku name type category inspectionRequired qcRequired iqcRequired').populate('supplier', 'name').populate('purchaseOrder', 'number status').populate('warehouse', 'code name').lean();
  if (!gate) throw notFound(`No gate entry ${n}.`);
  if (!gate.purchaseOrder) throw conflict(`${gate.number} is not against a purchase order.`);
  const [{ needsInspection, computeGateReopenable }, { positionOf }] = await Promise.all([
    import('./procurement/receiving.js'),
    import('./procurement/poPosition.js'),
  ]);
  let position = null;
  try {
    ({ position } = await positionOf(gate.purchaseOrder._id || gate.purchaseOrder));
  } catch { position = null; }
  const reopen = computeGateReopenable(gate, position);
  const reopenByLine = new Map(reopen.lines.map((x) => [S(x._id), x]));
  const poReceivableTotal = position ? r3((position.lines || []).reduce((s, l) => s + Number(l.receivable || 0), 0)) : 0;
  return {
    ...gate,
    reopenableQty: r3(reopen.reopenableQty),
    poReceivableTotal,
    // Include the full PO for context, without prices or synthetic gate line IDs.
    poLines: position?.lines.map(({ _id, sku, description, ordered, accepted, pending, inProcess }) =>
      ({ _id, sku, description, ordered, accepted, pending, inProcess })) || [],
    lines: (gate.lines || []).map((l) => {
      const rInfo = reopenByLine.get(S(l._id));
      const toCount = ['CLOSED', 'TURNED_AWAY'].includes(gate.gateStatus)
        ? 0
        : r3(Math.max(0, Number(l.documentQty || 0) - Number(l.receivedQty || 0) - Number(l.discrepancyQty || 0)));
      return {
        ...l,
        toCount,
        discrepancyQty: r3(Math.max(0, Number(l.discrepancyQty || 0))),
        closedUnreceived: r3(rInfo?.closedUnreceived || 0),
        poReceivable: r3(rInfo?.poReceivable || 0),
        poPending: r3(rInfo?.poPending || 0),
        reopenableQty: r3(rInfo?.reopenableQty || 0),
        inspectionRequired: needsInspection(l.item),
      };
    }),
  };
}

export async function grnFromGateEntry({ gateEntryNumber, warehouse, lines, closeShort = false, actor }) {
  const gate = await gateEntryForGrn(gateEntryNumber);
  const receiving = await import('./procurement/receiving.js');
  return receiving.receiveFromGateEntry({ id: gate._id, warehouse, lines, closeShort, actor });
}

/* -------------------------------------------------------------------------- *
 * Vendor bill — from posted GRNs, matched
 * -------------------------------------------------------------------------- */

/** GRN lines of a PO that are accepted, posted and not yet billed. */
export async function billableReceipts(poId) {
  const grns = await M('Grn').find({ purchaseOrder: poId, status: 'POSTED' }).select('number date lines gateEntryNumber').populate('lines.item', 'sku name').lean();
  return grns.map((g) => ({
    _id: g._id, number: g.number, date: g.date, gateEntryNumber: g.gateEntryNumber,
    lines: (g.lines || []).map((l) => ({
      _id: l._id, item: l.item, purchaseOrderLine: l.purchaseOrderLine, accepted: r3(l.acceptedQty ?? l.receivedQty),
      billed: r3(l.billedQty || 0), billable: r3(Math.max(0, (l.acceptedQty ?? l.receivedQty) - (l.billedQty || 0))),
    })),
  })).filter((g) => g.lines.some((l) => l.billable > 0));
}

/** Bills not yet posted: nothing is claimed on the GRN / PO until posting, so these can still be corrected, accepted or cancelled. */
const OPEN_BILL = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED'];
const normBillNo = (s) => String(s || '').trim();
async function assertNotDuplicate({ supplier, supplierBillNo, exceptId }) {
  const no = normBillNo(supplierBillNo);
  if (!no) throw badRequest("Enter the supplier's invoice number.");
  const rx = new RegExp(`^\\s*${no.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i');
  const dup = await M('VendorBill').findOne({ supplier, supplierBillNo: rx, status: { $nin: ['CANCELLED', 'REJECTED'] }, ...(exceptId ? { _id: { $ne: exceptId } } : {}) }).select('number').lean();
  if (dup) throw conflict(`Supplier invoice ${no} is already booked as ${dup.number}.`, { code: 'DUPLICATE_INVOICE' });
}

/**
 * Builds a DRAFT vendor bill from GRN lines. lines: [{ grn, grnLine, quantity, rate? }]
 * — `rate` is the supplier invoice rate when it differs from the PO (it is then
 * an exception to clear). Tax is the PO line's snapshot, split as on the PO.
 * When `sendToAccounts: true`, automatically forwards to Accounts inbox and triggers
 * best-effort auto-email to the plant's Accounts mailbox (default accounts@nemrgroup.com).
 */
export async function billFromReceipts(input) {
  const bill=await withTransaction(async session=>{
    const source=input.matchId ? await M('SupplierInvoiceMatch').findById(input.matchId).session(session).lean() : null;
    if(input.matchId && !source) throw notFound('Invoice match not found.');
    const request=source ? {...fromMatch(source),actor:input.actor} : input;
    return buildDraft(request,source,session);
  });
  await recordAudit({action:'CREATE',module:'accounts',entityType:'VendorBill',entityId:bill._id,entityNumber:bill.number,actor:input.actor,
    message:'Supplier invoice '+bill.supplierBillNo+' from posted receipts · '+bill.match.status+(Math.abs(Number(bill.match?.priceVariance||0))>0.005?` · rate variance ₹${bill.match.priceVariance}`:'')});
  if (input.sendToAccounts === true) {
    const { handoffBill } = await import('./procurement/accountsHandoff.js');
    const handoff = await handoffBill(bill._id, input.actor, { autoEmail: true });
    const fresh = await M('VendorBill').findById(bill._id).lean();
    return { ...(fresh || bill), handoff };
  }
  return bill;
}

// Search posted receipt quantities directly. PO billingStatus can include unbooked invoice matches.
export async function billableOrders(query=''){
  const term=String(query).trim().slice(0,64);
  const filter={status:{$nin:['DRAFT','CANCELLED','PENDING_APPROVAL','REJECTED']},receiptStatus:{$in:['PARTIAL','RECEIVED']}};
  if(term) filter.number={$regex:term.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),$options:'i'};
  filter.$expr={$anyElementTrue:[{$map:{input:{$ifNull:['$lines',[]]},as:'l',
    in:{$gt:[{$ifNull:['$$l.receivedQty',0]},{$ifNull:['$$l.billedQty',0]}]}}}]};
  return M('PurchaseOrder').find(filter).select('number supplier billingStatus date').sort({date:-1,_id:-1}).limit(100)
    .populate('supplier','name').lean();
}

async function buildDraft({ purchaseOrder, lines = [], supplierBillNo, supplierBillDate, dueDate, invoiceTotal, freight = 0, otherCharges = 0, remarks, varianceReason, actor }, matchSource,session) {
  const po = await M('PurchaseOrder').findById(purchaseOrder).session(session).lean();
  if (!po) throw notFound('Purchase order not found.');
  if(['CANCELLED','REJECTED','PENDING_APPROVAL','DRAFT'].includes(po.status)) throw conflict('Choose an issued PO.');
  if(matchSource?.plant && S(matchSource.plant)!==S(po.plant))throw conflict('Invoice and order plants differ.');
  if(matchSource && S(matchSource.supplier)!==S(po.supplier)) throw conflict('The supplier changed.');
  checkLines(lines);
  if(!matchSource){
    const reserved=await M('SupplierInvoiceMatch').exists({purchaseOrder:po._id,active:true,
      status:{$in:['MATCHED','APPROVED','ON_HOLD']},'lines.allocations.grnLine':{$in:lines.map(l=>l.grnLine)}}).session(session);
    if(reserved) throw conflict('A supplier invoice match reserves these receipts. Create the bill from the match or resolve its hold first.');
  }
  await assertNotDuplicate({ supplier: po.supplier, supplierBillNo });
  if (!lines.length) throw badRequest('Choose the received quantities this invoice is for.');
  const grnIds = [...new Set(lines.map((l) => S(l.grn)))];
  const grns = await M('Grn').find({ _id: { $in: grnIds }, purchaseOrder: po._id }).session(session).lean();
  if (grns.length !== grnIds.length) throw badRequest('Every receipt on the bill must be a GRN of this PO.');
  const built = lines.filter((l) => Number(l.quantity) > 0).map((l) => {
    const g = grns.find((x) => S(x._id) === S(l.grn));
    if (g.status !== 'POSTED') throw conflict(`${g.number} is not posted — only received stock can be billed.`);
    const gl = (g.lines || []).find((x) => S(x._id) === S(l.grnLine));
    if (!gl) throw badRequest(`A line is not on ${g.number}.`);
    const pl = (po.lines || []).find((x) => S(x._id) === S(gl.purchaseOrderLine)) || (po.lines || []).find((x) => S(x.item) === S(gl.item));
    if (!pl) throw badRequest(`${g.number}: a line does not match the PO.`);
    if(matchSource) verifyAllocation(l,gl,pl);
    const billable = r3(Math.max(0, Number(gl.acceptedQty ?? gl.receivedQty ?? 0) - Number(gl.billedQty || 0)));
    if (Number(l.quantity) > billable + 0.0005) throw conflict(`${pl.description || 'A line'}: ${r3(l.quantity)} billed, but only ${billable} accepted and not yet billed on ${g.number}. A bill can never cover more than was received and accepted.`, { code: 'OVER_BILLED' });
    const qty = r3(l.quantity);
    const billRate = l.rate != null && l.rate !== '' ? Number(l.rate) : Number(pl.rate);
    const discountPct = matchSource ? 0 : Number(pl.discountPct || 0);
    const expectedRate = matchSource ? Number(pl.rate) * (1 - Number(pl.discountPct || 0) / 100) : Number(pl.rate);
    const rateVariance = r2((billRate - expectedRate) * (1 - discountPct / 100) * qty);
    return {
      item: gl.item, description: pl.description, quantity: qty, uom: pl.uom,
      rate: billRate, poRate: expectedRate, rateVariance, discountPct,
      taxRate: Number(pl.taxRate || 0), tax: pl.tax, hsnSac: pl.hsnSac, taxSource: pl.taxSource || 'LEGACY', itemTaxRate: pl.itemTaxRate,
      materialRequestLine: pl.materialRequestLine, remarks: `${g.number}${g.gateEntryNumber ? ` / ${g.gateEntryNumber}` : ''}`,
      _grn: g._id, _grnLine: gl._id, _poLine: pl._id,
    };
  });
  const totals = splitTotals(built, po.supplyType || null, { freight, otherCharges });
  if(matchSource){
    // Keep the match's explicit round-off, including zero. Do not round the bill to whole rupees again.
    totals.roundOff=Number(matchSource.roundOff??0);
    totals.grandTotal=r2(totals.subTotal+totals.taxTotal+Number(freight)+Number(otherCharges)+totals.roundOff);
    if(matchSource.computedTotal!=null && Math.abs(totals.grandTotal-matchSource.computedTotal)>0.005)
      throw conflict('Receipt splits changed the matched total. Reconcile the line amounts and GST before creating the bill.');
  }
  const sup = await M('Supplier').findById(po.supplier).select('paymentTermDays').session(session).lean();
  const billDate = supplierBillDate ? new Date(supplierBillDate) : new Date();
  const cleanVarReason = varianceReason ? String(varianceReason).trim().slice(0, 500) : undefined;
  const doc = {
    plant:po.plant, number: await nextNumber('VendorBill',{plant:po.plant}), supplierBillNo: normBillNo(supplierBillNo), supplierBillDate: billDate,
    supplier: po.supplier, purchaseOrder: po._id, grn: grns[0]._id, grns: grns.map((g) => g._id), date: new Date(),
    dueDate: dueDate ? new Date(dueDate) : new Date(billDate.getTime() + Number(sup?.paymentTermDays || po.paymentTermDays || 30) * 864e5),
    sourceMatch:matchSource?._id,
    lines: totals.lines.map(({ _grn, _grnLine, _poLine, ...l }) => ({ ...l, remarks: `${l.remarks} · grnLine:${_grnLine}` })), // eslint-disable-line no-unused-vars
    subTotal: totals.subTotal, discountTotal: totals.discountTotal, taxTotal: totals.taxTotal, roundOff: totals.roundOff, grandTotal: totals.grandTotal,
    freight, otherCharges, supplyType: po.supplyType, supplierStateCode: po.supplierStateCode, deliveryStateCode: po.deliveryStateCode,
    cgstTotal: totals.cgstTotal, sgstTotal: totals.sgstTotal, igstTotal: totals.igstTotal,
    ...(cleanVarReason ? { match: { varianceReason: cleanVarReason } } : {}),
    outstanding: totals.grandTotal, amountPaid: 0, status: 'DRAFT', remarks, createdBy: actor?._id,
  };
  const [bill] = await M('VendorBill').create([doc],{session});
  if(matchSource){
    const linked=await M('SupplierInvoiceMatch').updateOne({_id:matchSource._id,active:true,status:matchSource.status,vendorBill:null},
      {$set:{vendorBill:bill._id,vendorBillNumber:bill.number}},{session});
    if(!linked.modifiedCount) throw conflict('This invoice changed. Refresh the order.');
  }
  /* Remember which GRN line each bill line draws on (for the match and the claim at posting). */
  await M('VendorBill').collection.updateOne({ _id: bill._id }, { $set: { grnLinks: built.map((b, i) => ({ billLine: bill.lines[i]._id, grn: b._grn, grnLine: b._grnLine, poLine: b._poLine, quantity: b.quantity })), invoiceTotal: invoiceTotal != null ? Number(invoiceTotal) : null } },{session});
  await matchBill(bill._id,session);
  return M('VendorBill').findById(bill._id).session(session).lean();
}

/**
 * PO–GRN–invoice match. Per bill line: quantity ≤ accepted − already billed on
 * its GRN line; rate within tolerance of the PO rate; tax rate = PO's; and the
 * supplier's invoice total (when entered) within ₹1 of the computed total.
 */
export async function matchBill(billId, session = null) {
  const bill = await M('VendorBill').findById(billId).session(session).lean();
  if (!bill) throw notFound('Vendor bill not found.');
  /* A posted (or cancelled) bill keeps the match it was posted on: its quantity is now claimed on
     the receipts, so checking it again would report the bill against itself. */
  if (!OPEN_BILL.includes(bill.status)) return { status: bill.match?.status || 'NOT_CHECKED', issues: bill.match?.issues || [], priceVariance: r2(bill.match?.priceVariance || 0) };
  const raw = await M('VendorBill').collection.findOne({ _id: bill._id }, { projection: { grnLinks: 1, invoiceTotal: 1 }, ...(session ? { session } : {}) });
  const links = raw?.grnLinks || [];
  const issues = [];
  let priceVariance = 0;
  if (bill.purchaseOrder && bill.billingMode === 'PO_PAYMENT_TERM') {
    const po = await M('PurchaseOrder').findById(bill.purchaseOrder).session(session).lean();
    if (!po) {
      issues.push({ code: 'PO_MISSING', message: 'Linked purchase order was not found.' });
    } else {
      if (['DRAFT', 'PENDING_APPROVAL', 'REJECTED', 'CANCELLED'].includes(po.status)) {
        issues.push({ code: 'PO_NOT_APPROVED', message: `${po.number} is ${String(po.status).toLowerCase()} — approve the PO before posting.` });
      }
      const otherBills = await M('VendorBill').find({
        purchaseOrder: po._id,
        _id: { $ne: bill._id },
        status: { $nin: ['CANCELLED', 'REJECTED'] },
      }).select('grandTotal').session(session).lean();
      const totalWithThis = r2(otherBills.reduce((s, b) => s + Number(b.grandTotal || 0), 0) + Number(bill.grandTotal || 0));
      if (totalWithThis > r2(po.grandTotal || 0) + 1) {
        issues.push({ code: 'TOTAL', message: `Combined bills on ${po.number} (₹${totalWithThis}) exceed PO grand total ₹${r2(po.grandTotal || 0)}.` });
      }
      priceVariance = r2((bill.lines || []).reduce((s, l) => s + Number(l.rateVariance || 0), 0));
      if (Math.abs(priceVariance) > 0.01) {
        issues.push({ code: 'PRICE', message: `Rate variance of ${priceVariance > 0 ? '+' : ''}₹${priceVariance} vs PO ${po.number}.` });
      }
    }
    if (raw?.invoiceTotal != null && Math.abs(Number(raw.invoiceTotal) - Number(bill.grandTotal)) > 1) {
      issues.push({ code: 'TOTAL', message: `The supplier's invoice total ${raw.invoiceTotal} differs from the computed ${bill.grandTotal}.` });
    }
  } else if (bill.purchaseOrder) {
    const po = await M('PurchaseOrder').findById(bill.purchaseOrder).session(session).lean();
    const grns = await M('Grn').find({ _id: { $in: links.map((l) => l.grn) } }).session(session).lean();
    for (const bl of bill.lines || []) {
      const link = links.find((l) => S(l.billLine) === S(bl._id));
      if (!link) { issues.push({ code: 'NO_RECEIPT', line: bl._id, message: `${bl.description || 'A line'} is not linked to a goods receipt.` }); continue; }
      const g = grns.find((x) => S(x._id) === S(link.grn));
      const gl = (g?.lines || []).find((x) => S(x._id) === S(link.grnLine));
      const billable = r3(Math.max(0, Number(gl?.acceptedQty ?? gl?.receivedQty ?? 0) - Number(gl?.billedQty || 0)));
      if (!g || g.status !== 'POSTED') issues.push({ code: 'GRN_NOT_POSTED', line: bl._id, message: `${g?.number || 'The receipt'} is not posted.` });
      if (bl.quantity > billable + 0.0005) issues.push({ code: 'QTY', line: bl._id, message: `${bl.description || 'Line'}: billed ${bl.quantity}, but only ${billable} accepted and not yet billed on ${g?.number}.` });
      const pl = (po?.lines || []).find((x) => S(x._id) === S(link.poLine));
      if (pl) {
        const expected=bill.sourceMatch ? Number(pl.rate)*(1-Number(pl.discountPct||0)/100) : Number(pl.rate);
        const lineVar = r2((Number(bl.rate) - expected) * (1 - Number(bl.discountPct || 0) / 100) * Number(bl.quantity || 0));
        priceVariance = r2(priceVariance + lineVar);
        const diffPct=expected ? Math.abs(Number(bl.rate)-expected)/expected*100 : Number(bl.rate)===0 ? 0 : 100;
        if (diffPct > PRICE_TOL_PCT() + 1e-9) issues.push({ code: 'PRICE', line: bl._id, message: `${bl.description || 'Line'}: invoice rate ₹${bl.rate} vs PO ₹${expected} (${diffPct.toFixed(2)}% off, variance ${lineVar >= 0 ? '+' : ''}₹${lineVar}; tolerance ${PRICE_TOL_PCT()}%).` });
        if (Number(bl.taxRate) !== Number(pl.taxRate)) issues.push({ code: 'TAX', line: bl._id, message: `${bl.description || 'Line'}: tax ${bl.taxRate}% vs PO ${pl.taxRate}%.` });
      }
    }
    if (raw?.invoiceTotal != null && Math.abs(Number(raw.invoiceTotal) - Number(bill.grandTotal)) > (bill.sourceMatch?0.005:1)) {
      issues.push({ code: 'TOTAL', message: `The supplier's invoice total ${raw.invoiceTotal} differs from the computed ${bill.grandTotal}.` });
    }
  }
  const status = bill.match?.status === 'OVERRIDDEN' && !issues.some(i=>['NO_RECEIPT','QTY','GRN_NOT_POSTED'].includes(i.code)) ? 'OVERRIDDEN' : issues.length ? 'EXCEPTION' : 'MATCHED';
  await M('VendorBill').updateOne({ _id: bill._id }, { $set: { 'match.status': status, 'match.checkedAt': new Date(), 'match.issues': issues, 'match.priceVariance': priceVariance } }, session ? { session } : {});
  return { status, issues, priceVariance };
}

/**
 * Updates supplier invoice rates (rate variance) on an open DRAFT/unposted Vendor Bill
 * without ever altering received GRN quantities. Recomputes GST and bill totals, records
 * per-line and total rate variance, re-runs 3-way match (requiring Finance acceptance),
 * and optionally forwards + auto-emails Accounts (accounts@nemrgroup.com).
 */
export async function updateBillRateVariance({ billId, lines = [], invoiceTotal, freight, otherCharges, varianceReason, sendToAccounts = false, actor }) {
  if (!mongoose.isValidObjectId(S(billId))) throw notFound('Vendor bill not found.');
  const updated = await withTransaction(async (session) => {
    const bill = await M('VendorBill').findById(billId).session(session);
    if (!bill) throw notFound('Vendor bill not found.');
    if (!OPEN_BILL.includes(bill.status)) {
      throw conflict(`${bill.number} is ${String(bill.status).toLowerCase()} — rate variance can only be updated before the bill is posted.`);
    }
    if (bill.sourceMatch) {
      throw conflict(`${bill.number} was created from an invoice match — cancel this draft and amend the match instead.`);
    }
    const raw = await M('VendorBill').collection.findOne({ _id: bill._id }, { projection: { grnLinks: 1, invoiceTotal: 1 }, session });
    const links = raw?.grnLinks || [];
    const po = bill.purchaseOrder ? await M('PurchaseOrder').findById(bill.purchaseOrder).session(session).lean() : null;

    const rateByLine = new Map();
    for (const l of lines || []) {
      const id = S(l.billLine || l._id);
      if (!id) continue;
      const r = Number(l.rate);
      if (!Number.isFinite(r) || r < 0) throw badRequest('Every updated invoice rate must be zero or more.');
      rateByLine.set(id, r);
    }
    if (!rateByLine.size && invoiceTotal === undefined && freight === undefined && otherCharges === undefined && varianceReason === undefined) {
      throw badRequest('Update at least one invoice rate or variance detail.');
    }

    const changes = [];
    for (const bl of bill.lines) {
      const prevRate = Number(bl.rate || 0);
      if (rateByLine.has(S(bl._id))) {
        const nextRate = rateByLine.get(S(bl._id));
        if (nextRate !== prevRate) changes.push(`${bl.description || 'Line'}: ₹${prevRate} → ₹${nextRate}`);
        bl.rate = nextRate;
      }
      const link = links.find((k) => S(k.billLine) === S(bl._id));
      const pl = link && po ? (po.lines || []).find((x) => S(x._id) === S(link.poLine)) : null;
      const poRate = pl ? Number(pl.rate || 0) : (bl.poRate != null ? Number(bl.poRate) : prevRate);
      bl.poRate = poRate;
      bl.rateVariance = r2((Number(bl.rate) - poRate) * (1 - Number(bl.discountPct || 0) / 100) * Number(bl.quantity || 0));
    }

    const nextFreight = freight !== undefined && freight !== '' ? Number(freight) : Number(bill.freight || 0);
    const nextOther = otherCharges !== undefined && otherCharges !== '' ? Number(otherCharges) : Number(bill.otherCharges || 0);
    if (!Number.isFinite(nextFreight) || nextFreight < 0 || !Number.isFinite(nextOther)) {
      throw badRequest('Freight must be zero or more and charges must be valid numbers.');
    }
    const totals = splitTotals(
      bill.lines.map((l) => (typeof l.toObject === 'function' ? l.toObject() : l)),
      bill.supplyType || po?.supplyType || null,
      { freight: nextFreight, otherCharges: nextOther },
    );
    bill.lines.forEach((l, idx) => {
      const c = totals.lines[idx];
      if (!c) return;
      l.taxableValue = c.taxableValue;
      l.taxAmount = c.taxAmount;
      l.cgstAmount = c.cgstAmount;
      l.sgstAmount = c.sgstAmount;
      l.igstAmount = c.igstAmount;
      l.lineTotal = c.lineTotal;
    });
    bill.freight = nextFreight;
    bill.otherCharges = nextOther;
    bill.subTotal = totals.subTotal;
    bill.discountTotal = totals.discountTotal;
    bill.taxTotal = totals.taxTotal;
    bill.cgstTotal = totals.cgstTotal;
    bill.sgstTotal = totals.sgstTotal;
    bill.igstTotal = totals.igstTotal;
    bill.roundOff = totals.roundOff;
    bill.grandTotal = totals.grandTotal;
    bill.outstanding = r2(totals.grandTotal - Number(bill.amountPaid || 0));
    if (invoiceTotal !== undefined) {
      bill.invoiceTotal = invoiceTotal === '' || invoiceTotal === null ? null : Number(invoiceTotal);
    }
    /* Changing rates invalidates any earlier exception override so Finance re-accepts the new rate variance. */
    if (!bill.match) bill.match = {};
    if (bill.match.status === 'OVERRIDDEN') {
      bill.match.status = 'NOT_CHECKED';
      bill.match.overrideReason = undefined;
      bill.match.overrideBy = undefined;
      bill.match.overrideAt = undefined;
      bill.match.acceptedValue = undefined;
      bill.match.computedTotal = undefined;
      bill.match.acceptedTotal = undefined;
      bill.match.adjustment = undefined;
    }
    if (varianceReason !== undefined) {
      bill.match.varianceReason = String(varianceReason || '').trim().slice(0, 500) || undefined;
    }
    await bill.save({ session });
    if (invoiceTotal !== undefined) {
      await M('VendorBill').collection.updateOne(
        { _id: bill._id },
        { $set: { invoiceTotal: invoiceTotal === '' || invoiceTotal === null ? null : Number(invoiceTotal) } },
        { session },
      );
    }
    const matched = await matchBill(bill._id, session);
    await recordAudit({
      action: 'UPDATE',
      module: 'accounts',
      entityType: 'VendorBill',
      entityId: bill._id,
      entityNumber: bill.number,
      actor,
      message: `Updated rate variance (${changes.join('; ') || 'totals/reason updated'}) · total variance ₹${matched.priceVariance}${bill.match?.varianceReason ? ` — ${bill.match.varianceReason}` : ''}`,
    }, session);
    return M('VendorBill').findById(bill._id).session(session).lean();
  });

  if (sendToAccounts === true) {
    const { handoffBill } = await import('./procurement/accountsHandoff.js');
    const handoff = await handoffBill(updated._id, actor, { autoEmail: true, allowResend: true });
    const fresh = await M('VendorBill').findById(updated._id).lean();
    return { ...(fresh || updated), handoff };
  }
  return updated;
}


/**
 * An accounts approver accepts a mismatch, with a reason — never a quantity
 * over what was received. Allowed until the bill is posted (an approved bill
 * with an exception could otherwise never be posted nor corrected).
 *
 * On a total mismatch accounts decides which value the bill carries:
 *   INVOICE   the supplier's printed total — what is owed; the difference to the
 *             computed total is kept as the bill's adjustment (landed cost)
 *   COMPUTED  the PO rates × received quantity (+ tax, freight); the supplier is
 *             asked for a corrected invoice
 * The accepted total is what posts, what is paid, and what the PO shows as invoiced.
 */
export async function overrideMatch({ billId, reason, accept, actor }) {
  if (String(reason || '').trim().length < 10) throw badRequest('Give the reason for accepting the mismatch (at least 10 characters).');
  const current = await M('VendorBill').findById(billId).select('number status').lean();
  if (!current) throw notFound('Vendor bill not found.');
  if (!OPEN_BILL.includes(current.status)) throw conflict(`${current.number} is ${String(current.status).toLowerCase()} — a posted bill is corrected with a debit / credit note.`);
  const m = await matchBill(billId);
  if (m.issues.some((i) => ['QTY', 'NO_RECEIPT', 'GRN_NOT_POSTED'].includes(i.code))) throw conflict('Quantity exceptions cannot be overridden — a bill can never pay for more than was received and accepted.');
  if (m.status === 'MATCHED') throw conflict('This bill matches the order and the receipts — there is nothing to accept.');
  const bill = await M('VendorBill').findById(billId).select('number createdBy status grandTotal amountPaid invoiceTotal match').lean();
  if (!OPEN_BILL.includes(bill.status)) throw conflict(`${bill.number} is ${String(bill.status).toLowerCase()} — a posted bill is corrected with a debit / credit note.`);
  if (S(bill.createdBy) === S(actor?._id) && !has(actor, 'admin.update')) throw forbidden('You entered this bill — another accounts approver accepts its exceptions.');
  const raw = await M('VendorBill').collection.findOne({ _id: bill._id }, { projection: { invoiceTotal: 1 } });
  const invoiceTotal = raw?.invoiceTotal ?? bill.invoiceTotal;
  const totalIssue = m.issues.some((i) => i.code === 'TOTAL');
  const computed = r2(Number(bill.grandTotal) - Number(bill.match?.adjustment || 0));
  const set = { 'match.status': 'OVERRIDDEN', 'match.overrideReason': String(reason).trim().slice(0, 500), 'match.overrideBy': actor?._id, 'match.overrideAt': new Date() };
  let valueNote = '';
  if (totalIssue) {
    if (!['INVOICE', 'COMPUTED'].includes(accept)) throw badRequest(`Choose the value to accept: the supplier's invoice total ₹${r2(invoiceTotal)} or the computed ₹${computed}.`);
    const total = accept === 'INVOICE' ? r2(invoiceTotal) : computed;
    const adjustment = r2(total - computed);
    Object.assign(set, {
      'match.acceptedValue': accept, 'match.computedTotal': computed, 'match.acceptedTotal': total, 'match.adjustment': adjustment,
      grandTotal: total, outstanding: r2(total - Number(bill.amountPaid || 0)),
    });
    valueNote = ` · accepted ${accept === 'INVOICE' ? "the supplier's invoice total" : 'the computed total'} ₹${total} (computed ₹${computed}, adjustment ₹${adjustment})`;
  }
  const res = await M('VendorBill').updateOne({ _id: billId, status: { $in: OPEN_BILL } }, { $set: set });
  if (res.matchedCount !== 1) throw conflict(`${bill.number} was posted or cancelled a moment ago.`);
  await recordAudit({ action: 'OVERRIDE', module: 'accounts', entityType: 'VendorBill', entityId: billId, entityNumber: bill.number, actor, message: `Match exceptions accepted — ${reason}${valueNote}: ${m.issues.map((i) => i.message).join(' ')}` });
  return M('VendorBill').findById(billId).lean();
}

/** Cancels a bill that is not posted (wrong entry, exception not to be cleared). Nothing was claimed, so nothing is released. */
export async function cancelBill({ billId, reason, actor }) {
  if (String(reason || '').trim().length < 5) throw badRequest('Say why this bill is cancelled (at least 5 characters).');
  const bill = await M('VendorBill').findById(billId).select('number status').lean();
  if (!bill) throw notFound('Vendor bill not found.');
  const cancellable = ['DRAFT', 'APPROVED', 'REJECTED'];
  const res = await withTransaction(async session=>{
    const changed=await M('VendorBill').updateOne({ _id: billId, status: { $in: cancellable } }, { $set: { status: 'CANCELLED', cancelledAt: new Date(), cancelReason: String(reason).trim().slice(0, 500) } },{session});
    if(changed.modifiedCount) await M('SupplierInvoiceMatch').updateOne({vendorBill:bill._id,status:{$in:['MATCHED','APPROVED']}},
      {$unset:{vendorBill:1,vendorBillNumber:1}},{session});
    return changed;
  });
  if (res.modifiedCount !== 1) {
    throw conflict(bill.status === 'PENDING_APPROVAL'
      ? `${bill.number} is awaiting approval — reject it in Approvals first.`
      : `${bill.number} is ${String(bill.status).toLowerCase()} — only a bill that is not posted can be cancelled; reverse a posted bill with a debit note.`);
  }
  await recordAudit({ action: 'CANCEL', module: 'accounts', entityType: 'VendorBill', entityId: billId, entityNumber: bill.number, actor, message: `Bill cancelled before posting (was ${String(bill.status).toLowerCase()}) — ${reason}` });
  return M('VendorBill').findById(billId).lean();
}

/** At posting, inside its transaction: re-match, then claim billed quantity on GRN and PO lines. */
export async function claimBilledQty(bill, session, actor) {
  if (!bill.purchaseOrder) return;
  const m = await matchBill(bill._id, session);
  if (!['MATCHED', 'OVERRIDDEN'].includes(m.status)) {
    throw conflict(`PO–GRN–invoice match failed: ${m.issues.map((i) => i.message).join(' ')}`, { code: 'MATCH_EXCEPTION', issues: m.issues });
  }
  if (bill.billingMode === 'PO_PAYMENT_TERM') {
    const po = await M('PurchaseOrder').findById(bill.purchaseOrder).select('grandTotal').session(session).lean();
    const posted = await M('VendorBill').find({
      purchaseOrder: bill.purchaseOrder,
      _id: { $ne: bill._id },
      status: { $in: ['POSTED', 'PARTIAL', 'CLOSED', 'COMPLETED'] },
    }).select('grandTotal').session(session).lean();
    const totalPosted = r2(posted.reduce((s, b) => s + Number(b.grandTotal || 0), 0) + Number(bill.grandTotal || 0));
    const poTotal = r2(po?.grandTotal || 0);
    await M('PurchaseOrder').updateOne(
      { _id: bill.purchaseOrder },
      { $set: { billingStatus: poTotal > 0 && totalPosted >= poTotal - 1 ? 'BILLED' : 'PARTIAL' } },
      { session },
    );
    return;
  }
  const raw = await M('VendorBill').collection.findOne({ _id: bill._id }, { projection: { grnLinks: 1 }, session });
  const receipts=await M('Grn').find({_id:{$in:(raw?.grnLinks||[]).map(l=>l.grn)},purchaseOrder:bill.purchaseOrder,status:'POSTED'}).select('lines').session(session).lean();
  const byId=new Map(receipts.map(g=>[S(g),g]));
  for (const l of raw?.grnLinks || []) {
    const g=byId.get(S(l.grn));
    if(!g) throw conflict('The receipt is no longer posted.');
    const gl = (g?.lines || []).find((x) => S(x._id) === S(l.grnLine));
    const max = r3(Number(gl?.acceptedQty ?? gl?.receivedQty ?? 0) - Number(l.quantity));
    const res = await M('Grn').updateOne({ _id: l.grn, status:'POSTED' }, { $inc: { 'lines.$[g].billedQty': Number(l.quantity) } },
      { session, arrayFilters: [{ 'g._id': l.grnLine, $or:[{'g.billedQty': { $lte: max + 1e-9 }},{'g.billedQty':{$exists:false}}] }] });
    if (res.modifiedCount !== 1) throw conflict('That received quantity was billed on another invoice a moment ago.', { code: 'ALREADY_BILLED' });
    await M('PurchaseOrder').updateOne({ _id: bill.purchaseOrder }, { $inc: { 'lines.$[p].billedQty': Number(l.quantity) } }, { session, arrayFilters: [{ 'p._id': l.poLine }] });
  }
  const po = await M('PurchaseOrder').findById(bill.purchaseOrder).select('lines').session(session).lean();
  const booked=await M('SupplierInvoiceMatch').updateOne({vendorBill:bill._id,active:true,status:{$in:['MATCHED','APPROVED']}},
    {$set:{status:'BOOKED',bookedAt:new Date(),bookedBy:actor?._id}},{session});
  if(bill.sourceMatch && !booked.modifiedCount) throw conflict('The invoice match is no longer linked to this bill.');
  const billed = (po.lines || []).every((l) => Number(l.billedQty || 0) >= Number(l.receivedQty || 0) - 0.0005 && Number(l.receivedQty || 0) >= Number(l.quantity || 0) - Number(l.cancelledQty || 0) - 0.0005);
  const any = (po.lines || []).some((l) => Number(l.billedQty || 0) > 0);
  await M('PurchaseOrder').updateOne({ _id: po._id }, { $set: { billingStatus: billed ? 'BILLED' : any ? 'PARTIAL' : 'NOT_BILLED' } }, { session });
}

/* -------------------------------------------------------------------------- *
 * Supplier payments
 * -------------------------------------------------------------------------- */

/** Checks a payment's allocations against the bills as they stand. */
export async function validatePayment({ supplier, amount, allocations = [], session = null }) {
  const total = paise(amount);
  if (!total) throw badRequest('The amount must be more than zero.');
  if (!Array.isArray(allocations)) throw badRequest('Invalid payment allocations.');
  let sum = 0;
  const list = allocations.map(a => {
    const part = paise(a?.amount, 'Bill allocation');
    if (!part || !S(a.bill)) throw badRequest('Choose a bill and a positive allocation.');
    sum += part;
    if (sum > total) throw badRequest('Allocations are more than the payment.');
    return { bill: S(a.bill), amount: part / 100 };
  });
  if (new Set(list.map(a => a.bill)).size !== list.length) throw badRequest('A bill appears twice in the allocations.');
  const bills = list.length ? await M('VendorBill').find({ _id: { $in: list.map((a) => a.bill) } }).select('number supplier status outstanding amountPaid grandTotal').session(session).lean() : [];
  for (const a of list) {
    const b = bills.find((x) => S(x._id) === a.bill);
    if (!b) throw badRequest('An allocation names a bill that does not exist.');
    if (S(b.supplier) !== S(supplier)) throw badRequest(`${b.number} is another supplier's bill.`);
    if (b.status !== 'POSTED') throw conflict(`${b.number} is ${String(b.status).toLowerCase()} — pay only posted, unpaid bills.`);
    if (paise(a.amount) > storedPaise(b.outstanding)) throw badRequest(`${b.number} has ₹${r2(b.outstanding)} outstanding; ₹${a.amount} was allocated.`);
  }
  return { amount: total / 100, allocations: list, allocated: sum / 100, onAccount: (total - sum) / 100, bills };
}

/** Inside the posting transaction: settle each bill only if it still owes the amount. */
export async function applyPaymentAllocations(pay, session, checked, expected) {
  const { bills, allocations } = checked || await validatePayment({ supplier: pay.supplier, amount: pay.amount, allocations: pay.allocations, session });
  for (const a of allocations) {
    const bill = bills.find(b => S(b._id) === a.bill);
    const next = settlement(bill, a.amount, expected);
    const res = await M('VendorBill').updateOne(
      { _id: a.bill, supplier: pay.supplier, status: 'POSTED', outstanding: bill.outstanding, amountPaid: bill.amountPaid },
      { $set: next }, { session },
    );
    if (res.modifiedCount !== 1) throw conflict('Bill balance changed. Nothing was posted.', { code: 'OUTSTANDING_CHANGED' });
  }
}

/* -------------------------------------------------------------------------- *
 * Supplier 360
 * -------------------------------------------------------------------------- */

export async function supplier360(id) {
  if (!mongoose.isValidObjectId(S(id))) throw notFound('Supplier not found.');
  const sup = await M('Supplier').findById(id).lean();
  if (!sup) throw notFound('Supplier not found.');
  const [items, pos, grns, bills, payments, closures, quotes] = await Promise.all([
    (await import('./supplierItems.js')).supplierItemsOf(id),
    M('PurchaseOrder').find({ supplier: id }).select('number date status receiptStatus billingStatus grandTotal manual materialRequests materialRequest lines.quantity lines.receivedQty lines.cancelledQty lines.billedQty lines.rate lines.taxRate lines.discountPct').sort({ date: -1 }).lean(),
    M('Grn').find({ supplier: id }).select('number date status purchaseOrder gateEntryNumber lines.acceptedQty lines.rejectedQty lines.receivedQty lines.billedQty lines.rate').sort({ date: -1 }).limit(200).lean(),
    M('VendorBill').find({ supplier: id }).select('number supplierBillNo date dueDate status grandTotal amountPaid outstanding purchaseOrder match.status').sort({ date: -1 }).lean(),
    M('SupplierPayment').find({ supplier: id }).select('number date mode referenceNo amount status allocations').sort({ date: -1 }).lean(),
    M('PoLineClosure') ? M('PoLineClosure').find({ supplier: id }).select('poNumber type qty rate reason at byName').sort({ at: -1 }).lean() : [],
    M('SupplierQuotation') ? M('SupplierQuotation').find({ supplier: id }).select('number date status grandTotal rfq').sort({ date: -1 }).limit(50).lean() : [],
  ]);
  const live = pos.filter((p) => !['CANCELLED', 'REJECTED', 'DRAFT'].includes(p.status));
  /* Commitment: what is still to come on issued POs, at PO value incl. tax. */
  const commitment = r2(live.reduce((t, p) => t + (p.lines || []).reduce((u, l) => {
    const open = Math.max(0, Number(l.quantity || 0) - Number(l.receivedQty || 0) - Number(l.cancelledQty || 0));
    return u + open * Number(l.rate || 0) * (1 - Number(l.discountPct || 0) / 100) * (1 + Number(l.taxRate || 0) / 100);
  }, 0), 0));
  /* Received, not yet billed (GRNI), at receipt rate. */
  const grni = r2(grns.filter((g) => g.status === 'POSTED').reduce((t, g) => t + (g.lines || []).reduce((u, l) => u + Math.max(0, Number(l.acceptedQty ?? l.receivedQty ?? 0) - Number(l.billedQty || 0)) * Number(l.rate || 0), 0), 0));
  const postedBills = bills.filter((b) => ['POSTED', 'CLOSED'].includes(b.status));
  const now = Date.now();
  const unpaid = r2(postedBills.reduce((t, b) => t + Number(b.outstanding || 0), 0));
  const overdue = r2(postedBills.filter((b) => b.dueDate && new Date(b.dueDate).getTime() < now).reduce((t, b) => t + Number(b.outstanding || 0), 0));
  const paid = r2(payments.filter((p) => p.status === 'POSTED').reduce((t, p) => t + Number(p.amount || 0), 0));
  const unallocated = r2(payments.filter((p) => p.status === 'POSTED').reduce((t, p) => t + Number(p.amount || 0) - (p.allocations || []).reduce((u, a) => u + Number(a.amount || 0), 0), 0));
  const cancelledValue = r2(closures.reduce((t, c) => t + (c.type === 'REOPEN' ? -1 : 1) * Number(c.qty || 0) * Number(c.rate || 0), 0));
  return {
    supplier: sup,
    position: {
      openPoCommitment: commitment, receivedNotBilled: grni, unpaidBills: unpaid, overdueBills: overdue,
      paymentsMade: paid, advancesUnallocated: unallocated, netPayable: r2(unpaid - unallocated), cancelledValue,
      ledgerOutstanding: r2(sup.outstanding || 0),
    },
    items,
    purchaseOrders: pos.map((p) => ({ _id: p._id, number: p.number, date: p.date, status: p.status, receiptStatus: p.receiptStatus, billingStatus: p.billingStatus, grandTotal: p.grandTotal,
      linked: Boolean(p.materialRequest || (p.materialRequests || []).length), manual: Boolean(p.manual) || !(p.materialRequest || (p.materialRequests || []).length) })),
    receipts: grns.map((g) => ({ _id: g._id, number: g.number, date: g.date, status: g.status, gateEntryNumber: g.gateEntryNumber,
      accepted: r3((g.lines || []).reduce((t, l) => t + Number(l.acceptedQty ?? l.receivedQty ?? 0), 0)), rejected: r3((g.lines || []).reduce((t, l) => t + Number(l.rejectedQty || 0), 0)) })),
    cancellations: closures,
    bills, payments, quotations: quotes,
  };
}

export default { requestCancelRemaining, decideCancelRequest, cancelRequests, gateEntryForGrn, grnFromGateEntry, billableReceipts, billFromReceipts, updateBillRateVariance, matchBill, overrideMatch, cancelBill, claimBilledQty, validatePayment, applyPaymentAllocations, supplier360 };
