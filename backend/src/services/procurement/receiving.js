import mongoose from 'mongoose';
import { sumReceiptLines } from './upgrade13Policy.js';
import { PoLineClosure, IncomingInspection } from '../../models/procurementControl.js';
import {
  positionOf, computePosition, loadFacts, loadFactsMany, lineRate, tolerancePct, reconcilePurchaseOrder, reconcileLater,
} from './poPosition.js';
import { nextNumber } from '../numberSeries.js';
import { recordAudit } from '../audit.js';

/**
 * Inward material against a purchase order, end to end:
 *
 *   1. Gate entry      vehicle in; what the supplier's paperwork says
 *                      (refused if it exceeds what is still receivable on the PO)
 *   2. Count → GRN     the store counts; a draft GRN is raised at the PO rate.
 *                      Items that need inspection go to QC with nothing accepted yet.
 *   3. Incoming QC     quality accepts / rejects every counted unit, with reasons
 *   4. Post GRN        only accepted quantity enters stock (existing posting route)
 *   5. Short-close     the supplier will not send the rest: the remainder is closed
 *                      with a reason and a manager's permission, so the PO stops
 *                      showing as open and its value stops counting as committed
 *
 * Quantities are checked against the PO position (poPosition.js), which counts
 * material already at the gate or in QC — two vehicles can no longer both bring
 * the same "pending 5".
 */

const EPS = 0.0005;
const round = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const S = (v) => String(v?._id || v || '');
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ''));
const oid = (v) => new mongoose.Types.ObjectId(String(v?._id || v));
const actorName = (a) => a?.name || a?.email || 'system';

export const httpError = (status, message, code, details) => Object.assign(new Error(message), { status, statusCode: status, code, details, expose: true });
const bad = (m, c = 'BAD_REQUEST', d) => httpError(400, m, c, d);
const conflict = (m, c = 'CONFLICT', d) => httpError(409, m, c, d);
const notFound = (m) => httpError(404, m, 'NOT_FOUND');

const M = (name) => {
  const m = mongoose.models[name];
  if (!m) throw httpError(503, `${name} model is not loaded.`, 'MODULE_MISSING');
  return m;
};
const audit = (e) => recordAudit({ module: 'purchase', ...e }).catch((err) => console.warn(`[procurement] audit: ${err.message}`));

const RECEIVABLE_PO_STATUSES = ['APPROVED', 'RELEASED', 'PARTIAL'];
const fmt = (n) => Number(round(n)).toString();

/* ------------------------------------------------------------------------ *
 * What needs incoming inspection
 * ------------------------------------------------------------------------ */

/**
 * Item master decides, not the person at the dock:
 *   item.inspectionRequired / item.qcRequired true or false — used as set
 *   otherwise items whose type or category matches IQC_ITEM_TYPES
 *   (default "RAW" — raw material) go to QC.
 */
export function needsInspection(item, env = process.env) {
  if (!item || typeof item !== 'object') return false;
  for (const f of ['inspectionRequired', 'qcRequired', 'iqcRequired']) if (typeof item[f] === 'boolean') return item[f];
  const words = String(env.IQC_ITEM_TYPES ?? 'RAW').split(',').map((s) => s.trim()).filter(Boolean);
  const hay = `${item.type || ''} ${item.category || ''}`.toUpperCase();
  return words.some((w) => hay.includes(w.toUpperCase()));
}

/* ------------------------------------------------------------------------ *
 * 1. Gate entry check (in front of POST /api/store/gate-entries)
 * ------------------------------------------------------------------------ */

function receivableFor(position, poLineId) {
  const l = position.lines.find((x) => S(x._id) === S(poLineId));
  return l ? { line: l, max: round(l.receivable + l.tolerance) } : null;
}

function assertPoReceivable(po, position) {
  if (!RECEIVABLE_PO_STATUSES.includes(po.status) && !(po.status === 'COMPLETED' && position.receiptState === 'PARTIAL')) {
    const why = { DRAFT: 'is a draft', PENDING_APPROVAL: 'is waiting for approval', REJECTED: 'was rejected', CANCELLED: 'is cancelled', CLOSED: 'is closed', COMPLETED: 'is fully received' }[po.status] || `is ${String(po.status).toLowerCase()}`;
    throw conflict(`${po.number} ${why}; material cannot be received against it.`, 'PO_NOT_RECEIVABLE');
  }
  if (['RECEIVED', 'SHORT_CLOSED'].includes(position.receiptState)) {
    throw conflict(`${po.number} has nothing left to receive (${position.receiptState === 'SHORT_CLOSED' ? 'the remainder was short-closed' : 'fully received'}). Turn the vehicle away or ask purchase to re-open the line.`, 'PO_NOT_RECEIVABLE');
  }
}

export async function checkGateEntry({ purchaseOrder, lines = [] }) {
  if (!purchaseOrder) return null; // non-PO arrivals are not this module's business
  const { po, position } = await positionOf(purchaseOrder);
  assertPoReceivable(po, position);
  const problems = [];
  let totals;try{totals=sumReceiptLines(lines);}catch(e){throw bad(e.message,'QTY_INVALID');}
  for (const [lineId,qty] of totals) {
    const r = receivableFor(position, lineId);
    if (!r) { problems.push(`a line that is not on ${po.number}`); continue; }
    if (qty > r.max + EPS) {
      problems.push(`${r.line.sku || r.line.description || 'item'}: paperwork says ${fmt(qty)}, but only ${fmt(r.line.receivable)} is still receivable on ${po.number}` +
        ` (ordered ${fmt(r.line.ordered)}, received ${fmt(r.line.accepted)}, at gate / in QC ${fmt(r.line.inProcess)}, short-closed ${fmt(r.line.shortClosed)})`);
    }
  }
  if (problems.length) throw conflict(`Over-receipt refused — ${problems.join('; ')}. Record only what the PO still allows; the excess goes back with the vehicle.`, 'OVER_RECEIPT', { lines: position.lines });
  return position;
}

