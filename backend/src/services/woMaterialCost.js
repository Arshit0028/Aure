import mongoose from 'mongoose';
import { withLock } from './locks.js';
import { withTransaction } from '../config/db.js';
import { recordAudit } from './audit.js';
import { quantityProblem } from './bomRequirement.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';
import { WoCostClose } from '../models/woCostSheet.js';

/**
 * What a work order holds of each component, and what it was charged for it.
 *
 *   issued     everything that ever went out to the job (never reduced — the audit figure)
 *   returned   what came back to the store
 *   wasted     lost on the floor (offcuts, damage), recorded with a reason
 *   consumed   issued − returned − wasted: what went into the product
 *   remaining  still to issue against the BOM: required − (issued − returned)
 *
 * The money follows the same split, from the batches the issues actually drew (FIFO, each
 * batch at its own cost). A return is credited at the cost the work order was charged for
 * that material — the batch it came from, else the average of what the job holds — so a
 * round trip to the store neither makes nor loses money. It used to be credited at the
 * store's current average: 10 kg issued at 100, 4 kg returned while new stock sat at 150,
 * and the work order was charged 400 for 6 kg while the store gained 200 nobody paid for.
 *
 * Wastage moves no stock (the material already left the store at issue). It reclassifies
 * consumed material as wasted, at its charged cost, so the work order's cost stays what was
 * spent and the cost close can show how much of it was waste.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const q6 = (n) => Math.round((Number(n) || 0) * 1e6) / 1e6;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;

/** Quantities on one component line, the one way every screen and report reads them. */
export function componentFigures(c = {}) {
  const issued = q6(c.issuedQty);
  const returned = q6(c.returnedQty);
  const wasted = q6(c.wastedQty);
  const netIssued = q6(issued - returned);
  return {
    required: q6(c.requiredQty),
    issued,
    returned,
    wasted,
    consumed: q6(Math.max(0, netIssued - wasted)),
    netIssued,
    remaining: q6(Math.max(0, Number(c.requiredQty || 0) - netIssued)),
    /* Out with the job and still returnable (wasted material cannot come back). */
    returnable: q6(Math.max(0, netIssued - wasted)),
  };
}

/** consumedQty kept equal to issued − returned − wasted on every movement. */
export function syncConsumed(comp) {
  comp.consumedQty = componentFigures(comp).consumed;
  return comp;
}

/* ------------------------------------------------------------------------------------------ *
 * Holdings: per component, per batch, the quantity still charged to the job and its value.
 * ------------------------------------------------------------------------------------------ */

function take(pools, batchNo, qty, value) {
  /* From the named batch first; the rest across the other batches in proportion to what they hold. */
  let left = q6(qty);
  const credit = Number(value) || 0;
  const taken = [];
  const named = pools.get(batchNo ?? '');
  if (named && named.qty > 0 && left > 0) {
    const t = Math.min(named.qty, left);
    taken.push([named, t]);
    left = q6(left - t);
  }
  if (left > 0) {
    const others = [...pools.values()].filter((p) => p !== named && p.qty > 0);
    const held = others.reduce((s, p) => s + p.qty, 0);
    for (const p of others) {
      const t = held > 0 ? Math.min(p.qty, q6((left * p.qty) / held)) : 0;
      if (t > 0) taken.push([p, t]);
    }
  }
  const total = taken.reduce((s, [, t]) => s + t, 0);
  for (const [p, t] of taken) {
    p.qty = q6(p.qty - t);
    p.value = r4(Math.max(0, p.value - (total > 0 ? (credit * t) / total : 0)));
    if (p.qty <= 1e-9) { p.qty = 0; p.value = 0; }
  }
}

/**
 * Replays a work order's posted issues, returns and wastage into holdings per component.
 *
 *   issues    MaterialIssue documents (lean), POSTED, oldest first
 *   costOf    (issue, line, lineIndex) → [{ batchNo, quantity, unitCost }] for lines with no batchesUsed
 *   componentOf (line) → component id for lines that do not name one
 *   wastage   the work order's wastage entries
 */
