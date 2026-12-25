import mongoose from 'mongoose';
import { groupFacts } from './upgrade13Policy.js';
import { PoLineClosure, SupplierInvoiceMatch } from '../../models/procurementControl.js';

/**
 * Where a purchase order stands, line by line — computed from the documents,
 * never from counters that each screen updates on its own.
 *
 *   ordered        PO line quantity
 *   atGate         declared on gate entries, not yet counted by the store
 *   inQc           counted, waiting for the quality decision
 *   awaitingPost   passed (or no QC needed), GRN not yet posted to stock
 *   accepted       on POSTED GRNs — in stock, and owed to the supplier
 *   rejected       refused by QC — goes back; does NOT reduce what is owed to us
 *   shortClosed    the supplier will not send it; closed with reason and approval
 *   pending        ordered − accepted − shortClosed        (still to come)
 *   receivable     pending − atGate − inQc − awaitingPost  (may still be let in)
 *   billed         on posted vendor bills of this PO (and older invoice matches)
 *   billable       accepted − billed
 *
 * The money with the supplier (finance), from the vendor bills — changed only
 * by accounts: posting a bill, accepting a mismatch, paying it:
 *   billed total   posted bills incl. GST, freight and accepted differences
 *   paid / payable what has been paid on them / what is still owed
 *   in bills not yet posted   entered or approved, not yet in the books
 *   accepted difference       supplier's total vs computed, accepted by accounts
 *
 * The money follows the same lines at the PO rate:
 *   ordered value = accepted value + pending value + short-closed value
 *   GRNI (received, not yet invoiced) = accepted value − billed at PO rate
 *
 * Example — order 10, supplier sends 5, later refuses the rest:
 *   gate entry 5      → atGate 5, receivable 5
 *   counted 5, QC     → inQc 5
 *   QC accepts 5      → awaitingPost 5
 *   GRN posted        → accepted 5, pending 5, receivable 5   (PO: PARTIAL)
 *   short-close 5     → shortClosed 5, pending 0              (PO: SHORT_CLOSED → status CLOSED)
 *   invoice for 5     → billed 5, GRNI 0                      (money matches)
 */

const round = (n, p = 3) => Math.round((Number(n) || 0) * 10 ** p) / 10 ** p;
const money = (n) => round(n, 2);
const S = (v) => String(v?._id || v || '');

export const lineQty = (l) => Number(l.quantity ?? l.qty ?? 0);
export const lineRate = (l) => {
  const rate = Number(l.netRate ?? l.rate ?? l.unitPrice ?? 0);
  const disc = l.netRate != null ? 0 : Number(l.discountPct ?? l.discountPercent ?? 0);
  return round(rate * (1 - disc / 100), 4);
};
export const lineTaxRate = (l) => Number(l.taxRate ?? l.gstRate ?? l.taxPercent ?? 0);
export const tolerancePct = () => Math.min(20, Math.max(0, Number(process.env.PO_RECEIPT_TOLERANCE_PCT) || 0));

const POSTED_BILL = ['POSTED', 'PARTIAL', 'CLOSED', 'COMPLETED'];
const OPEN_BILL = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'];

/** Pure: posted vendor bills as billed quantity / value per PO line (from the bill's GRN links). */
export function billsAsMatches(bills = []) {
  return bills.filter((b) => POSTED_BILL.includes(b.status)).map((b) => ({
    number: b.number, status: 'BILLED', vendorBill: b._id,
    lines: (b.grnLinks || []).map((k) => {
      const bl = (b.lines || []).find((x) => S(x._id) === S(k.billLine));
      const qty = Number(k.quantity || 0);
      const net = bl ? Number(bl.rate || 0) * (1 - Number(bl.discountPct || 0) / 100) : 0;
      return { purchaseOrderLine: k.poLine, qty, value: money(qty * net) };
    }),
  }));
}

