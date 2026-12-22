import mongoose from 'mongoose';
import { assertCatalogueStockPair } from '../tenancy/plantScope.js';
import { StockLedgerEntry, StockBalance, Item, StockReservation } from '../models/index.js';
import { env } from '../config/env.js';
import { withTransaction } from '../config/db.js';
import { conflict, badRequest } from '../utils/errors.js';
import { recordAudit } from './audit.js';
import { remember, dependsOn } from './cache.js';

const round = (n, d = 6) => Number(Number(n || 0).toFixed(d));

/*
 * The balance row for (item, store, batch), created at zero when it does not exist yet. One atomic
 * upsert: the first receipt of a batch posted twice at once used to race find-then-create, and the
 * second insert failed on the unique key instead of adding to the row the first one made.
 */
async function loadBalance(item, warehouse, batchNo = '', session) {
  await assertCatalogueStockPair(item, warehouse, session);
  const key = { item, warehouse, batchNo: batchNo || '' };
  let bal = await StockBalance.findOne(key).session(session);
  if (!bal) {
    await StockBalance.updateOne(key, { $setOnInsert: { ...key, quantity: 0, reserved: 0, valuation: 0, avgCost: 0 } }, { upsert: true, session })
      .catch((e) => { if (e?.code !== 11000) throw e; });
    bal = await StockBalance.findOne(key).session(session);
  }
  return bal;
}

/**
 * Posts one stock movement line: writes an immutable ledger row and updates the
 * running balance in the same unit of work. Moving-average valuation is applied
 * on inbound movements; outbound movements consume at current average cost.
 */
/**
 * Issues a quantity across batches, oldest first.
 *
 * An OUT movement that names no batch used to land on the unnamed batch ('')
 * and cost at that batch's average — which meant careful receiving produced
 * batch records nothing ever drew from, and two receipts at ₹98 and ₹104
 * blended into a rate that was never paid for anything.
 *
 * This walks the batches in receipt order and posts one ledger entry per batch,
 * because "37 at ₹98 and 13 at ₹104" is what happened and "50 at ₹99.56" is a
 * summary of it that cannot be traced back to a receipt.
 *
 * `batchNo` still wins when given: a storekeeper looking at the drum in front
 * of them is a better authority than a date field, and recording their choice
 * beats insisting the oldest batch was used when it visibly was not.
 */
export async function issueFifo({
  item, warehouse, bin, quantity, batchNo, serialNo,
  movementType, referenceType, referenceId, referenceNumber, user, remarks, allowNegative
}, session = null) {
  if (!session) return withTransaction(s => issueFifo({ item, warehouse, bin, quantity, batchNo, serialNo, movementType, referenceType, referenceId, referenceNumber, user, remarks, allowNegative }, s));
  const { planIssue } = await import('./fifo.js');
  const plan = await planIssue({ item, warehouse, quantity, preferBatch: batchNo, session });

  const permitNegative = allowNegative ?? env.allowNegativeStock;
  if (plan.short > 0 && !permitNegative) {
    throw conflict(
      `Not enough stock across all batches. Available ${plan.available}, requested ${plan.requested}.`,
      { item: String(item), warehouse: String(warehouse), available: plan.available, requested: plan.requested }
    );
  }

  const entries = [];
  for (const alloc of plan.allocations) {
    entries.push(await postMovementLine({
      item, warehouse, bin, batchNo: alloc.batchNo, serialNo,
      direction: 'OUT', quantity: alloc.quantity, unitCost: alloc.unitCost,
      movementType, referenceType, referenceId, referenceNumber, user,
      remarks: plan.spansBatches
        ? `${remarks || ''}${remarks ? ' · ' : ''}FIFO ${alloc.batchNo || 'unbatched'} @ ${alloc.unitCost}`.trim()
        : remarks,
      allowNegative
    }, session));
  }

  /* Nothing allocated and negatives permitted: the shortfall still has to be
     posted, against the unnamed batch, or the issue silently does not happen. */
  if (plan.short > 0 && permitNegative) {
    entries.push(await postMovementLine({
      item, warehouse, bin, batchNo: batchNo || '', serialNo,
      direction: 'OUT', quantity: plan.short,
      movementType, referenceType, referenceId, referenceNumber, user,
      remarks: `${remarks || ''}${remarks ? ' · ' : ''}posted against negative stock`.trim(),
      allowNegative: true
    }, session));
  }

  return {
    entries,
    plan,
    /* What the issue actually cost, for the caller that has to write it onto a
       work order or a job. */
    totalValue: entries.reduce((s, e) => s + (e.value || 0), 0),
  };
}