export function holdingsFrom({ issues = [], wastage = [], componentOf = () => null, costOf = () => [] }) {
  const out = new Map();
  const of = (id) => {
    if (!out.has(id)) out.set(id, { pools: new Map(), issuedQty: 0, issuedValue: 0, returnedQty: 0, returnedValue: 0, wastedQty: 0, wastedValue: 0 });
    return out.get(id);
  };
  for (const doc of issues) {
    const isReturn = doc.direction === 'RETURN';
    (doc.lines || []).forEach((line, i) => {
      const id = S(line.component) || S(componentOf(line));
      if (!id) return;
      const h = of(id);
      const parts = (line.batchesUsed || []).length ? line.batchesUsed : costOf(doc, line, i);
      const qty = q6(line.quantity);
      const value = r4(parts.reduce((s, p) => s + Number(p.quantity || 0) * Number(p.unitCost || 0), 0));
      if (isReturn) {
        h.returnedQty = q6(h.returnedQty + qty);
        h.returnedValue = r4(h.returnedValue + value);
        take(h.pools, parts[0]?.batchNo ?? line.batchNo ?? '', qty, value);
      } else {
        h.issuedQty = q6(h.issuedQty + qty);
        h.issuedValue = r4(h.issuedValue + value);
        for (const p of parts) {
          const key = p.batchNo || '';
          const pool = h.pools.get(key) || { batchNo: key, qty: 0, value: 0 };
          pool.qty = q6(pool.qty + Number(p.quantity || 0));
          pool.value = r4(pool.value + Number(p.quantity || 0) * Number(p.unitCost || 0));
          h.pools.set(key, pool);
        }
      }
    });
  }
  for (const w of wastage) {
    const h = of(S(w.component));
    h.wastedQty = q6(h.wastedQty + Number(w.quantity || 0));
    h.wastedValue = r4(h.wastedValue + Number(w.value || 0));
    take(h.pools, null, w.quantity, w.value);
  }
  for (const h of out.values()) {
    h.heldQty = q6([...h.pools.values()].reduce((s, p) => s + p.qty, 0));
    h.heldValue = r4([...h.pools.values()].reduce((s, p) => s + p.value, 0));
  }
  return out;
}

/** Takes a return or wastage out of one component's holding (so a second line in the same request sees what is left). */
export function drawDown(holding, batchNo, qty, value) {
  if (!holding) return;
  take(holding.pools, batchNo, qty, value);
  holding.heldQty = q6([...holding.pools.values()].reduce((s, p) => s + p.qty, 0));
  holding.heldValue = r4([...holding.pools.values()].reduce((s, p) => s + p.value, 0));
}

/** The rate to credit a return of this component (or to value wastage) at; null when the job holds none. */
export function chargedRate(holding, batchNo) {
  if (!holding) return null;
  const pool = batchNo != null ? holding.pools.get(batchNo) : null;
  if (pool && pool.qty > 0) return r4(pool.value / pool.qty);
  return holding.heldQty > 0 ? r4(holding.heldValue / holding.heldQty) : null;
}

/** Loads the holdings of one work order from its documents (and the ledger, for lines that predate batchesUsed). */
export async function loadHoldings(wo, session = null) {
  const opt = (q) => (session ? q.session(session) : q);
  const issues = await opt(M('MaterialIssue').find({ workOrder: wo._id, status: 'POSTED' })
    .select('direction lines postedAt createdAt').sort({ postedAt: 1, createdAt: 1, _id: 1 }).lean());
  const bare = issues.filter((d) => (d.lines || []).some((l) => !(l.batchesUsed || []).length));
  const ledger = bare.length
    ? await opt(M('StockLedgerEntry').find({ referenceType: 'MaterialIssue', referenceId: { $in: bare.map((d) => d._id) } })
      .select('referenceId item batchNo quantity unitCost').sort({ _id: 1 }).lean())
    : [];
  /* Ledger entries of one issue, walked in posting order against its lines of the same item. */
  const queues = new Map();
  for (const e of ledger) {
    const k = `${S(e.referenceId)}|${S(e.item)}`;
    if (!queues.has(k)) queues.set(k, []);
    queues.get(k).push({ batchNo: e.batchNo || '', quantity: Number(e.quantity || 0), unitCost: Number(e.unitCost || 0) });
  }
  const costOf = (doc, line) => {
    const queue = queues.get(`${S(doc._id)}|${S(line.item)}`) || [];
    let left = q6(line.quantity);
    const parts = [];
    while (left > 1e-9 && queue.length) {
      const e = queue[0];
      const t = Math.min(e.quantity, left);
      parts.push({ batchNo: e.batchNo, quantity: t, unitCost: e.unitCost });
      e.quantity = q6(e.quantity - t);
      left = q6(left - t);
      if (e.quantity <= 1e-9) queue.shift();
    }
    if (left > 1e-9) parts.push({ batchNo: line.batchNo || '', quantity: left, unitCost: Number(line.unitCost || 0) });
    return parts;
  };
  const componentOf = (line) => (wo.components || []).find((c) => S(c.item) === S(line.item))?._id;
  return holdingsFrom({ issues, wastage: wo.wastage || [], componentOf, costOf });
}

