import mongoose from 'mongoose';
import { announce } from './notificationCentre.js';
import { logger } from '../config/logger.js';

/**
 * Store alerts that come from stock itself rather than from a document:
 *
 *   Item.belowReorder   an issue took an item's available stock below its reorder level
 *   Stock.discrepancy   the stock check found balances that disagree with the ledger,
 *                       balances below zero, or reservations that do not add up
 *
 * Both are in-app (bell + live). An unread alert is not repeated — the notification store folds a
 * second one for the same item (or the same check) into the one already waiting.
 */
export async function checkReorder(itemId) {
  const Item = mongoose.models.Item;
  if (!Item || !mongoose.isValidObjectId(String(itemId))) return null;
  const item = await Item.findById(itemId).select('sku name reorderLevel minStock isActive').lean();
  const level = Number(item?.reorderLevel || 0) || Number(item?.minStock || 0);
  if (!item || item.isActive === false || !(level > 0)) return null;
  const { availableQty } = await import('./stockService.js');
  const a = await availableQty(item._id);
  if (!(a.free < level)) return null;
  return announce('Item.belowReorder', { _id: item._id, sku: item.sku, name: item.name, onHand: a.free, reorderLevel: level }, { module: 'inventory', severity: a.free <= 0 ? 'WARNING' : undefined });
}

export function checkReorderAsync(itemId) {
  checkReorder(itemId).catch((err) => logger.warn({ err }, '[stock] reorder alert failed'));
}

export async function alertDiscrepancy(result, actor) {
  const parts = [
    result.quantity?.length ? `${result.quantity.length} balance(s) differ from the ledger` : null,
    result.value?.length ? `${result.value.length} value(s) differ` : null,
    result.negative?.length ? `${result.negative.length} below zero` : null,
    result.overReserved?.length ? `${result.overReserved.length} reserved beyond stock` : null,
    result.reservedMismatch?.length ? `${result.reservedMismatch.length} reservation total(s) off` : null,
    result.missingBalance?.length ? `${result.missingBalance.length} ledger group(s) without a balance` : null,
    result.orphan?.length ? `${result.orphan.length} balance(s) for items no longer in the masters` : null,
  ].filter(Boolean);
  return announce('Stock.discrepancy', { number: 'Stock check', issues: result.issues, summary: parts.join(' · ') }, { module: 'inventory', actor, severity: 'WARNING', priority: 'HIGH' });
}

export default { checkReorder, checkReorderAsync, alertDiscrepancy };
