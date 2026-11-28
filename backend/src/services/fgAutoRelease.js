import mongoose from 'mongoose';
import fgs from './finishedGoods.js';
import { postMovementLine } from './stockService.js';
import { recordAudit } from './audit.js';

/**
 * Moves what quality accepted into the finished goods store, at quality
 * approval and again at "Send to accounts".
 *
 * ── Sources, in order ─────────────────────────────────────────────────────
 *
 *   1. QUARANTINE                normal path — finishedGoods.releaseToFinishedGoods
 *   2. the WO's output warehouse entries posted before output was routed to
 *                                quarantine landed in wo.warehouseTarget
 *                                → TRANSFER_OUT there, TRANSFER_IN to FG
 *   3. FG itself                 output already posted straight into FG
 *                                → recorded as released, no movement
 *
 * No other warehouse is touched: stock of the same item elsewhere may belong
 * to another order. If the accepted quantity still is not covered, the caller
 * is told how much is missing.
 *
 * ── Limit ─────────────────────────────────────────────────────────────────
 *
 *   releasable = min(QC accepted, built) − already released
 *
 * "built" caps it because repeated FINAL inspections can sum past the order
 * (WO/2026/00006: 3 accepted on a 1-unit order). Quality can only accept what
 * production made.
 *
 * FG_AUTO_RELEASE=false in .env turns all of this off (manual release only).
 */

export const autoReleaseEnabled = () => process.env.FG_AUTO_RELEASE !== 'false';
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

/**
 * How much may still be received into finished goods: what quality accepted, never more than
 * production built, minus what has already been released. Both caps bite — the accepted cap stops
 * releasing rejects, the built cap stops repeated FINAL inspections summing past the order, and
 * subtracting the released is what makes a second press of the button (a retry) a no-op instead of
 * a double stock posting. Pure, so the guarantee can be tested without a database.
 */
export function releasableQty({ accepted = 0, built = 0, released = 0 } = {}) {
  return r3(Math.max(0, Math.min(Number(accepted) || 0, Number(built) || 0) - (Number(released) || 0)));
}

/** Runs fn in a transaction where the server supports one, plainly where it does not. */
async function atomic(fn) {
  const session = await mongoose.startSession();
  try {
    session.startTransaction();
    const out = await fn(session);
    await session.commitTransaction();
    return out;
  } catch (err) {
    await session.abortTransaction().catch(() => {});
    if (/replica set|Transaction numbers|transactions are not supported/i.test(err?.message || '')) return fn(null);
    throw err;
  } finally {
    await session.endSession();
  }
}

async function status(workOrderId) {
  const st = await fgs.quarantineStatus(workOrderId);
  const wo = await mongoose.model('WorkOrder').findById(workOrderId)
    .select('number item producedQty releasedToFgQty warehouseTarget plant').lean();
  const built = Number(wo?.producedQty) || 0;
  const accepted = Number(st.acceptedQty) || 0;
  const released = Number(wo?.releasedToFgQty ?? st.releasedQty) || 0;
  return { st, wo, built, accepted, released, need: releasableQty({ accepted, built, released }) };
}

/** Releases what quality accepted; when something moved, the order's next desk is told (round 110). */
export async function ensureReleased(workOrderId, opts = {}) {
  const out = await ensureReleasedInner(workOrderId, opts);
  if (Number(out?.released) > 0) await tellOrder(workOrderId, `${out.released} released to FG on quality approval`, opts.actor);
  return out;
}

async function tellOrder(workOrderId, cause, actor) {
  const wo = await mongoose.models.WorkOrder.findById(workOrderId).select('salesOrder number').lean().catch(() => null);
  if (!wo?.salesOrder) return;
  const { dispatchReadinessSafe } = await import('./orderAutomation.js');
  await dispatchReadinessSafe(wo.salesOrder, { cause: `${cause} (${wo.number})`, actor });
}