/** Approved POs that still have something receivable — for the gate entry form. */
export async function openOrdersForGate({ supplier, search, purchaseOrder, limit = 50 } = {}) {
  const PO = M('PurchaseOrder');
  const want = Math.max(1, Math.min(Math.floor(Number(limit) || 50), 200));
  /* Service POs are completed by Purchase (service completion), never received at the gate.
     Narrow out genuinely finished COMPLETED POs before .limit() so older partial POs are never
     crowded out, while still letting computePosition decide exact live receivable > 0. */
  const filter = {
    status: { $in: [...RECEIVABLE_PO_STATUSES, 'COMPLETED'] },
    procurementState: { $ne: 'SHORT_CLOSED' },
    poType: { $ne: 'SERVICE' },
  };
  if (purchaseOrder && isId(purchaseOrder)) {
    filter._id = oid(purchaseOrder);
  } else {
    filter.$and = [
      {
        $or: [
          { status: { $in: RECEIVABLE_PO_STATUSES } },
          { receiptStatus: { $ne: 'RECEIVED' } },
          {
            $expr: {
              $anyElementTrue: {
                $map: {
                  input: { $ifNull: ['$lines', []] },
                  as: 'l',
                  in: {
                    $lt: [
                      { $ifNull: ['$$l.receivedQty', 0] },
                      { $subtract: [{ $ifNull: ['$$l.quantity', 0] }, { $ifNull: ['$$l.cancelledQty', 0] }] },
                    ],
                  },
                },
              },
            },
          },
        ],
      },
    ];
  }
  if (supplier && isId(supplier)) filter.supplier = oid(supplier);
  const term = String(search || '').trim().slice(0, 40);
  if (term) {
    const rx = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const supplierIds = mongoose.models.Supplier
      ? (await mongoose.models.Supplier.find({ $or: [{ name: rx }, { code: rx }] }).select('_id').limit(50).lean()).map((s) => s._id)
      : [];
    const searchClause = supplierIds.length ? { $or: [{ number: rx }, { supplier: { $in: supplierIds } }] } : { number: rx };
    filter.$and = [...(filter.$and || []), searchClause];
  }
  const scanLimit = purchaseOrder && isId(purchaseOrder) ? 1 : Math.min(Math.max(want * 4, 250), 500);
  const pos = await PO.find(filter).sort({ createdAt: -1 }).limit(scanLimit)
    .populate('supplier', 'code name').populate('lines.item', 'sku name type category inspectionRequired qcRequired').populate('lines.uom', 'code').lean();
  const out = [];
  const factsByPo = await loadFactsMany(pos.map((po) => po._id));
  for (const po of pos) {
    const facts = factsByPo.get(S(po._id));
    const p = computePosition({ po, ...facts, tolerance: tolerancePct() });
    if (!p.lines.some((l) => l.receivable > 0)) continue;
    out.push({
      _id: po._id, number: po.number, supplier: po.supplier, warehouse: po.warehouse, expectedDate: po.expectedDate, receiptState: p.receiptState,
      lines: p.lines.filter((l) => l.receivable > 0).map((l) => {
        const raw = po.lines.find((x) => S(x._id) === S(l._id));
        return {
          _id: l._id, item: raw?.item, uom: raw?.uom, description: raw?.description,
          quantity: l.ordered, orderedQty: l.ordered, acceptedQty: l.accepted, inProcessQty: l.inProcess,
          shortClosedQty: l.shortClosed, pendingQty: l.pending,
          outstandingQty: l.receivable, // the gate form pre-fills this
          inspectionRequired: needsInspection(raw?.item),
        };
      }),
    });
    if (out.length >= want) break;
  }
  return out;
}

/* ------------------------------------------------------------------------ *
 * 2. Count → GRN (replaces the old gate-entry → GRN handoff)
 * ------------------------------------------------------------------------ */

/* One receipt per gate entry at a time: two clicks used to create two GRNs for one truck. */
export async function receiveFromGateEntry(args) {
  const { withLock } = await import('../locks.js');
  return withLock(`receive:gate:${args?.id}`, () => receiveFromGateEntryUnlocked(args), {
    busyMessage: 'This gate entry is already being received — refresh in a moment.',
  });
}

