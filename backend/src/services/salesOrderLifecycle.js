import mongoose from 'mongoose';
import { invoicedBySoLine, round2 } from './workOrderBilling.js';
import { recordAudit } from './audit.js';

/**
 * A sales order's state, DERIVED from what has actually happened to it.
 *
 * ── Why derived ───────────────────────────────────────────────────────────
 *
 * The order, its work orders and its invoices each kept their own copy of
 * "where is this order", written by whichever screen happened to act. They
 * drifted: SO/2026/00010 was confirmed (the plant flow said so, its work order
 * was built) while the order list still said Draft — so it could not be
 * invoiced, because invoicing trusted the stale field.
 *
 * Here the order's status, invoicing roll-up and confirmation are computed
 * from the facts — confirmation, work order stages, posted invoices — and
 * written back. Every event that changes a fact triggers a reconcile (see
 * modules/salesLifecycle/install.js), and the reconcile script repairs history.
 * The stored fields stay, because Sales v2 screens and filters read them; they
 * are now outputs, not inputs.
 *
 * ── Rules ─────────────────────────────────────────────────────────────────
 *
 *   confirmed   confirmedAt set, OR evidence it was released to production
 *               (handoff done, or a work order exists — a work order can only
 *               be opened from a confirmed order). Inferred confirmations are
 *               stamped from the earliest evidence and audited.
 *   status      forward-only: CONFIRMED → IN_PRODUCTION (any work order started
 *               or built) → READY (every work order quality-passed or in FG).
 *               Dispatch and terminal states (delivered, cancelled, closed,
 *               rejected) are never overwritten — dispatch owns those.
 *   invoicing   NOT_INVOICED / PARTIALLY_INVOICED / INVOICED by QUANTITY billed
 *               against ordered, across both invoicing routes; invoicedAmount
 *               and the invoices[] roll-up rebuilt from posted invoices.
 *
 * Writes go through the driver (the sales upgrade recompiles SalesOrder; a
 * captured model class drops its added fields) and are idempotent: a reconcile
 * that changes nothing writes nothing.
 */

const RANK = { DRAFT: 0, CHANGES_REQUESTED: 0, PENDING_APPROVAL: 0, APPROVED: 1, CONFIRMED: 2, IN_PRODUCTION: 3, READY: 4 };
const OWNED_ELSEWHERE = ['PARTIALLY_DELIVERED', 'DELIVERED', 'CANCELLED', 'CLOSED', 'REJECTED', 'COMPLETED'];
const STARTED = ['IN_PRODUCTION', 'INSPECTION', 'QC_PASSED', 'INVOICING', 'CLOSED'];
const FINISHED = ['QC_PASSED', 'INVOICING', 'CLOSED'];

const SO = () => mongoose.model('SalesOrder');
const unscoped = (q) => q.setOptions({ skipPlantScope: true });

/** Whether an order counts as confirmed, given whether any work order exists for it. */
export function isConfirmed(so, hasWorkOrder = false) {
  if (!so || ['CANCELLED', 'REJECTED'].includes(so.status)) return false;
  return Boolean(so.confirmedAt) || ['DONE', 'PARTIAL'].includes(so.handoffStatus) || hasWorkOrder
    || (RANK[so.status] ?? 99) >= RANK.CONFIRMED;
}

function productionStatus(wos) {
  if (!wos.length) return 'CONFIRMED';
  const done = (w) => FINISHED.includes(w.productionStage) || (Number(w.releasedToFgQty) || 0) >= (Number(w.quantity) || 1);
  if (wos.every(done)) return 'READY';
  if (wos.some((w) => STARTED.includes(w.productionStage) || Number(w.producedQty) > 0 || w.actualStart)) return 'IN_PRODUCTION';
  return 'CONFIRMED';
}

/**
 * Recomputes and stores one order's derived state. Returns what changed.
 * Safe to call any time, from anywhere, as often as you like.
 */