async function ensureReleasedInner(workOrderId, { actor, reason } = {}) {
  if (!autoReleaseEnabled()) return { released: 0, skipped: 'disabled', reason: 'Automatic finished-goods release is turned off (FG_AUTO_RELEASE=false). Release from the store screen instead.' };

  let s = await status(workOrderId);
  /*
   * The one thing release cannot do without is a finished-goods store to post into. A quarantine
   * store is optional — when the plant has none, output sits in the work order's target store and
   * is moved from there. Naming the missing piece is the whole point: this used to return a bare
   * skip code that the caller logged and forgot, which is how "quality approved but nothing in FG"
   * went unexplained.
   */
  if (!s.st.fg) {
    return {
      released: 0, skipped: 'no-fg-store',
      reason: `No finished-goods warehouse is configured for ${s.wo?.number || 'this work order'}'s plant, so there is nowhere to receive the output. Create a warehouse of type FG for the plant, then retry the finished-goods receipt.`,
    };
  }
  if (!(s.need > 0)) {
    const already = (Number(s.released) || 0) > 0;
    return {
      released: 0, skipped: 'nothing-releasable',
      reason: already
        ? `All ${s.released} accepted unit(s) are already in the finished-goods store.`
        : `Nothing to receive yet: quality has accepted ${s.accepted} and production built ${s.built}.`,
    };
  }

  const note = reason || 'Released to finished goods after final inspection';
  let moved = 0;

  /* 1. Quarantine */
  const fromQuar = r3(Math.min(s.need, Number(s.st.inQuarantine) || 0, Number(s.st.releasableQty) || 0));
  if (fromQuar > 0) {
    await fgs.releaseToFinishedGoods({ workOrder: workOrderId, quantity: fromQuar, remarks: note, actor });
    moved += fromQuar;
    s = await status(workOrderId);
  }
  if (!(s.need > 0)) return { released: moved, short: 0 };

  /* 2, 3 & 4. The work order's own output warehouse, then the plant's WIP store, then FG itself.
     Without a quarantine, output posts to the target store, or to WIP when the work order has no
     target — so release has to look in both before falling back to claiming stock already in FG. */
  const Warehouse = mongoose.model('Warehouse');
  const StockBalance = mongoose.model('StockBalance');
  const fgId = String(s.st.fg._id);
  const targetId = s.wo.warehouseTarget ? String(s.wo.warehouseTarget) : null;
  const target = targetId ? await Warehouse.findById(targetId).select('code type').lean() : null;
  const wip = await Warehouse.findOne({ isActive: true, type: 'WIP', ...(s.wo.plant ? { plant: s.wo.plant } : {}) }).select('code type').sort({ isDefault: -1 }).lean();

  const sources = [];
  if (target && targetId !== fgId && target.type !== 'QUARANTINE') sources.push({ id: targetId, code: target.code, how: 'transfer' });
  if (wip && String(wip._id) !== fgId && String(wip._id) !== targetId) sources.push({ id: String(wip._id), code: wip.code, how: 'transfer' });
  sources.push({ id: fgId, code: s.st.fg.code, how: 'mark' });

  /*
   * "Mark" claims stock already physically in the finished-goods store without moving it, and
   * records it as released against this work order.
   *
   * The safe amount to claim is the FG stock that physically exists and that NO work order has
   * yet counted as released — the "orphan" output that got into the store but was never marked.
   * Because the cap is (FG physical balance − everything already released for this item), marking
   * it can never push the total released above what is physically in the store, so a unit can
   * never be counted twice or sold twice, no matter how it reached FG.
   *
   * This replaces a narrower rule that only claimed output whose ledger trail named this work
   * order's own production entries. That missed stock which reached FG by any other path — a
   * transfer, an older code path, a migration — leaving it sitting in the store flagged "not from
   * production" and never released, which is exactly the state reported.
   */
  const fgRows = await StockBalance.find({ item: s.wo.item, warehouse: fgId, quantity: { $gt: 0 } }).lean();
  const fgPhysical = r3(fgRows.reduce((a, r) => a + Number(r.quantity || 0), 0));
  const releasedForItem = r3(
    (await mongoose.model('WorkOrder').aggregate([
      { $match: { item: s.wo.item } },
      { $group: { _id: null, total: { $sum: { $ifNull: ['$releasedToFgQty', 0] } } } },
    ]))?.[0]?.total || 0,
  );
  let markable = r3(Math.max(0, fgPhysical - releasedForItem));

  for (const src of sources) {
    if (!(s.need > 0)) break;
    if (src.how === 'mark' && !(markable > 0)) break;
    const rows = await StockBalance.find({ item: s.wo.item, warehouse: src.id, quantity: { $gt: 0 } }).lean();
    for (const row of rows) {
      if (!(s.need > 0)) break;
      const qty = r3(Math.min(s.need, row.quantity, src.how === 'mark' ? markable : Infinity));
      if (!(qty > 0)) continue;

      try {
        await atomic(async (session) => {
          if (src.how === 'transfer') {
            const base = {
              item: s.wo.item, batchNo: row.batchNo, quantity: qty,
              referenceType: 'WorkOrder', referenceId: s.wo._id, referenceNumber: s.wo.number,
              user: actor, remarks: `${note} (from ${src.code})`,
            };
            await postMovementLine({ ...base, warehouse: src.id, direction: 'OUT', movementType: 'TRANSFER_OUT' }, session);
            await postMovementLine({ ...base, warehouse: fgId, direction: 'IN', movementType: 'TRANSFER_IN' }, session);
          }
          await mongoose.model('WorkOrder').updateOne(
            { _id: s.wo._id },
            { $inc: { releasedToFgQty: qty }, $set: { lastFgReleaseAt: new Date() } },
            session ? { session, strict: false } : { strict: false },
          );
        });
      } catch (err) {
        /*
         * A transfer source that cannot give up the stock (a stale balance row, something
         * reserved) must not sink the whole receipt — the output may already be in FG waiting to
         * be marked by a later source. Skip this row and carry on; if nothing covers the
         * quantity, the caller is told how much is short.
         */
        if (src.how === 'transfer') continue;
        throw err;
      }

      if (src.how === 'mark') markable = r3(markable - qty);
      await recordAudit({
        action: 'POST', module: 'inventory', entityType: 'WorkOrder', entityId: s.wo._id, entityNumber: s.wo.number, actor,
        message: src.how === 'transfer'
          ? `${qty} moved ${src.code} → ${s.st.fg.code} after final inspection (output had not been posted to quarantine)`
          : `${qty} already in ${s.st.fg.code}; recorded as released after final inspection`,
      }).catch(() => {});

      moved += qty;
      s = { ...s, need: r3(s.need - qty), released: r3(s.released + qty) };
    }
  }

  const short = s.need > 0 ? s.need : 0;
  if (short > 0) {
    /* Moved some but not all: the accepted output is not where release can find it. Say where it
       looked and how much is missing, so the person knows it is a stock-location problem, not a
       permission or a transient one — and that a retry will finish the job once it is resolved. */
    return {
      released: moved, short,
      reason: `${short} of the ${s.accepted} accepted unit(s) for ${s.wo.number} could not be found in quarantine `
        + `(${s.st.quarantine?.code || 'none'}), the work order's output store, or the finished-goods store `
        + `(${s.st.fg.code}). Check that its production entries are POSTED, then retry the finished-goods receipt.`,
    };
  }
  return { released: moved, short: 0 };
}