/** Pure: the money with the supplier on this PO, from its vendor bills. */
export function billMoney(bills = []) {
  const posted = bills.filter((b) => POSTED_BILL.includes(b.status));
  const open = bills.filter((b) => OPEN_BILL.includes(b.status));
  const sum = (list, f) => money(list.reduce((t, b) => t + Number(f(b) || 0), 0));
  return {
    billedTotal: sum(posted, (b) => b.grandTotal), billedCount: posted.length,
    paid: sum(posted, (b) => b.amountPaid), payable: sum(posted, (b) => b.outstanding),
    notPosted: sum(open, (b) => b.grandTotal), notPostedCount: open.length,
    charges: sum(posted, (b) => Number(b.freight || 0) + Number(b.otherCharges || 0)),
    acceptedDifference: sum(posted, (b) => b.match?.adjustment),
    bills: bills.filter((b) => b.status !== 'CANCELLED').map((b) => ({
      _id: b._id, number: b.number, supplierBillNo: b.supplierBillNo, status: b.status, total: money(b.grandTotal), paid: money(b.amountPaid), outstanding: money(b.outstanding),
      match: b.match?.status || null, acceptedValue: b.match?.acceptedValue || null, adjustment: money(b.match?.adjustment || 0), invoiceTotal: b.invoiceTotal ?? null,
    })),
  };
}

/** Pure: the position from the documents. Tested in test/procurement/. */
export function computePosition({ po, gateEntries = [], grns = [], closures = [], matches = [], bills = [], tolerance = 0 }) {
  /* A vendor bill and an older invoice match for the same invoice count once (the bill). */
  const billIds = new Set(bills.filter((b) => POSTED_BILL.includes(b.status)).map((b) => S(b._id)));
  matches = [...matches.filter((m) => !(m.vendorBill && billIds.has(S(m.vendorBill)))), ...billsAsMatches(bills)];
  const lines = (po.lines || []).map((l) => ({
    _id: l._id,
    item: l.item,
    description: l.description || l.item?.name,
    sku: l.item?.sku,
    uom: l.uom?.code || l.uom || null,
    ordered: lineQty(l),
    rate: lineRate(l),
    taxRate: lineTaxRate(l),
    atGate: 0, inQc: 0, awaitingPost: 0, accepted: 0, rejected: 0, shortClosed: 0, billed: 0,
    billedValue: 0, billedAtPo: 0,
  }));
  const byId = new Map(lines.map((l) => [S(l._id), l]));
  const find = (poLineId, item) => byId.get(S(poLineId)) || (item ? lines.find((l) => S(l.item) === S(item)) : null);

  for (const g of gateEntries) {
    if (['TURNED_AWAY', 'CLOSED'].includes(g.gateStatus)) continue;
    for (const gl of g.lines || []) {
      const l = find(gl.purchaseOrderLine, gl.item);
      if (!l) continue;
      l.atGate += Math.max(0, Number(gl.documentQty || 0) - Number(gl.receivedQty || 0) - Number(gl.discrepancyQty || 0));
    }
  }

  for (const grn of grns) {
    if (grn.status === 'CANCELLED') continue;
    const posted = grn.status === 'POSTED';
    for (const gl of grn.lines || []) {
      const l = find(gl.purchaseOrderLine, gl.item);
      if (!l) continue;
      const received = Number(gl.receivedQty || 0);
      const accepted = Number(gl.acceptedQty ?? received);
      if (posted) {
        l.accepted += accepted;
        l.rejected += Number(gl.rejectedQty || 0);
      } else if (grn.qcStatus === 'PENDING' && gl.inspectionRequired) {
        l.inQc += received;
      } else {
        l.awaitingPost += accepted;
        l.rejected += Number(gl.rejectedQty || 0);
      }
    }
  }

  for (const c of closures) {
    const l = find(c.purchaseOrderLine);
    if (l) l.shortClosed += c.type === 'REOPEN' ? -Number(c.qty) : Number(c.qty);
  }

  for (const m of matches) {
    if (m.status === 'CANCELLED') continue;
    for (const ml of m.lines || []) {
      const l = find(ml.purchaseOrderLine);
      if (!l) continue;
      l.billed += Number(ml.qty || 0);
      l.billedValue += Number(ml.value || 0);
      l.billedAtPo += Number(ml.poValue ?? Number(ml.qty || 0) * l.rate);
    }
  }

  const totals = { ordered: 0, accepted: 0, pending: 0, shortClosed: 0, billedValue: 0, billedAtPo: 0, grni: 0, inProcess: 0, tax: 0 };
  for (const l of lines) {
    for (const k of ['atGate', 'inQc', 'awaitingPost', 'accepted', 'rejected', 'billed', 'billedValue', 'billedAtPo']) l[k] = round(l[k], k.startsWith('billed') && k !== 'billed' ? 2 : 3);
    l.shortClosed = round(Math.max(0, l.shortClosed));
    l.pending = round(Math.max(0, l.ordered - l.accepted - l.shortClosed));
    l.inProcess = round(l.atGate + l.inQc + l.awaitingPost);
    l.receivable = round(Math.max(0, l.pending - l.inProcess));
    l.tolerance = round(l.ordered * tolerance / 100);
    l.overReceived = round(Math.max(0, l.accepted - l.ordered));
    l.billable = round(Math.max(0, l.accepted - l.billed));
    l.status = l.pending === 0 && l.inProcess === 0
      ? (l.shortClosed > 0 ? 'SHORT_CLOSED' : 'RECEIVED')
      : (l.accepted > 0 || l.inProcess > 0 ? 'PARTIAL' : 'OPEN');
    l.values = {
      ordered: money(l.ordered * l.rate),
      accepted: money(l.accepted * l.rate),
      pending: money(l.pending * l.rate),
      shortClosed: money(l.shortClosed * l.rate),
      inProcess: money(l.inProcess * l.rate),
      billed: money(l.billedValue),
      grni: money(l.accepted * l.rate - l.billedAtPo),
    };
    totals.ordered += l.values.ordered;
    totals.accepted += l.values.accepted;
    totals.pending += l.values.pending;
    totals.shortClosed += l.values.shortClosed;
    totals.inProcess += l.values.inProcess;
    totals.billedValue += l.values.billed;
    totals.billedAtPo += l.billedAtPo;
    totals.grni += l.values.grni;
  }
  for (const k of Object.keys(totals)) totals[k] = money(totals[k]);
  totals.priceVariance = money(totals.billedValue - totals.billedAtPo);
  /* ordered = accepted + pending + short-closed, unless more was accepted than ordered */
  totals.balanced = Math.abs(totals.ordered - (totals.accepted + totals.pending + totals.shortClosed)) < 0.01 || lines.some((l) => l.overReceived > 0);

  const allDone = lines.length > 0 && lines.every((l) => l.pending === 0 && l.inProcess === 0);
  const anyShort = lines.some((l) => l.shortClosed > 0);
  const anyMoved = lines.some((l) => l.accepted > 0 || l.inProcess > 0);
  const receiptState = allDone ? (anyShort ? 'SHORT_CLOSED' : 'RECEIVED') : (anyMoved ? 'PARTIAL' : 'OPEN');
  const anyBilled = lines.some((l) => l.billed > 0);
  const billingState = !anyBilled ? 'NOT_BILLED' : (allDone && lines.every((l) => l.billed >= l.accepted) ? 'BILLED' : 'PARTIAL');

  totals.finance = billMoney(bills);
  return { purchaseOrder: po._id, number: po.number, supplier: po.supplier, status: po.status, receiptState, billingState, lines, totals };
}