export async function postMovementLine({
  item, warehouse, bin, batchNo = '', serialNo, direction, quantity, unitCost,
  movementType, referenceType, referenceId, referenceNumber, user, remarks,
  allowNegative
}, session = null) {
  if (!session) return withTransaction(s => postMovementLine({ item, warehouse, bin, batchNo, serialNo, direction, quantity, unitCost, movementType, referenceType, referenceId, referenceNumber, user, remarks, allowNegative }, s));
  if (!session.inTransaction()) throw conflict('Stock posting requires an active transaction');
  if (!item || !warehouse) throw badRequest('Stock movement needs an item and a warehouse');
  if (!['IN', 'OUT'].includes(direction) || !Number.isFinite(Number(quantity))) throw badRequest('Invalid movement direction or quantity');
  if (unitCost != null && (!Number.isFinite(Number(unitCost)) || Number(unitCost) < 0)) throw badRequest('Invalid unit cost');
  const q = round(quantity);
  if (!(q > 0)) throw badRequest('Movement quantity must be greater than zero');

  // Serialize all OUT/reservation operations for this item/warehouse, even across batches.
  if (direction === 'OUT') {
    await lockInventory(item, warehouse, session);
    const totals = await inventoryTotals(item, warehouse, session);
    if (totals.reserved > 0 && q > round(totals.quantity - totals.reserved)) {
      throw conflict('Insufficient unreserved stock; release or consume the matching reservation first', { free: round(totals.quantity - totals.reserved), requested: q });
    }
  }
  const bal = await loadBalance(item, warehouse, batchNo, session);
  const permitNegative = allowNegative ?? env.allowNegativeStock;

  let cost = unitCost;
  if (cost == null) {
    const itemDoc = await Item.findById(item).select('movingAverageCost standardCost').session(session).lean();
    cost = bal.avgCost || itemDoc?.movingAverageCost || itemDoc?.standardCost || 0;
  }
  cost = round(cost);

  let newQty;
  let newValuation;

  if (direction === 'IN') {
    newQty = round(bal.quantity + q);
    newValuation = round(bal.valuation + q * cost, 2);
  } else {
    newQty = round(bal.quantity - q);
    if (newQty < 0 && !permitNegative) {
      throw conflict(`Not enough stock. Available ${bal.quantity}, requested ${q}.`, {
        item: String(item), warehouse: String(warehouse), batchNo, available: bal.quantity, requested: q
      });
    }
    cost = bal.quantity > 0 ? round(bal.valuation / bal.quantity) : cost;
    newValuation = newQty === 0 ? 0 : round(bal.valuation - q * cost, 2);
  }

  const avgCost = newQty > 0 ? round(newValuation / newQty) : (direction === 'IN' ? cost : bal.avgCost);

  const [entry] = await StockLedgerEntry.create([{
    item, warehouse, bin, batchNo: batchNo || undefined, serialNo,
    direction,
    quantity: q,
    signedQuantity: direction === 'IN' ? q : -q,
    unitCost: cost,
    value: direction === 'OUT' ? round(bal.valuation - newValuation, 2) : round(newValuation - bal.valuation, 2),
    balanceAfter: newQty,
    valuationAfter: newValuation,
    movementType,
    referenceType, referenceId, referenceNumber,
    postedBy: user?._id || (mongoose.isValidObjectId(user) ? user : undefined),
    postedAt: new Date(),
    remarks
  }], session ? { session } : {});

  bal.quantity = newQty;
  bal.valuation = newValuation;
  bal.avgCost = avgCost;
  bal.lastMovementAt = new Date();
  await bal.save({ session });

  // Keep the item's moving average in sync for costing and reporting.
  if (direction === 'IN') {
    const rows = await StockBalance.find({ item, quantity: { $gt: 0 } }).select('quantity valuation').setOptions({ skipPlantScope: true }).session(session).lean();
    const total = rows.reduce((a, b) => ({ q: a.q + b.quantity, v: a.v + b.valuation }), { q: 0, v: 0 });
    if (total.q > 0) await Item.updateOne({ _id: item }, { $set: { movingAverageCost: round(total.v / total.q) } }, { session });
  } else if (process.env.NODE_ENV !== 'test') {
    /* Once the issue is committed: tell purchase and the store if it took the item below its reorder level. */
    const [{ afterCommit }, { checkReorderAsync }] = await Promise.all([import('./realtime.js'), import('./stockAlerts.js')]);
    afterCommit(session, () => checkReorderAsync(item));
  }

  return entry;
}