/**
 * A finished-goods receipt that always completes — for Management and Admin only.
 *
 * The automatic release finds output that is physically somewhere (quarantine, WIP, the target
 * store, or already in FG) and moves or marks it. But if the output never reached stock at all —
 * production entries that were never posted, data lost before these fixes, a plant set up without
 * the stores — there is nothing for it to find, and the goods cannot be sold even though everyone
 * knows they were built and passed.
 *
 * This is the override for that case. It first runs the ordinary release; whatever that cannot
 * cover, it posts straight into the finished-goods store as a receipt against the work order,
 * valued at the work order's own unit cost, and records who did it and why. It is capped at what
 * final inspection accepted — it can never put more into FG than quality passed — and it is
 * duplicate-safe, so pressing it twice adds nothing the second time. Because it can create stock
 * that production movements did not, it is restricted to Management and Admin at the route.
 */
export async function manualFgReceipt(workOrderId, { quantity, actor, reason } = {}) {
  const mongooseRef = mongoose;
  const WorkOrder = mongooseRef.model('WorkOrder');

  /* First, the ordinary release — never create stock that already exists somewhere. */
  const auto = await ensureReleased(workOrderId, { actor, reason: reason || 'Manual finished-goods receipt (Management)' })
    .catch((err) => ({ released: 0, error: err.message }));

  const s = await status(workOrderId);
  if (!s.st.fg) {
    return { received: Number(auto?.released) || 0, forced: 0, ok: false,
      reason: `No finished-goods warehouse (type FG) exists for ${s.wo?.number || 'this work order'}'s plant. Create one (Store › warehouses, type FG) before receiving.` };
  }

  /* What is still owed to the store after the ordinary release did what it could. */
  const want = quantity == null ? s.need : r3(Math.min(Number(quantity) || 0, s.need));
  if (!(want > 0)) {
    return { received: Number(auto?.released) || 0, forced: 0, ok: true,
      reason: `${s.wo.number}: everything accepted (${s.accepted}) is already in the finished-goods store.` };
  }

  /* Value it at the work order's own unit cost, so the stock is not valued at zero. The status
     lookup does not carry the cost fields, so read them from the work order directly. */
  const costWo = await WorkOrder.findById(s.wo._id).select('materialCost operationCost quantity producedQty').lean();
  const totalCost = (Number(costWo?.materialCost) || 0) + (Number(costWo?.operationCost) || 0);
  const ordered = Number(costWo?.quantity) || Number(costWo?.producedQty) || want;
  const unitCost = ordered > 0 ? r3(totalCost / ordered) : 0;

  await atomic(async (session) => {
    await postMovementLine({
      item: s.wo.item, warehouse: s.st.fg._id, direction: 'IN', quantity: want, unitCost,
      movementType: 'PRODUCTION_OUTPUT',
      referenceType: 'WorkOrder', referenceId: s.wo._id, referenceNumber: s.wo.number,
      user: actor, remarks: `Manual finished-goods receipt by ${actor?.name || 'management'}${reason ? ` — ${reason}` : ''}`,
    }, session);
    await WorkOrder.updateOne(
      { _id: s.wo._id },
      { $inc: { releasedToFgQty: want }, $set: { lastFgReleaseAt: new Date() } },
      session ? { session, strict: false } : { strict: false },
    );
  });

  await recordAudit({
    action: 'POST', module: 'inventory', entityType: 'WorkOrder', entityId: s.wo._id, entityNumber: s.wo.number, actor,
    message: `Manual finished-goods receipt: ${want} posted into ${s.st.fg.code} by management${reason ? ` — ${reason}` : ''}`,
  }).catch(() => {});
  await tellOrder(s.wo._id, `${want} received into FG by management`, actor);

  return { received: r3((Number(auto?.released) || 0) + want), forced: want, ok: true,
    reason: `${want} received into ${s.st.fg.code} as a manual receipt against ${s.wo.number}.` };
}