export async function reconcileSalesOrder(soId, { actor, trigger } = {}) {
  if (!soId || !mongoose.isValidObjectId(String(soId))) return null;
  const _id = new mongoose.Types.ObjectId(String(soId));
  const so = await SO().collection.findOne({ _id });
  if (!so) return null;

  const [wos, invoices, billed] = await Promise.all([
    unscoped(mongoose.model('WorkOrder').find({ salesOrder: _id })
      .select('number productionStage quantity producedQty releasedToFgQty actualStart createdAt')).lean(),
    mongoose.models.SalesInvoice
      ? mongoose.models.SalesInvoice.collection.find({ salesOrder: _id, status: { $nin: ['CANCELLED', 'VOID', 'DRAFT'] } })
        .project({ number: 1, date: 1, createdAt: 1, grandTotal: 1, status: 1 }).sort({ createdAt: 1 }).toArray()
      : [],
    invoicedBySoLine(so),
  ]);

  const $set = {};
  const $push = {};
  const notes = [];

  /* ---- Confirmation ---------------------------------------------------- */
  if (!so.confirmedAt && isConfirmed(so, wos.length > 0)) {
    const evidence = [so.handoffAt, ...wos.map((w) => w.createdAt)].filter(Boolean).map((d) => new Date(d));
    $set.confirmedAt = evidence.length ? new Date(Math.min(...evidence)) : new Date();
    notes.push('confirmation inferred from release to production');
  }
  const confirmed = Boolean(so.confirmedAt || $set.confirmedAt);

  /* ---- Status (forward-only, never over dispatch/terminal states) ------ */
  if (confirmed && !OWNED_ELSEWHERE.includes(so.status)) {
    const target = productionStatus(wos);
    if ((RANK[target] ?? 0) > (RANK[so.status] ?? 0)) {
      $set.status = target;
      $push.statusHistory = { from: so.status, to: target, at: new Date(), by: actor?._id || null, reason: `Derived: ${trigger || 'reconcile'}` };
      notes.push(`${so.status} → ${target}`);
    }
  }

  /* ---- Invoicing roll-up ----------------------------------------------- */
  const lines = so.lines || [];
  const ordered = lines.reduce((s, l) => s + (Number(l.quantity) || 0), 0);
  const billedQty = lines.reduce((s, l) => s + Math.min(Number(l.quantity) || 0, billed.get(String(l._id)) || 0), 0);
  const invoiceStatus = billedQty <= 0 ? 'NOT_INVOICED' : billedQty + 1e-9 >= ordered ? 'INVOICED' : 'PARTIALLY_INVOICED';
  const invoicedAmount = round2(invoices.reduce((s, i) => s + (Number(i.grandTotal) || 0), 0));
  const rollup = invoices.map((i) => ({ invoice: i._id, number: i.number, date: i.createdAt || i.date, amount: i.grandTotal, status: i.status }));

  if (so.invoiceStatus !== invoiceStatus) { $set.invoiceStatus = invoiceStatus; notes.push(`invoicing ${invoiceStatus}`); }
  if (round2(so.invoicedAmount || 0) !== invoicedAmount) $set.invoicedAmount = invoicedAmount;
  const sameRollup = (so.invoices || []).length === rollup.length
    && rollup.every((r, i) => String(so.invoices[i]?.invoice) === String(r.invoice) && so.invoices[i]?.status === r.status);
  if (!sameRollup) $set.invoices = rollup;

  if (!Object.keys($set).length) return { salesOrder: so.number, changed: false };

  const update = { $set };
  if ($push.statusHistory) update.$push = $push;
  await SO().collection.updateOne({ _id }, update);

  if (notes.length) {
    await recordAudit({
      action: 'UPDATE', module: 'sales', entityType: 'SalesOrder', entityId: _id, entityNumber: so.number, actor,
      message: `Lifecycle reconciled (${trigger || 'reconcile'}): ${notes.join('; ')}`,
    }).catch(() => {});
  }
  return { salesOrder: so.number, changed: true, notes, status: $set.status || so.status, invoiceStatus };
}

/** Fire-and-forget form for event hooks: never throws into the request that triggered it. */
export function reconcileLater(soId, opts) {
  setImmediate(() => {
    reconcileSalesOrder(soId, opts).catch((err) => console.error(`[sales-lifecycle] ${soId}: ${err.message}`));
  });
}

/** The sales order a work order belongs to. */
export async function salesOrderOfWorkOrder(woId) {
  if (!woId || !mongoose.isValidObjectId(String(woId))) return null;
  const wo = await unscoped(mongoose.model('WorkOrder').findById(woId).select('salesOrder')).lean();
  return wo?.salesOrder || null;
}

export default { reconcileSalesOrder, reconcileLater, salesOrderOfWorkOrder, isConfirmed };