/* ------------------------------------------------------------------------ *
 * Loading and reconciling
 * ------------------------------------------------------------------------ */

const M = (name) => {
  const m = mongoose.models[name];
  if (!m) throw Object.assign(new Error(`${name} model is not loaded.`), { status: 503, expose: true });
  return m;
};
const notFound = (m) => Object.assign(new Error(m), { status: 404, statusCode: 404, expose: true, code: 'NOT_FOUND' });

/** The PO through the plant-scoped model (another plant's PO is "not found"). */
export async function loadPurchaseOrder(id) {
  if (!mongoose.isValidObjectId(String(id || ''))) throw notFound('Purchase order not found.');
  const po = await M('PurchaseOrder').findById(id).populate('lines.item', 'sku name type category inspectionRequired qcRequired').populate('supplier', 'code name gstin').lean();
  if (!po) throw notFound('Purchase order not found.');
  return po;
}

export async function loadFacts(poId) {
  const [gateEntries, grns, closures, matches, bills] = await Promise.all([
    mongoose.models.GateEntry ? mongoose.models.GateEntry.find({ purchaseOrder: poId }).select('number gateStatus lines entryDate vehicleNumber supplierInvoiceNo grns').lean() : [],
    M('Grn').find({ purchaseOrder: poId }).select('number status qcStatus date lines postedAt').lean(),
    PoLineClosure.find({ purchaseOrder: poId }).sort({ at: 1 }).lean(),
    SupplierInvoiceMatch.find({ purchaseOrder: poId, status: { $ne: 'CANCELLED' } }).select('number status invoiceNo invoiceDate lines invoiceTotal vendorBill').lean(),
    /* grnLinks is outside the bill's schema; a lean read returns it as stored. */
    mongoose.models.VendorBill ? mongoose.models.VendorBill.find({ purchaseOrder: poId, status: { $ne: 'CANCELLED' } })
      .select('number supplierBillNo status lines grnLinks grandTotal amountPaid outstanding freight otherCharges match invoiceTotal date').sort({ date: 1 }).lean() : [],
  ]);
  return { gateEntries, grns, closures, matches, bills };
}