async function receiveFromGateEntryUnlocked({ id, warehouse, lines = [], closeShort = false, actor }) {
  if (!isId(id)) throw notFound('Gate entry not found.');
  const GateEntry = M('GateEntry');
  const gate = await GateEntry.findById(id).lean();
  if (!gate) throw notFound('Gate entry not found.');
  if (gate.gateStatus === 'TURNED_AWAY') throw conflict('This vehicle was turned away; there is nothing to receive.', 'TURNED_AWAY');
  if (gate.gateStatus === 'CLOSED') throw conflict(`${gate.number} is closed: everything on it has been counted.`, 'GATE_CLOSED');
  if (!gate.purchaseOrder) throw conflict('This arrival is not against a purchase order. Receive it through its own document.', 'NO_PO');
  const store = warehouse || gate.warehouse;
  if (!store || !isId(store)) throw bad('Pick the store the material is going into.', 'WAREHOUSE_REQUIRED');

  const { po, position } = await positionOf(gate.purchaseOrder);
  if (['CANCELLED', 'CLOSED'].includes(po.status)) throw conflict(`${po.number} is ${po.status.toLowerCase()}.`, 'PO_NOT_RECEIVABLE');
  if (po.poType === 'SERVICE') throw conflict(`${po.number} is a service PO — its work is recorded as a service completion on the PO, not received into stock.`, 'SERVICE_PO');

  const input = new Map(lines.map((l) => [S(l.gateEntryLine), l]));
  if(input.size!==lines.length||lines.some(l=>!(gate.lines||[]).some(gl=>S(gl._id)===S(l.gateEntryLine))))throw bad('Each counted gate line must occur once and belong to this entry.','GATE_LINE_INVALID');
  const grnLines = [];
  const gateUpdates = [];
  for (const gl of gate.lines || []) {
    const declared = round(Number(gl.documentQty || 0) - Number(gl.receivedQty || 0) - Number(gl.discrepancyQty || 0));
    if (declared <= EPS) continue;
    const req = input.get(S(gl._id));
    if (!req) continue; // not counted in this round; stays open on the gate entry
    const rawCount=req.countedQty??req.receivedQty;
    if(rawCount==null||rawCount===''||!Number.isFinite(Number(rawCount))||Number(rawCount)<0)throw bad('Enter a valid counted quantity.','QTY_INVALID');
    const counted = round(rawCount);
    if (!(counted >= 0) || !Number.isFinite(counted)) throw bad('Counted quantities must be zero or more.', 'QTY_INVALID');
    const settleShort = req.closeShort === true || closeShort === true;
    /* Skipping a line (counted = 0 without explicit closeShort) leaves it open on the gate entry
       for a later GRN rather than wiping it out as a discrepancy. */
    if (counted <= EPS && !settleShort) continue;

    const pl = position.lines.find((x) => S(x._id) === S(gl.purchaseOrderLine));
    if (!pl) throw conflict('A gate line does not match any line of the purchase order.', 'PO_LINE_MISSING');
    /* This gate line's own declared quantity is already reserved inside pl.inProcess. */
    const ceiling = round(pl.receivable + declared + pl.tolerance);
    if (counted > ceiling + EPS) {
      throw conflict(`${pl.sku || pl.description}: counted ${fmt(counted)}, but the PO allows at most ${fmt(ceiling)} more. Return the excess with the vehicle.`, 'OVER_RECEIPT');
    }
    /* Partial receipts keep the remaining balance open on this gate entry by default so the store
       can raise another GRN for the remaining quantity. Only when closeShort is explicitly set is
       the uncounted remainder recorded as discrepancyQty (closing the gate line and releasing the
       undelivered quantity back to the PO for a future truck / new gate entry). */
    const short = settleShort ? Math.max(0, round(declared - counted)) : 0;
    const pendingOnGate = !settleShort ? Math.max(0, round(declared - counted)) : 0;
    gateUpdates.push({ id: gl._id, counted, short, pendingOnGate, excess: Math.max(0, round(counted - declared)) });
    if (counted <= EPS) continue;

    const rawLine = (po.lines || []).find((x) => S(x._id) === S(gl.purchaseOrderLine));
    const qc = needsInspection(rawLine?.item);
    /* Lines that go to QC are accepted / rejected there. Others may be rejected
       on receipt (damaged, wrong item) — with a reason; only accepted stock posts. */
    const rejected = qc ? 0 : round(Number(req.rejectedQty || 0));
    if (rejected < 0 || rejected > counted + EPS) throw bad(`${pl.sku || pl.description}: rejected must be between 0 and the ${fmt(counted)} counted.`, 'QTY_INVALID');
    if (rejected > EPS && String(req.rejectionReason || '').trim().length < 3) throw bad(`${pl.sku || pl.description}: say why ${fmt(rejected)} is rejected.`, 'REASON_REQUIRED');
    grnLines.push({
      item: rawLine?.item?._id || rawLine?.item || gl.item,
      purchaseOrderLine: gl.purchaseOrderLine,
      orderedQty: pl.ordered,
      receivedQty: counted,
      acceptedQty: qc ? 0 : round(counted - rejected),
      rejectedQty: rejected,
      rejectionReason: rejected > EPS ? String(req.rejectionReason).trim().slice(0, 300) : undefined,
      rate: pl.rate, // always the PO's net rate; never typed at the dock
      batchNo: req.batchNo ? String(req.batchNo).slice(0, 40) : undefined,
      inspectionRequired: qc,
      remarks: [req.remarks, short ? `Short by ${fmt(short)} against the supplier's document (closed short)` : pendingOnGate ? `Partial receipt (${fmt(pendingOnGate)} pending on ${gate.number})` : null].filter(Boolean).join(' · ').slice(0, 300) || undefined,
    });
  }
  if (!gateUpdates.length) throw bad('Enter the counted quantity for at least one line.', 'NOTHING_COUNTED');

  let grn = null;
  if (grnLines.length) {
    const Grn = M('Grn');
    const anyQc = grnLines.some((l) => l.inspectionRequired);
    grn = await Grn.create({
      number: await nextNumber('Grn'),
      purchaseOrder: po._id,
      supplier: po.supplier?._id || po.supplier,
      workOrder: po.workOrder || undefined,
      salesOrder: po.salesOrder || undefined,
      job: po.job || undefined,
      materialRequest: po.materialRequest || undefined,
      date: new Date(),
      warehouse: store,
      supplierDcNumber: gate.supplierDcNumber || gate.supplierInvoiceNo,
      vehicleNumber: gate.vehicleNumber,
      gateEntry: gate._id,
      gateEntryNumber: gate.number,
      lines: grnLines,
      status: 'DRAFT',
      qcStatus: anyQc ? 'PENDING' : 'NOT_REQUIRED',
      remarks: `Against gate entry ${gate.number}${gate.supplierInvoiceNo ? `, supplier invoice ${gate.supplierInvoiceNo}` : ''}`,
      createdBy: actor?._id,
    });
  }

  const $set = { materialInAt: gate.materialInAt || new Date() };
  const $inc = {};
  const arrayFilters = [];
  gateUpdates.forEach((u, i) => {
    if (u.counted) $inc[`lines.$[g${i}].receivedQty`] = u.counted;
    if (u.short) $inc[`lines.$[g${i}].discrepancyQty`] = u.short;
    if (u.excess) $inc[`lines.$[g${i}].excessQty`] = u.excess;
    arrayFilters.push({ [`g${i}._id`]: u.id });
  });
  const update = { $set };
  if (Object.keys($inc).length) update.$inc = $inc;
  if (grn) update.$addToSet = { grns: grn._id };
  await GateEntry.collection.updateOne({ _id: gate._id }, update, Object.keys($inc).length ? { arrayFilters } : {});
  const after = await GateEntry.collection.findOne({ _id: gate._id }, { projection: { lines: 1 } });
  const settled = (after?.lines || []).every((l) => Number(l.documentQty || 0) - Number(l.receivedQty || 0) - Number(l.discrepancyQty || 0) <= EPS);
  await GateEntry.collection.updateOne({ _id: gate._id }, { $set: { gateStatus: settled ? 'CLOSED' : 'RECEIVED' } });

  await audit({
    action: 'CREATE', entityType: grn ? 'Grn' : 'GateEntry', entityId: grn?._id || gate._id, entityNumber: grn?.number || gate.number, actor,
    message: `Counted against ${gate.number}: ${gateUpdates.map((u) => `${fmt(u.counted)}${u.short ? ` (short ${fmt(u.short)})` : ''}${u.pendingOnGate ? ` (${fmt(u.pendingOnGate)} still open on gate)` : ''}${u.excess ? ` (excess ${fmt(u.excess)})` : ''}`).join(', ')}` +
      `${grn ? ` → ${grn.number}${grn.qcStatus === 'PENDING' ? ', sent to quality' : ''}` : ''}`,
  });
  await reconcilePurchaseOrder(po._id).catch(() => reconcileLater(po._id));

  const qcLines = grnLines.filter((l) => l.inspectionRequired).length;
  return {
    grn: grn ? grn.toObject() : null,
    gateEntry: { _id: gate._id, number: gate.number, gateStatus: settled ? 'CLOSED' : 'RECEIVED' },
    qcRequired: qcLines > 0,
    message: !grn ? `Nothing was counted; ${gate.number} is settled with the shortfall recorded.`
      : qcLines ? `${grn.number} raised. ${qcLines} line(s) sent to quality — post the GRN after the QC decision.${!settled ? ` Pending balance remains open on ${gate.number}.` : ''}`
        : `${grn.number} raised. Post it to put the stock on the ledger.${!settled ? ` Pending balance remains open on ${gate.number}.` : ''}`,
  };
}

