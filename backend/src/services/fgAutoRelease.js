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
  return { st, wo, built, accepted, released, need: r3(Math.max(0, Math.min(accepted, built) - released)) };
}

export async function ensureReleased(workOrderId, { actor, reason } = {}) {
  if (!autoReleaseEnabled()) return { released: 0, skipped: 'disabled' };

  let s = await status(workOrderId);
  if (!s.st.configured || !s.st.fg) return { released: 0, skipped: 'no-fg-gate' };
  if (!(s.need > 0)) return { released: 0, skipped: 'nothing-releasable' };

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

  /* 2 & 3. The work order's own output warehouse, then FG itself */
  const Warehouse = mongoose.model('Warehouse');
  const StockBalance = mongoose.model('StockBalance');
  const fgId = String(s.st.fg._id);
  const targetId = s.wo.warehouseTarget ? String(s.wo.warehouseTarget) : null;
  const target = targetId ? await Warehouse.findById(targetId).select('code type').lean() : null;

  const sources = [];
  if (target && targetId !== fgId && target.type !== 'QUARANTINE') sources.push({ id: targetId, code: target.code, how: 'transfer' });
  sources.push({ id: fgId, code: s.st.fg.code, how: 'mark' });

  /*
   * "Mark" claims stock already in FG without moving it. It may claim only what
   * THIS work order's own production entries posted into FG and nothing has
   * claimed yet — never opening stock, an adjustment, or another work order's
   * output of the same item (which is how one unit could be counted twice).
   */
  const direct = (await fgs.fgFromProduction([s.wo._id])).get(String(s.wo._id)) || 0;
  let markable = r3(Math.max(0, direct - (Number(s.wo.releasedToFgQty) || 0)));

  for (const src of sources) {
    if (!(s.need > 0)) break;
    if (src.how === 'mark' && !(markable > 0)) break;
    const rows = await StockBalance.find({ item: s.wo.item, warehouse: src.id, quantity: { $gt: 0 } }).lean();
    for (const row of rows) {
      if (!(s.need > 0)) break;
      const qty = r3(Math.min(s.need, row.quantity, src.how === 'mark' ? markable : Infinity));
      if (!(qty > 0)) continue;
      if (src.how === 'mark') markable = r3(markable - qty);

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

  return { released: moved, short: s.need > 0 ? s.need : 0 };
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

export default { ensureReleased, explainFgBlock, autoReleaseEnabled };