/** Batch only already-authorized PO ids, using the same scoped models and facts. */
export async function loadFactsMany(poIds) {
  if(!poIds.length)return new Map();
  const poId={$in:poIds};
  const [gateEntries, grns, closures, matches, bills] = await Promise.all([
    mongoose.models.GateEntry ? mongoose.models.GateEntry.find({ purchaseOrder: poId }).select('purchaseOrder number gateStatus lines entryDate vehicleNumber supplierInvoiceNo grns').lean() : [],
    M('Grn').find({ purchaseOrder: poId }).select('purchaseOrder number status qcStatus date lines postedAt').lean(),
    PoLineClosure.find({ purchaseOrder: poId }).sort({ at: 1 }).lean(),
    SupplierInvoiceMatch.find({ purchaseOrder: poId, status: { $ne: 'CANCELLED' } }).select('purchaseOrder number status invoiceNo invoiceDate lines invoiceTotal vendorBill').lean(),
    /* grnLinks is outside the bill's schema; a lean read returns it as stored. */
    mongoose.models.VendorBill ? mongoose.models.VendorBill.find({ purchaseOrder: poId, status: { $ne: 'CANCELLED' } })
      .select('purchaseOrder number supplierBillNo status lines grnLinks grandTotal amountPaid outstanding freight otherCharges match invoiceTotal date').sort({ date: 1 }).lean() : [],
  ]);
  return groupFacts(poIds,{gateEntries,grns,closures,matches,bills});
}

export async function positionOf(poId) {
  const po = await loadPurchaseOrder(poId);
  const facts = await loadFacts(po._id);
  const position = computePosition({ po, ...facts, tolerance: tolerancePct() });
  position.checks = await integrityChecks({ po, facts, position });
  return { po, facts, position };
}

/**
 * What a planner must see before anything else on a PO:
 *   inProcess  the GRNs / gate entries holding quantity "at the gate", "in QC"
 *              or "to post" — they block short-closing, and a second GRN for
 *              material already received shows here as an over-receipt;
 *   totals     whether the header's subtotal / tax / grand total equal its lines.
 */
export async function integrityChecks({ po, facts, position }) {
  const { computeTotals } = await import('../../utils/totals.js');
  const clone = JSON.parse(JSON.stringify({ lines: po.lines || [], freight: po.freight || 0, otherCharges: po.otherCharges || 0 }));
  const t = computeTotals(clone);
  const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const totals = {
    header: { subTotal: r2(po.subTotal), taxTotal: r2(po.taxTotal), grandTotal: r2(po.grandTotal) },
    lines: { subTotal: r2(t.subTotal), taxTotal: r2(t.taxTotal), grandTotal: r2(t.grandTotal) },
  };
  totals.ok = ['subTotal', 'taxTotal', 'grandTotal'].every((k) => Math.abs(totals.header[k] - totals.lines[k]) <= 1);
  const room = new Map(position.lines.map((l) => [S(l._id), Math.max(0, l.ordered - l.shortClosed - l.accepted + l.tolerance)]));
  const inProcess = [];
  for (const g of facts.grns || []) {
    if (['POSTED', 'CANCELLED'].includes(g.status)) continue;
    const qty = (g.lines || []).reduce((a, l) => a + Number(l.acceptedQty ?? l.receivedQty ?? 0), 0);
    const over = (g.lines || []).some((l) => {
      const k = S(l.purchaseOrderLine);
      const left = room.get(k) ?? 0;
      room.set(k, left - Number(l.acceptedQty ?? l.receivedQty ?? 0));
      return Number(l.acceptedQty ?? l.receivedQty ?? 0) > left + 1e-6;
    });
    inProcess.push({ kind: 'GRN', _id: g._id, number: g.number, status: g.status, qcStatus: g.qcStatus, qty: Math.round(qty * 1000) / 1000, stage: g.qcStatus === 'PENDING' ? 'IN_QC' : 'TO_POST', overReceipt: over });
  }
  for (const g of facts.gateEntries || []) if (['OPEN', 'AT_GATE', 'RECEIVED'].includes(g.gateStatus)) inProcess.push({ kind: 'GATE', _id: g._id, number: g.number, status: g.gateStatus, stage: 'AT_GATE' });
  return { totals, inProcess, billed: position.billingState !== 'NOT_BILLED' };
}