/**
 * Closes any remaining uncounted quantity on an OPEN/RECEIVED gate entry as a short-delivery
 * discrepancy, setting gateStatus = CLOSED and immediately releasing the undelivered balance
 * back onto the PO so a future vehicle / new gate entry can receive it.
 */
export async function closeGateEntryShort({ id, reason, actor }) {
  if (!isId(id)) throw notFound('Gate entry not found.');
  const GateEntry = M('GateEntry');
  const gate = await GateEntry.findById(id).lean();
  if (!gate) throw notFound('Gate entry not found.');
  if (gate.gateStatus === 'TURNED_AWAY') throw conflict('This vehicle was turned away.', 'TURNED_AWAY');
  if (gate.gateStatus === 'CLOSED') throw conflict(`${gate.number} is already closed.`, 'GATE_CLOSED');

  const $inc = {};
  const arrayFilters = [];
  let releasedTotal = 0;
  (gate.lines || []).forEach((gl, i) => {
    const rem = round(Number(gl.documentQty || 0) - Number(gl.receivedQty || 0) - Number(gl.discrepancyQty || 0));
    if (rem > EPS) {
      $inc[`lines.$[g${i}].discrepancyQty`] = rem;
      arrayFilters.push({ [`g${i}._id`]: gl._id });
      releasedTotal = round(releasedTotal + rem);
    }
  });
  const note = String(reason || '').trim().slice(0, 300);
  const update = { $set: { gateStatus: 'CLOSED', ...(note ? { remarks: [gate.remarks, `Closed short: ${note}`].filter(Boolean).join(' · ').slice(0, 500) } : {}) } };
  if (Object.keys($inc).length) update.$inc = $inc;
  await GateEntry.collection.updateOne({ _id: gate._id }, update, arrayFilters.length ? { arrayFilters } : {});
  await audit({
    action: 'UPDATE', entityType: 'GateEntry', entityId: gate._id, entityNumber: gate.number, actor,
    message: `Closed short (${fmt(releasedTotal)} unreleased qty returned to PO for future gate entry)${note ? ` — ${note}` : ''}`,
  });
  if (gate.purchaseOrder) await reconcilePurchaseOrder(gate.purchaseOrder).catch(() => reconcileLater(gate.purchaseOrder));
  return { _id: gate._id, number: gate.number, gateStatus: 'CLOSED', releasedQty: releasedTotal };
}

/**
 * Pure: how much unreceived quantity on a gate entry (marked short / closed under earlier partial
 * receipt behaviour, or explicitly closed short) can safely be reopened without exceeding what is
 * still receivable on the purchase order.
 */
export function computeGateReopenable(gate, position) {
  if (!gate || gate.gateStatus === 'TURNED_AWAY' || !position?.lines?.length) {
    return { reopenableQty: 0, lines: [] };
  }
  const byId = new Map(position.lines.map((l) => [S(l._id), l]));
  const room = new Map(position.lines.map((l) => [S(l._id), Math.max(0, round(Number(l.receivable || 0)))]));
  let total = 0;
  const outLines = [];
  for (const gl of gate.lines || []) {
    const docQty = round(Number(gl.documentQty || 0));
    const recQty = round(Number(gl.receivedQty || 0));
    const discQty = round(Number(gl.discrepancyQty || 0));
    const unreceived = round(Math.max(0, docQty - recQty));
    const currentlyOpen = gate.gateStatus === 'CLOSED'
      ? 0
      : round(Math.max(0, docQty - recQty - discQty));
    const closedUnreceived = round(Math.max(0, unreceived - currentlyOpen));
    const pl = byId.get(S(gl.purchaseOrderLine)) || position.lines.find((x) => S(x.item) === S(gl.item));
    const poRoom = pl ? (room.get(S(pl._id)) ?? 0) : 0;
    const reopenable = closedUnreceived > EPS && poRoom > EPS ? round(Math.min(closedUnreceived, poRoom)) : 0;
    if (pl && reopenable > EPS) room.set(S(pl._id), round(Math.max(0, poRoom - reopenable)));
    total = round(total + reopenable);
    outLines.push({
      _id: gl._id,
      purchaseOrderLine: gl.purchaseOrderLine,
      unreceived,
      currentlyOpen,
      closedUnreceived,
      poReceivable: pl ? round(Number(pl.receivable || 0)) : 0,
      poPending: pl ? round(Number(pl.pending || 0)) : 0,
      reopenableQty: reopenable,
    });
  }
  return { reopenableQty: total, lines: outLines };
}

/**
 * Reopens unreceived/short-closed quantity on a gate entry (such as a partially received entry
 * closed before partial-balance retention) strictly capped by the PO's live receivable quantity,
 * so the store can create another GRN directly against the same gate entry.
 */