/**
 * The full finished-goods picture for one work order, for the screen and the retry button.
 *
 * Built, accepted, released, and what is still to receive — plus, when something is to receive but
 * is not moving, exactly why. This is what turns "nothing in FG and no idea why" into a sentence a
 * store clerk can act on.
 */
export async function fgReceiptStatus(workOrderId) {
  const s = await status(workOrderId);
  const fgOnHand = await fgLevel(s);
  const toReceive = s.need;
  const blocked = toReceive > 0;
  let reason = null;
  if (!s.st.fg) reason = `No finished-goods warehouse (type FG) is configured for this plant — there is nowhere to receive output. Create one, then retry.`;
  else if (blocked) reason = `${toReceive} accepted unit(s) have not reached the finished-goods store (${s.st.fg.code}). The built output is not in quarantine, the output store, or FG. Check that production entries are POSTED, then retry.`;
  return {
    workOrder: s.wo?.number,
    status: deriveFgStage(s),
    built: s.built,
    accepted: s.accepted,
    released: s.released,
    toReceive,
    fgStore: s.st.fg ? { code: s.st.fg.code, onHand: fgOnHand } : null,
    quarantine: s.st.quarantine ? { code: s.st.quarantine.code, onHand: s.st.inQuarantine } : null,
    gateConfigured: Boolean(s.st.fg),
    retryable: blocked && Boolean(s.st.fg),
    reason,
  };
}

/** On-hand FG level for this work order's item, for the status panel. */
async function fgLevel(s) {
  if (!s.st.fg) return 0;
  const bal = await mongoose.model('StockBalance')
    .findOne({ item: s.wo.item, warehouse: s.st.fg._id }).select('quantity').lean();
  return r3(bal?.quantity || 0);
}

/** The status chain the plant reads: Production Complete → QC Pending → QC Approved → FG Received → Available for Dispatch. */
export function deriveFgStage(s) {
  const stage = s.wo?.productionStage;
  if (s.released >= Math.min(s.accepted, s.built) && s.released > 0) {
    return s.released >= s.built ? 'FG Received — available for dispatch' : 'FG Received (partial)';
  }
  if (stage === 'QC_PASSED' || s.accepted > 0) return s.need > 0 ? 'QC Approved — FG not yet received' : 'QC Approved';
  if (stage === 'INSPECTION') return 'QC Pending';
  if (s.built > 0) return 'Production complete';
  return 'In production';
}

/** Why a work order still cannot go to accounts — naming the number that is wrong. */
export function explainFgBlock(number, st, extra = {}) {
  const accepted = Number(st.acceptedQty) || 0;
  if (!(accepted > 0)) {
    return `${number} has no inspection-accepted quantity. Record the FINAL inspection with an accepted quantity before sending it to accounts.`;
  }
  return `${number}: quality accepted ${accepted}, but the built output was not found in quarantine (${st.quarantine?.code || '—'}), ` +
    `the work order's output warehouse, or the FG store (${st.fg?.code || '—'}). ` +
    `Check that its production entries are POSTED${extra.short ? ` — ${extra.short} unit(s) unaccounted for` : ''}.`;
}

export default { ensureReleased, explainFgBlock, autoReleaseEnabled, fgReceiptStatus, manualFgReceipt };