/**
 * Takes stock out of a store. A named batch is taken from exactly that batch; with no batch named
 * it draws FIFO across the batches (issueFifo). Receipts are batched (a GRN line's batch defaults
 * to the GRN number), so posting an unnamed OUT against the unnamed batch refused stock that was
 * plainly there — transfers, adjustments, purchase returns and counts all did. Returns the ledger
 * entries, one per batch drawn, each with the batch and the cost it left at.
 */
export async function postOutbound(line, session = null) {
  if (line.batchNo) return [await postMovementLine({ ...line, direction: 'OUT' }, session)];
  const out = await issueFifo({ ...line }, session);
  return out.entries;
}

/**
 * Material issued against a work order uses up its reservation (made at release). Without this the
 * reservation stayed at its full size until the work order closed, so stock already issued was
 * still counted as reserved and "free" stock was under-stated by the same amount a second time.
 */
export async function consumeReservation({ referenceType = 'WorkOrder', referenceId, item, warehouse, quantity }, session = null) {
  if (!session) return withTransaction(s => consumeReservation({ referenceType, referenceId, item, warehouse, quantity }, s));
  if (!warehouse) throw badRequest('Reservation consumption must identify its source warehouse');
  let left = round(quantity);
  if (!(left > 0) || !referenceId) return 0;
  const rows = await StockReservation.find({ referenceType, referenceId, item, warehouse, status: 'ACTIVE' }).sort({ createdAt: 1 }).session(session);
  let used = 0;
  for (const r of rows) {
    if (!(left > 0)) break;
    const open = round(r.quantity - (r.consumed || 0));
    if (!(open > 0)) continue;
    const take = Math.min(open, left);
    r.consumed = round((r.consumed || 0) + take);
    if (r.consumed >= r.quantity - 1e-9) r.status = 'CONSUMED';
    await r.save({ session });
    const bal = await loadBalance(r.item, r.warehouse, '', session);
    if (round(bal.reserved || 0) < take) throw conflict('Reservation balance differs from open reservation; reconcile before issuing');
    bal.reserved = round((bal.reserved || 0) - take);
    await bal.save({ session });
    left = round(left - take);
    used = round(used + take);
  }
  return used;
}

export async function postMovement(lines, context, session = null) {
  if (!session) return withTransaction(s => postMovement(lines, context, s));
  const entries = [];
  for (const line of lines) {
    entries.push(await postMovementLine({ ...line, ...context }, session));
  }
  await recordAudit({
    action: 'POST', module: 'inventory',
    entityType: context.referenceType, entityId: context.referenceId, entityNumber: context.referenceNumber,
    actor: context.user, message: `Posted ${entries.length} stock movement line(s)`
  }, session);
  return entries;
}

/**
 * Stock of an item, optionally in one store and one batch.
 *
 * No batch given → every batch. This used to read only the unnamed batch, so
 * anything received with a batch (a GRN line's batch / the GRN number) counted
 * as zero free on the shortage list, material check and issue screens — while
 * the issue itself draws FIFO across all batches and would have succeeded.
 */
export const UNUSABLE_STORE_TYPES = ['SCRAP', 'QUARANTINE', 'WIP'];

/* The scrap / quarantine / WIP stores, every plant's: the stock read beside it is plant-scoped
   already, so one list serves every user. Cached a minute, and out the moment a store changes. */