export async function reopenGateEntry({ id, reason, actor }) {
  const { withLock } = await import('../locks.js');
  return withLock(`receive:gate:${id}`, async () => {
    if (!isId(id)) throw notFound('Gate entry not found.');
    const GateEntry = M('GateEntry');
    const gate = await GateEntry.findById(id).lean();
    if (!gate) throw notFound('Gate entry not found.');
    if (gate.gateStatus === 'TURNED_AWAY') throw conflict('This vehicle was turned away and cannot be reopened.', 'TURNED_AWAY');
    if (!gate.purchaseOrder) throw conflict('This gate entry is not linked to a purchase order.', 'NO_PO');

    const { po, position } = await positionOf(gate.purchaseOrder);
    if (['CANCELLED', 'CLOSED'].includes(po.status)) throw conflict(`${po.number} is ${po.status.toLowerCase()}.`, 'PO_NOT_RECEIVABLE');
    if (po.poType === 'SERVICE') throw conflict(`${po.number} is a service PO.`, 'SERVICE_PO');

    const check = computeGateReopenable(gate, position);
    if (check.reopenableQty <= EPS) {
      const anyOpen = (gate.lines || []).some((gl) => round(Number(gl.documentQty || 0) - Number(gl.receivedQty || 0) - Number(gl.discrepancyQty || 0)) > EPS);
      if (anyOpen && gate.gateStatus !== 'CLOSED') {
        return { _id: gate._id, number: gate.number, gateStatus: gate.gateStatus, reopenedQty: 0, alreadyOpen: true };
      }
      throw conflict(
        `Nothing on ${gate.number} can be reopened — either everything declared on this gate entry was already counted, or the pending balance on ${po.number} is already received, at another gate, in QC, or short-closed.`,
        'NOTHING_TO_REOPEN',
      );
    }

    const $set = {};
    const arrayFilters = [];
    const anyReceived = (gate.lines || []).some((gl) => Number(gl.receivedQty || 0) > EPS);
    check.lines.forEach((info, i) => {
      if (info.reopenableQty <= EPS) return;
      /* Set discrepancyQty explicitly to (unreceived - currentlyOpen - reopenableQty) so even if
         discrepancyQty was stripped on a legacy closed entry, documentQty - receivedQty - discrepancyQty
         now equals currentlyOpen + reopenableQty exactly. */
      const newDisc = round(Math.max(0, info.unreceived - info.currentlyOpen - info.reopenableQty));
      $set[`lines.$[g${i}].discrepancyQty`] = newDisc;
      arrayFilters.push({ [`g${i}._id`]: info._id });
    });
    const nextStatus = anyReceived ? 'RECEIVED' : 'OPEN';
    const note = String(reason || '').trim().slice(0, 300);
    $set.gateStatus = nextStatus;
    if (note) $set.remarks = [gate.remarks, `Reopened: ${note}`].filter(Boolean).join(' · ').slice(0, 500);

    await GateEntry.collection.updateOne({ _id: gate._id }, { $set }, arrayFilters.length ? { arrayFilters } : {});
    await audit({
      action: 'UPDATE', entityType: 'GateEntry', entityId: gate._id, entityNumber: gate.number, actor,
      message: `Reopened ${fmt(check.reopenableQty)} pending qty on ${gate.number} for GRN receipt${note ? ` — ${note}` : ''}`,
    });
    await reconcilePurchaseOrder(gate.purchaseOrder).catch(() => reconcileLater(gate.purchaseOrder));
    return { _id: gate._id, number: gate.number, gateStatus: nextStatus, reopenedQty: check.reopenableQty };
  }, { busyMessage: 'This gate entry is currently being updated — refresh in a moment.' });
}

/* ------------------------------------------------------------------------ *
 * 3. Incoming QC
 * ------------------------------------------------------------------------ */

export async function inspectionQueue() {
  const Grn = M('Grn');
  const [pending, toReturn] = await Promise.all([
    Grn.find({ qcStatus: 'PENDING', status: { $nin: ['POSTED', 'CANCELLED'] } }).sort({ date: 1 })
      .populate('supplier', 'code name').populate('purchaseOrder', 'number').populate('lines.item', 'sku name').populate('warehouse', 'code name').lean(),
    IncomingInspection.find({ returnStatus: 'TO_RETURN' }).sort({ inspectedAt: -1 }).limit(100).populate('supplier', 'code name').lean(),
  ]);
  return {
    pending: pending.map((g) => ({
      _id: g._id, number: g.number, date: g.date, supplier: g.supplier, purchaseOrder: g.purchaseOrder, warehouse: g.warehouse,
      vehicleNumber: g.vehicleNumber, supplierDcNumber: g.supplierDcNumber,
      waitingHours: Math.round((Date.now() - new Date(g.createdAt || g.date).getTime()) / 36e5),
      lines: (g.lines || []).filter((l) => l.inspectionRequired).map((l) => ({ _id: l._id, item: l.item, receivedQty: l.receivedQty, batchNo: l.batchNo, remarks: l.remarks })),
    })),
    toReturn,
  };
}

export async function decideInspection({ grnId, lines = [], remarks, actor }) {
  if (!isId(grnId)) throw notFound('GRN not found.');
  const Grn = M('Grn');
  const grn = await Grn.findById(grnId).lean();
  if (!grn) throw notFound('GRN not found.');
  if (grn.status === 'POSTED' || grn.status === 'CANCELLED') throw conflict(`${grn.number} is ${grn.status.toLowerCase()}; its inspection can no longer change.`, 'GRN_CLOSED');
  if (grn.qcStatus !== 'PENDING') throw conflict(`${grn.number} is not waiting for inspection (QC ${String(grn.qcStatus || 'not required').toLowerCase()}).`, 'NOT_PENDING');
  if (process.env.IQC_SEGREGATION === 'strict' && S(grn.createdBy) && S(grn.createdBy) === S(actor?._id)) {
    throw httpError(403, 'The person who counted the material cannot also pass it in QC (IQC_SEGREGATION=strict).', 'SEGREGATION');
  }

  const input = new Map(lines.map((l) => [S(l.grnLine), l]));
  const decided = [];
  for (const gl of grn.lines || []) {
    if (!gl.inspectionRequired) continue;
    const d = input.get(S(gl._id));
    if (!d) throw bad('Every inspected line needs a decision: accepted and rejected quantities.', 'DECISION_MISSING');
    const acc = round(d.acceptedQty);
    const rej = round(d.rejectedQty);
    if (!(acc >= 0) || !(rej >= 0)) throw bad('Accepted and rejected quantities must be zero or more.', 'QTY_INVALID');
    if (Math.abs(acc + rej - Number(gl.receivedQty)) > EPS) {
      throw bad(`Accepted ${fmt(acc)} + rejected ${fmt(rej)} must equal the ${fmt(gl.receivedQty)} counted.`, 'QTY_MISMATCH');
    }
    const reason = String(d.rejectionReason || '').trim().slice(0, 300);
    if (rej > 0 && reason.length < 3) throw bad('Say why material was rejected.', 'REASON_REQUIRED');
    decided.push({ grnLine: gl._id, purchaseOrderLine: gl.purchaseOrderLine, item: gl.item, receivedQty: gl.receivedQty, acceptedQty: acc, rejectedQty: rej, rejectionReason: reason || undefined, remarks: d.remarks ? String(d.remarks).slice(0, 300) : undefined });
  }
  if (!decided.length) throw conflict('Nothing on this GRN needs inspection.', 'NOT_PENDING');

  const totalAcc = decided.reduce((s, l) => s + l.acceptedQty, 0);
  const totalRej = decided.reduce((s, l) => s + l.rejectedQty, 0);
  const result = totalRej === 0 ? 'PASSED' : totalAcc === 0 ? 'FAILED' : 'PARTIAL';

  const $set = { qcStatus: result, qcDecidedAt: new Date(), qcDecidedBy: actor?._id };
  const arrayFilters = [];
  decided.forEach((l, i) => {
    $set[`lines.$[q${i}].acceptedQty`] = l.acceptedQty;
    $set[`lines.$[q${i}].rejectedQty`] = l.rejectedQty;
    arrayFilters.push({ [`q${i}._id`]: l.grnLine });
  });
  /* Conditional on still PENDING: two inspectors cannot both decide. */
  const res = await Grn.collection.updateOne({ _id: grn._id, qcStatus: 'PENDING' }, { $set }, { arrayFilters });
  if (!res.modifiedCount) throw conflict('Someone decided this inspection a moment ago. Refresh.', 'NOT_PENDING');

  const inspection = await IncomingInspection.create({
    number: `IQC/${grn.number}`, grn: grn._id, grnNumber: grn.number, purchaseOrder: grn.purchaseOrder, supplier: grn.supplier,
    plant: grn.plant || undefined, lines: decided, result, remarks: remarks ? String(remarks).slice(0, 1000) : undefined,
    inspectedBy: actor?._id, inspectedByName: actorName(actor), returnStatus: totalRej > 0 ? 'TO_RETURN' : 'NONE',
  });
  await audit({ action: 'UPDATE', entityType: 'Grn', entityId: grn._id, entityNumber: grn.number, actor, message: `Incoming QC ${result}: accepted ${fmt(totalAcc)}, rejected ${fmt(totalRej)}${totalRej ? ` — ${decided.filter((l) => l.rejectedQty).map((l) => l.rejectionReason).join('; ')}` : ''}` });
  reconcileLater(grn.purchaseOrder);
  return { inspection: inspection.toObject(), result, message: totalRej ? `Rejected ${fmt(totalRej)} — it stays owed by the supplier until replaced, or short-closed. Return it on a gate pass and record the reference.` : 'Accepted. Post the GRN to put it into stock.' };
}