/**
 * Writes the derived state back onto the PO so every existing list and filter
 * (open orders at the gate, PO list, billing status) agrees with the documents.
 * Through the driver — the PO model may be recompiled; idempotent.
 */
export async function reconcilePurchaseOrder(poId) {
  const PO = M('PurchaseOrder');
  const po = await PO.findById(poId).setOptions({ skipPlantScope: true }).lean();
  if (!po) return null;
  const facts = await Promise.all([
    mongoose.models.GateEntry ? mongoose.models.GateEntry.find({ purchaseOrder: po._id }).setOptions({ skipPlantScope: true }).lean() : [],
    M('Grn').find({ purchaseOrder: po._id }).setOptions({ skipPlantScope: true }).lean(),
    PoLineClosure.find({ purchaseOrder: po._id }).setOptions({ skipPlantScope: true }).lean(),
    SupplierInvoiceMatch.find({ purchaseOrder: po._id, status: { $ne: 'CANCELLED' } }).setOptions({ skipPlantScope: true }).lean(),
    /* Vendor bills too — without them a billed PO would be written back as NOT_BILLED. */
    mongoose.models.VendorBill ? mongoose.models.VendorBill.find({ purchaseOrder: po._id, status: { $ne: 'CANCELLED' } })
      .select('number status lines grnLinks grandTotal amountPaid outstanding match').setOptions({ skipPlantScope: true }).lean() : [],
  ]);
  const p = computePosition({ po, gateEntries: facts[0], grns: facts[1], closures: facts[2], matches: facts[3], bills: facts[4], tolerance: tolerancePct() });

  const $set = {};
  const receiptStatus = p.receiptState === 'RECEIVED' ? 'RECEIVED' : (p.lines.some((l) => l.accepted > 0) ? 'PARTIAL' : 'NOT_RECEIVED');
  if (po.receiptStatus !== receiptStatus) $set.receiptStatus = receiptStatus;
  // Matches reserve quantities for reconciliation but only posted bills are liabilities.
  const billingStatus = computePosition({po,grns:facts[1],closures:facts[2],bills:facts[4],tolerance:tolerancePct()}).billingState;
  if (po.billingStatus !== billingStatus) $set.billingStatus = billingStatus;

  if (!['DRAFT', 'PENDING_APPROVAL', 'REJECTED', 'CANCELLED'].includes(po.status)) {
    const status = p.receiptState === 'RECEIVED' ? 'COMPLETED'
      : p.receiptState === 'SHORT_CLOSED' ? 'CLOSED'
        : (['COMPLETED', 'CLOSED'].includes(po.status) ? 'APPROVED' : po.status); // re-opened
    if (status !== po.status) $set.status = status;
  }
  if (po.procurementState !== p.receiptState) $set.procurementState = p.receiptState;

  /* Line receivedQty follows posted GRNs, so screens computing quantity − receivedQty agree. */
  const arrayFilters = [];
  p.lines.forEach((l, i) => {
    const old = (po.lines || []).find((x) => S(x._id) === S(l._id));
    if (old && Number(old.receivedQty || 0) !== l.accepted) {
      $set[`lines.$[l${i}].receivedQty`] = l.accepted;
      arrayFilters.push({ [`l${i}._id`]: l._id });
    }
  });

  if (Object.keys($set).length) {
    $set.procurementReconciledAt = new Date();
    await PO.collection.updateOne({ _id: po._id }, { $set }, arrayFilters.length ? { arrayFilters } : {});
  }
  return { changed: Object.keys($set).filter((k) => k !== 'procurementReconciledAt'), position: p };
}

export function reconcileLater(poId) {
  if (!poId) return;
  setImmediate(() => reconcilePurchaseOrder(poId).catch((err) => console.error(`[procurement] reconcile ${poId}: ${err.message}`)));
}

export default { computePosition, positionOf, loadFacts, loadPurchaseOrder, reconcilePurchaseOrder, reconcileLater, lineRate, lineQty, lineTaxRate, tolerancePct };