/* ------------------------------------------------------------------------------------------ *
 * Wastage
 * ------------------------------------------------------------------------------------------ */

const actorName = (u) => u?.name || u?.email || null;

/**
 * Records material lost on the floor against a component. Never more than the job still holds
 * of it (issued − returned − wasted); valued at what the work order was charged for it; a
 * reason is required and kept. Serialised with issues and returns on the same work order.
 */
export async function recordWastage({ workOrderId, component, quantity, reason, actor }) {
  if (!mongoose.isValidObjectId(S(workOrderId))) throw notFound('Work order not found.');
  const why = String(reason || '').trim();
  if (why.length < 5) throw badRequest('Say what happened to the material (at least 5 characters) — the reason is kept with the cost.');
  return withLock(`issue:wo:${S(workOrderId)}`, async () => {
    const wo0 = await M('WorkOrder').findById(workOrderId).select('number status components').lean();
    if (!wo0) throw notFound('Work order not found.');
    if (['CANCELLED', 'CLOSED'].includes(wo0.status)) throw conflict(`${wo0.number} is ${wo0.status.toLowerCase()} — wastage is recorded while its cost is still open.`);
    const close = await WoCostClose.findOne({ workOrder: wo0._id, status: { $in: ['SUBMITTED', 'APPROVED'] } }).select('status').lean();
    if (close) throw conflict(`${wo0.number}'s cost close is ${close.status.toLowerCase()} — reject or reopen it before recording more wastage.`);
    const comp0 = (wo0.components || []).find((c) => S(c._id) === S(component));
    if (!comp0) throw badRequest('That line is not a component of this work order.');
    const item = await M('Item').findById(comp0.item).select('sku name uom').populate('uom', 'code decimals').lean();
    const qty = Number(quantity);
    const problem = quantityProblem(quantity, item?.uom);
    if (problem) throw badRequest(`${item?.sku || 'Quantity'}: ${problem}.`);
    if (!(qty > 0)) throw badRequest('Enter the quantity wasted.');

    return withTransaction(async (session) => {
      const wo = await M('WorkOrder').findById(workOrderId).session(session);
      const comp = wo.components.id(component);
      const f = componentFigures(comp);
      if (qty > f.returnable + 1e-9) {
        throw conflict(`Only ${f.returnable} ${item?.uom?.code || ''} of ${item?.sku || 'this component'} is with the job (issued ${f.issued}, returned ${f.returned}, already wasted ${f.wasted}).`.replace(/\s+/g, ' '),
          { issued: f.issued, returned: f.returned, wasted: f.wasted, available: f.returnable });
      }
      const holdings = await loadHoldings(wo, session);
      const rate = chargedRate(holdings.get(S(comp._id)), null) ?? 0;
      const value = r2(qty * rate);
      wo.wastage.push({ component: comp._id, item: comp.item, quantity: q6(qty), unitCost: rate, value, reason: why, by: actor?._id, byName: actorName(actor), at: new Date() });
      comp.wastedQty = q6(Number(comp.wastedQty || 0) + qty);
      syncConsumed(comp);
      wo.updatedBy = actor?._id;
      await wo.save({ session });
      await recordAudit({
        action: 'UPDATE', module: 'production', entityType: 'WorkOrder', entityId: wo._id, entityNumber: wo.number, actor,
        message: `Wastage ${q6(qty)} ${item?.uom?.code || ''} ${item?.sku || ''} (${value.toFixed(2)}): ${why}`.replace(/\s+/g, ' '),
      }, session);
      return { workOrder: wo.number, component: { _id: comp._id, sku: item?.sku, ...componentFigures(comp), wastedValue: value, unitCost: rate } };
    });
  }, { busyMessage: 'Material is moving on this work order right now — try again in a moment.' });
}

export default { componentFigures, syncConsumed, holdingsFrom, drawDown, chargedRate, loadHoldings, recordWastage };