export async function markReturned({ inspectionId, reference, actor }) {
  if (!isId(inspectionId)) throw notFound('Inspection not found.');
  const ref = String(reference || '').trim().slice(0, 120);
  if (ref.length < 2) throw bad('Enter the gate pass / return challan number.', 'REFERENCE_REQUIRED');
  const doc = await IncomingInspection.findOneAndUpdate(
    { _id: oid(inspectionId), returnStatus: 'TO_RETURN' },
    { $set: { returnStatus: 'RETURNED', returnReference: ref, returnedAt: new Date(), returnedBy: actor?._id } },
    { new: true },
  ).lean();
  if (!doc) throw conflict('That rejection is not waiting for return.', 'NOT_TO_RETURN');
  await audit({ action: 'UPDATE', entityType: 'Grn', entityId: doc.grn, entityNumber: doc.grnNumber, actor, message: `Rejected material returned to supplier (${ref})` });
  return doc;
}


/* A transaction when the connection supports one; the plain path otherwise (stand-alone mongod, tests). */
async function inTransaction(fn) {
  let session = null;
  try {
    if (mongoose.connection?.readyState === 1 && typeof mongoose.startSession === 'function') session = await mongoose.startSession();
  } catch { session = null; }
  if (!session) return fn(null);
  try {
    let out;
    await session.withTransaction(async () => { out = await fn(session); });
    return out;
  } catch (err) {
    if (/replica set|Transaction numbers/i.test(err.message || '')) return fn(null);
    throw err;
  } finally {
    await session.endSession();
  }
}
const hasRequisition = (po, pl) => (pl.allocations || []).length > 0 || Boolean(pl.materialRequestLine && po.materialRequest);

/* ------------------------------------------------------------------------ *
 * 5. Short-close and re-open
 * ------------------------------------------------------------------------ */

/**
 * Cancels undelivered PO quantity (the supplier will not send it). Per line the
 * whole pending quantity, or `quantities[lineId]` of it. The cancelled quantity
 * goes back to the purchase requisitions it was ordered for (latest allocation
 * first), so the store's need is open again for another supplier; the PO line
 * records it as cancelledQty.
 */
export async function shortClose({ poId, lineIds, quantities, reason, supplierReference, actor, viaRequest }) {
  const why = String(reason || '').trim();
  if (why.length < 5) throw bad('Give the reason for short-closing (at least 5 characters). It is kept on the PO.', 'REASON_REQUIRED');
  const { po, position } = await positionOf(poId);
  if (['DRAFT', 'PENDING_APPROVAL', 'REJECTED', 'CANCELLED'].includes(po.status)) throw conflict(`${po.number} is ${po.status.toLowerCase().replace(/_/g, ' ')}; only an issued PO can be short-closed.`, 'PO_NOT_OPEN');

  const wanted = Array.isArray(lineIds) && lineIds.length ? new Set(lineIds.map(S)) : null;
  const targets = position.lines.filter((l) => (wanted ? wanted.has(S(l._id)) : l.pending > 0));
  if (wanted && targets.length !== wanted.size) throw bad('One of the lines is not on this purchase order.', 'LINE_MISSING');
  if (!targets.length || targets.every((l) => l.pending <= EPS)) throw conflict(`Nothing is pending on ${po.number}.`, 'NOTHING_PENDING');
  const busy = targets.filter((l) => l.inProcess > EPS);
  if (busy.length) {
    throw conflict(`Material is still at the gate or in QC on ${busy.map((l) => `${l.sku || l.description} (${fmt(l.inProcess)})`).join(', ')}. Receive it or turn it away first, then short-close what is left.`, 'IN_PROCESS');
  }

  const qtyOf = (l) => {
    const want = quantities && quantities[S(l._id)] != null ? round(Number(quantities[S(l._id)])) : l.pending;
    if (!(want > 0) || want > l.pending + EPS) throw bad(`${l.sku || l.description}: cancel between 0 and ${fmt(l.pending)} (what is still to come).`, 'QTY_INVALID');
    return want;
  };
  const docs = targets.filter((l) => l.pending > EPS).map((l) => ({
    purchaseOrder: po._id, poNumber: po.number, purchaseOrderLine: l._id, item: l.item?._id || l.item, supplier: po.supplier?._id || po.supplier,
    plant: po.plant || undefined, type: 'SHORT_CLOSE', qty: qtyOf(l), rate: l.rate, reason: why.slice(0, 500),
    supplierReference: supplierReference ? String(supplierReference).trim().slice(0, 120) : undefined, by: actor?._id, byName: actorName(actor),
  }));
  const releasedAll = [];
  await inTransaction(async (session) => {
    await (session ? PoLineClosure.insertMany(docs, { session }) : PoLineClosure.insertMany(docs));
    const read = M('PurchaseOrder').findById(po._id).lean();
    const fresh = await (session ? read.session(session) : read);
    for (const d of docs) {
      const pl = (fresh?.lines || []).find((x) => S(x._id) === S(d.purchaseOrderLine));
      if (!pl) continue;
      if (hasRequisition(fresh, pl)) {
        const { releaseLineToRequisitions } = await import('../purchaseOrders.js');
        releasedAll.push(...await releaseLineToRequisitions(fresh, pl, d.qty, session));
      }
      const $set = (pl.allocations || []).length ? { 'lines.$[p].allocations': pl.allocations } : {};
      await M('PurchaseOrder').collection.updateOne({ _id: po._id }, { $inc: { 'lines.$[p].cancelledQty': d.qty }, ...(Object.keys($set).length ? { $set } : {}) },
        { arrayFilters: [{ 'p._id': pl._id }], ...(session ? { session } : {}) });
    }
  });
  const value = docs.reduce((s, d) => s + d.qty * d.rate, 0);
  await audit({ action: 'UPDATE', entityType: 'PurchaseOrder', entityId: po._id, entityNumber: po.number, actor, message: `Remaining quantity cancelled ${docs.map((d) => fmt(d.qty)).join(', ')} (₹${value.toFixed(2)}) — ${why}${supplierReference ? ` [supplier ref ${supplierReference}]` : ''}${viaRequest ? ` (request ${viaRequest})` : ''}${releasedAll.length ? `; back to ${releasedAll.map((r) => `${r.materialRequestNumber || 'PR'} × ${fmt(r.quantity)}`).join(', ')}` : ''}` });
  await reconcilePurchaseOrder(po._id);
  return (await positionOf(po._id)).position;
}