dependsOn('stock:unusable-stores', ['Warehouse']);
const SYS = { skipPlantScope: true, skipOwnerScope: true, skipDivisionScope: true };
async function unusableStoreIds() {
  const Warehouse = mongoose.models.Warehouse;
  if (!Warehouse) return [];
  const ids = await remember('stock:unusable-stores', 'all', 60, async () =>
    (await Warehouse.find({ type: { $in: UNUSABLE_STORE_TYPES } }).select('_id').setOptions(SYS).lean()).map((w) => String(w._id)));
  return ids.map((id) => new mongoose.Types.ObjectId(id));
}
export async function availableQty(item, warehouse, batchNo) {
  const filter = { item };
  if (batchNo != null && batchNo !== '') filter.batchNo = batchNo;
  if (warehouse) filter.warehouse = warehouse;
  else {
    /* "Any store" means any store material can be issued from — not rejected
       (scrap), held (quarantine) or already on the shop floor (WIP). */
    const unusable = await unusableStoreIds();
    if (unusable.length) filter.warehouse = { $nin: unusable };
  }
  const rows = await StockBalance.find(filter).lean();
  const quantity = rows.reduce((s, r) => s + r.quantity, 0);
  const reserved = rows.reduce((s, r) => s + (r.reserved || 0), 0);
  return { quantity: round(quantity), reserved: round(reserved), free: round(quantity - reserved) };
}

/**
 * availableQty for many items at once — the same figures (every batch, usable stores when no
 * warehouse is named), from one stock read instead of two queries per item. Map item id → figures.
 */
export async function availableQtyMany(items, warehouse) {
  /* Ids only: a missing item (null, a deleted product) has no stock and must not break the read. */
  const ids = [...new Set((items || []).map((i) => String(i?._id ?? i ?? '')).filter((id) => mongoose.isValidObjectId(id)))];
  const out = new Map(ids.map((id) => [id, { quantity: 0, reserved: 0, free: 0 }]));
  if (!ids.length) return out;
  const filter = { item: { $in: ids } };
  if (warehouse) filter.warehouse = warehouse;
  else {
    const unusable = await unusableStoreIds();
    if (unusable.length) filter.warehouse = { $nin: unusable };
  }
  const sums = new Map();
  for (const r of await StockBalance.find(filter).lean()) {
    const k = String(r.item);
    const a = sums.get(k) || { quantity: 0, reserved: 0 };
    a.quantity += r.quantity;
    a.reserved += r.reserved || 0;
    sums.set(k, a);
  }
  for (const [k, a] of sums) out.set(k, { quantity: round(a.quantity), reserved: round(a.reserved), free: round(a.quantity - a.reserved) });
  return out;
}

async function lockInventory(item, warehouse, session) {
  const anchor = await loadBalance(item, warehouse, '', session);
  await StockBalance.updateOne({ _id: anchor._id }, { $inc: { postingVersion: 1 } }, { session });
}
async function inventoryTotals(item, warehouse, session) {
  const rows = await StockBalance.find({ item, warehouse }).select('quantity reserved').session(session).lean();
  return rows.reduce((a, b) => ({ quantity: a.quantity + Number(b.quantity || 0), reserved: a.reserved + Number(b.reserved || 0) }), { quantity: 0, reserved: 0 });
}
export async function reserveStock({ item, warehouse, quantity, referenceType, referenceId, referenceNumber }, session = null) {
  if (!session) return withTransaction(s => reserveStock({ item, warehouse, quantity, referenceType, referenceId, referenceNumber }, s));
  quantity = round(quantity);
  if (!item || !warehouse || !referenceId || !Number.isFinite(quantity) || quantity <= 0) throw badRequest('Invalid stock reservation');
  await lockInventory(item, warehouse, session);
  const totals = await inventoryTotals(item, warehouse, session);
  if (quantity > round(totals.quantity - totals.reserved)) throw conflict('Insufficient free stock to reserve', { free: round(totals.quantity - totals.reserved), requested: quantity });
  const bal = await loadBalance(item, warehouse, '', session);
  bal.reserved = round((bal.reserved || 0) + quantity);
  await bal.save({ session });
  const [res] = await StockReservation.create([{ item, warehouse, quantity, referenceType, referenceId, referenceNumber }], session ? { session } : {});
  return res;
}