export async function reopenLine({ poId, lineId, qty, reason, actor }) {
  const why = String(reason || '').trim();
  if (why.length < 5) throw bad('Give the reason for re-opening.', 'REASON_REQUIRED');
  const { po, position } = await positionOf(poId);
  const l = position.lines.find((x) => S(x._id) === S(lineId));
  if (!l) throw bad('That line is not on this purchase order.', 'LINE_MISSING');
  if (l.shortClosed <= EPS) throw conflict('Nothing on that line was short-closed.', 'NOT_SHORT_CLOSED');
  const amount = qty == null ? l.shortClosed : round(qty);
  if (!(amount > 0) || amount > l.shortClosed + EPS) throw bad(`Re-open between 0 and ${fmt(l.shortClosed)}.`, 'QTY_INVALID');
  await inTransaction(async (session) => {
    const read = M('PurchaseOrder').findById(po._id).lean();
    const fresh = await (session ? read.session(session) : read);
    const pl = (fresh?.lines || []).find((x) => S(x._id) === S(l._id));
    if (pl) {
      if (hasRequisition(fresh, pl)) await (await import('../purchaseOrders.js')).reclaimLineFromRequisitions(fresh, pl, amount, session);
      const $set = { 'lines.$[p].cancelledQty': round(Math.max(0, Number(pl.cancelledQty || 0) - amount)), ...((pl.allocations || []).length ? { 'lines.$[p].allocations': pl.allocations } : {}) };
      await M('PurchaseOrder').collection.updateOne({ _id: po._id }, { $set }, { arrayFilters: [{ 'p._id': pl._id }], ...(session ? { session } : {}) });
    }
    await PoLineClosure.create([{
      purchaseOrder: po._id, poNumber: po.number, purchaseOrderLine: l._id, item: l.item?._id || l.item, supplier: po.supplier?._id || po.supplier,
      plant: po.plant || undefined, type: 'REOPEN', qty: amount, rate: l.rate, reason: why.slice(0, 500), by: actor?._id, byName: actorName(actor),
    }], session ? { session } : {});
  });
  await audit({ action: 'UPDATE', entityType: 'PurchaseOrder', entityId: po._id, entityNumber: po.number, actor, message: `Re-opened ${fmt(amount)} on ${l.sku || l.description} — ${why}` });
  await reconcilePurchaseOrder(po._id);
  return (await positionOf(po._id)).position;
}

/* ------------------------------------------------------------------------ *
 * 6. A GRN that should not be posted (entered twice, material not here)
 * ------------------------------------------------------------------------ */

export async function cancelGrn({ grnId, reason, actor }) {
  const why = String(reason || '').trim();
  if (why.length < 5) throw bad('Say why this GRN is cancelled (at least 5 characters). It is kept on the GRN and the PO.', 'REASON_REQUIRED');
  if (!mongoose.isValidObjectId(String(grnId || ''))) throw httpError(404, 'GRN not found.', 'NOT_FOUND');
  const Grn = M('Grn');
  const grn = await Grn.findById(grnId).select('number status purchaseOrder gateEntry lines').lean();
  if (!grn) throw httpError(404, 'GRN not found.', 'NOT_FOUND');
  if (grn.status === 'POSTED') throw conflict(`${grn.number} is posted — its stock is in the ledger. Return the material to the supplier (purchase return) instead of cancelling.`, 'GRN_POSTED');
  if (grn.status === 'CANCELLED') throw conflict(`${grn.number} is already cancelled.`, 'GRN_CANCELLED');
  await Grn.collection.updateOne({ _id: grn._id, status: { $ne: 'POSTED' } }, { $set: { status: 'CANCELLED', cancelReason: why.slice(0, 500), cancelledAt: new Date(), cancelledBy: actor?._id || null } });

  /* Restore receivedQty on the linked GateEntry so the store can re-count and raise a corrected GRN. */
  if (grn.gateEntry && mongoose.models.GateEntry) {
    const GateEntry = M('GateEntry');
    const gate = await GateEntry.findById(grn.gateEntry).lean();
    if (gate && gate.gateStatus !== 'TURNED_AWAY') {
      const $set = {};
      const arrayFilters = [];
      const cancelledByPoLine = new Map();
      for (const gl of grn.lines || []) {
        const key = S(gl.purchaseOrderLine || gl.item);
        cancelledByPoLine.set(key, round((cancelledByPoLine.get(key) || 0) + Number(gl.receivedQty || 0)));
      }
      let anyLeft = false;
      let anyReceivedAfter = false;
      (gate.lines || []).forEach((line, i) => {
        const key = S(line.purchaseOrderLine || line.item);
        const drop = cancelledByPoLine.get(key) || 0;
        const curRec = Number(line.receivedQty || 0);
        const nextRec = drop > EPS ? round(Math.max(0, curRec - drop)) : curRec;
        if (drop > EPS) {
          $set[`lines.$[g${i}].receivedQty`] = nextRec;
          arrayFilters.push({ [`g${i}._id`]: line._id });
        }
        if (nextRec > EPS) anyReceivedAfter = true;
        if (round(Number(line.documentQty || 0) - nextRec - Number(line.discrepancyQty || 0)) > EPS) anyLeft = true;
      });
      if (arrayFilters.length) {
        if (anyLeft) $set.gateStatus = anyReceivedAfter ? 'RECEIVED' : 'OPEN';
        await GateEntry.collection.updateOne({ _id: gate._id }, { $set }, { arrayFilters });
      }
    }
  }

  await audit({ action: 'UPDATE', entityType: 'Grn', entityId: grn._id, entityNumber: grn.number, actor, message: `Cancelled before posting (no stock moved) — ${why}` });
  if (grn.purchaseOrder) await reconcilePurchaseOrder(grn.purchaseOrder);
  return { ok: true, number: grn.number };
}

/** The header subtotal / tax / grand total recomputed from the lines — only while nothing is invoiced. */
export async function recalculateTotals({ poId, reason, actor }) {
  const why = String(reason || '').trim();
  if (why.length < 5) throw bad('Say why the totals are being recalculated.', 'REASON_REQUIRED');
  const { po, position } = await positionOf(poId);
  if (position.billingState !== 'NOT_BILLED') throw conflict(`${po.number} is already invoiced; its totals are part of the books. Correct it through a debit / credit note.`, 'BILLED');
  const { totals } = position.checks;
  if (totals.ok) throw conflict('The totals already agree with the lines.', 'NOTHING_TO_DO');
  const raw = await M('PurchaseOrder').collection.findOne({ _id: po._id });
  const { computeTotals } = await import('../../utils/totals.js');
  const fixed = computeTotals({ ...raw, lines: raw.lines.map((l) => ({ ...l })) });
  await M('PurchaseOrder').collection.updateOne({ _id: po._id }, { $set: { subTotal: fixed.subTotal, discountTotal: fixed.discountTotal, taxTotal: fixed.taxTotal, roundOff: fixed.roundOff, grandTotal: fixed.grandTotal, totalsRecalculatedAt: new Date() } });
  await audit({ action: 'UPDATE', entityType: 'PurchaseOrder', entityId: po._id, entityNumber: po.number, actor,
    message: `Totals recalculated from lines — grand total ₹${totals.header.grandTotal} → ₹${fixed.grandTotal} (tax ₹${totals.header.taxTotal} → ₹${fixed.taxTotal}) — ${why}` });
  return (await positionOf(po._id)).position;
}

/* ------------------------------------------------------------------------ *
 * Guards for the existing GRN routes
 * ------------------------------------------------------------------------ */

export const receiptViaGatePolicy = (env = process.env) => (String(env.PROCUREMENT_RECEIPT_VIA_GATE || 'require').toLowerCase() === 'off' ? 'off' : 'require');

/**
 * POST /api/purchase/grns with a purchaseOrder (the PO page's "Create GRN").
 * By default refused: PO material is received at the gate, so it is counted,
 * inspected and checked against the PO. With PROCUREMENT_RECEIPT_VIA_GATE=off
 * the body is corrected in place: PO rates, QC routing, quantity limits.
 */
export async function prepareDirectGrn(body) {
  if (!body?.purchaseOrder) return body;
  if (receiptViaGatePolicy() === 'require') {
    throw conflict('Material against a purchase order is received at the gate: Store › Gate entries › Vehicle in, then count it there. That is where it is checked against the PO and sent to quality.', 'RECEIVE_AT_GATE');
  }
  const { po, position } = await positionOf(body.purchaseOrder);
  assertPoReceivable(po, position);
  let anyQc = false;
  body.lines = (body.lines || []).map((l) => {
    const r = receivableFor(position, l.purchaseOrderLine);
    if (!r) throw bad('A line is not on the purchase order.', 'LINE_MISSING');
    const qty = round(l.receivedQty);
    if (qty > r.max + EPS) throw conflict(`${r.line.sku || r.line.description}: only ${fmt(r.line.receivable)} is still receivable.`, 'OVER_RECEIPT');
    const raw = po.lines.find((x) => S(x._id) === S(l.purchaseOrderLine));
    const qc = needsInspection(raw?.item);
    anyQc ||= qc;
    return { ...l, rate: r.line.rate, inspectionRequired: qc, acceptedQty: qc ? 0 : qty, rejectedQty: 0 };
  });
  body.qcStatus = anyQc ? 'PENDING' : 'NOT_REQUIRED';
  return body;
}

/**
 * Before POST /api/purchase/grns/:id/post: the GRN carries PO rates (a missing
 * rate is filled from the PO — stock valued at zero corrupts costing and the
 * invoice match), and posting it cannot take a line past what is pending.
 */
export async function checkGrnBeforePost(grnId) {
  if (!isId(grnId)) return null;
  const Grn = M('Grn');
  const grn = await Grn.findById(grnId).lean();
  if (!grn || !grn.purchaseOrder || grn.status === 'POSTED') return null;
  if (grn.qcStatus === 'PENDING') throw conflict(`${grn.number} is waiting for incoming inspection. Quality must accept or reject it first.`, 'QC_PENDING');
  const { po, position } = await positionOf(grn.purchaseOrder);

  const $set = {};
  const arrayFilters = [];
  const over = [];
  (grn.lines || []).forEach((gl, i) => {
    const pl = position.lines.find((x) => S(x._id) === S(gl.purchaseOrderLine)) || position.lines.find((x) => S(x.item?._id || x.item) === S(gl.item));
    if (!pl) return;
    if (!(Number(gl.rate) > 0) && pl.rate > 0) { $set[`lines.$[r${i}].rate`] = pl.rate; arrayFilters.push({ [`r${i}._id`]: gl._id }); }
    const acc = Number(gl.acceptedQty ?? gl.receivedQty ?? 0);
    if (acc > pl.pending + pl.tolerance + EPS) over.push(`${pl.sku || pl.description}: posting ${fmt(acc)}, pending ${fmt(pl.pending)}`);
  });
  if (over.length) throw conflict(`Posting ${grn.number} would receive more than ${po.number} still allows — ${over.join('; ')}.`, 'OVER_RECEIPT');
  if (arrayFilters.length) await Grn.collection.updateOne({ _id: grn._id }, { $set }, { arrayFilters });
  return { purchaseOrder: grn.purchaseOrder, ratesFilled: arrayFilters.length };
}

export default {
  needsInspection, checkGateEntry, openOrdersForGate, receiveFromGateEntry, closeGateEntryShort, computeGateReopenable, reopenGateEntry,
  inspectionQueue, decideInspection, markReturned, shortClose, reopenLine, cancelGrn, recalculateTotals, prepareDirectGrn, checkGrnBeforePost, receiptViaGatePolicy, httpError,
};