export async function releaseReservation(referenceType, referenceId, session = null) {
  if (!session) return withTransaction(s => releaseReservation(referenceType, referenceId, s));
  const rows = await StockReservation.find({ referenceType, referenceId, status: 'ACTIVE' }).session(session);
  for (const r of rows) {
    const bal = await loadBalance(r.item, r.warehouse, '', session);
    bal.reserved = round(Math.max(0, (bal.reserved || 0) - (r.quantity - r.consumed)));
    await bal.save({ session });
    r.status = 'RELEASED';
    await r.save({ session });
  }
  return rows.length;
}

export async function stockSnapshot({ warehouse, itemType, materialGroup, compact = false } = {}) {
  const match = {};
  if (warehouse) match.warehouse = warehouse;
  /* Group filter: "none" = items with no group yet; otherwise the group's items only. */
  if (materialGroup) {
    const Item = mongoose.models.Item;
    const f = materialGroup === 'none' ? { $or: [{ materialGroup: null }, { materialGroup: { $exists: false } }] } : { materialGroup };
    match.item = { $in: (await Item.find(f).select('_id').lean()).map((i) => i._id) };
  }
  // The batch screen only needs group names for the visible page. Keep the
  // original populated document shape for exports and other unpaged callers.
  const balances = StockBalance.find(match);
  if (compact) balances.select('item warehouse batchNo quantity reserved avgCost valuation lastMovementAt');
  const rows = await balances
    .populate(compact ? { path: 'item', select: 'sku name type materialGroup' } : {
      path: 'item', select: 'sku name type reorderLevel minStock uom materialGroup',
      populate: { path: 'materialGroup', select: 'code name' },
    })
    .populate('warehouse', 'code name').lean();
  const out = rows.filter((r) => r.item && (!itemType || r.item.type === itemType));
  await addFifoPosition(out);
  return out;
}

/*
 * Which batch is being used now. Per item and store, batches holding stock are
 * put in the same order an issue draws them (fifo.fifoOrder: oldest first
 * receipt first), so rank 1 is the batch the next issue takes from. Each row
 * also gets its first receipt date and when it was last issued from.
 */
async function addFifoPosition(rows) {
  if (!rows.length) return;
  const { fifoOrder } = await import('./fifo.js');
  const items = [...new Set(rows.map((r) => String(r.item._id)))].map((x) => new mongoose.Types.ObjectId(x));
  const dates = await StockLedgerEntry.aggregate([
    { $match: { item: { $in: items } } },
    { $group: {
      _id: { item: '$item', warehouse: '$warehouse', batch: { $ifNull: ['$batchNo', ''] } },
      firstIn: { $min: { $cond: [{ $eq: ['$direction', 'IN'] }, '$postedAt', null] } },
      lastOut: { $max: { $cond: [{ $eq: ['$direction', 'OUT'] }, '$postedAt', null] } },
    } },
  ]);
  const key = (i, w, b) => `${i}|${w}|${b || ''}`;
  const dateOf = new Map(dates.map((d) => [key(d._id.item, d._id.warehouse, d._id.batch), d]));
  const groups = new Map();
  for (const r of rows) {
    const d = dateOf.get(key(r.item._id, r.warehouse?._id || r.warehouse, r.batchNo));
    r.receivedAt = d?.firstIn || null;
    r.lastIssuedAt = d?.lastOut || null;
    if (!(Number(r.quantity) > 0)) continue;
    const g = `${r.item._id}|${r.warehouse?._id || r.warehouse}`;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(r);
  }
  for (const list of groups.values()) {
    list.sort((a, b) => fifoOrder({ receivedAt: a.receivedAt, batchNo: a.batchNo || '' }, { receivedAt: b.receivedAt, batchNo: b.batchNo || '' }));
    list.forEach((r, i) => { r.fifo = { rank: i + 1, of: list.length, issuingNow: i === 0 }; });
  }
}
