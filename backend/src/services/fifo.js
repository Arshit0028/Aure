import { StockBalance, StockLedgerEntry, Item } from "../models/index.js";
import { conflict, badRequest } from "../utils/errors.js";

/**
 * First in, first out.
 *
 * ── What was here before ──────────────────────────────────────────────────
 *
 * Balances were already per batch — `StockBalance` is keyed on
 * (item, warehouse, batchNo) — and each batch carried its own moving average.
 * What was missing was the part that makes batches worth keeping:
 *
 *   nothing chose a batch. An issue had to name one, and the screens did not,
 *   so everything landed in the unnamed batch ('') and the batch columns stayed
 *   empty however carefully goods were received.
 *
 *   nothing costed across batches. Two receipts of the same steel at ₹98 and
 *   ₹104 blended into one average, so a work order issued after the second
 *   receipt was costed at a price that was never paid for anything.
 *
 * ── What FIFO means here ──────────────────────────────────────────────────
 *
 * An issue takes from the oldest batch first, at that batch's own cost, and
 * moves to the next when it runs out. A single issue can therefore span
 * several batches at several rates, and the ledger records one entry per batch
 * rather than one averaged entry — because "37 kg at ₹98 and 13 kg at ₹104" is
 * what happened, and "50 kg at ₹99.56" is a summary of it that cannot be
 * audited back to a receipt.
 *
 * ── Why age is the receipt date, not the batch number ─────────────────────
 *
 * Batch numbers are a supplier's naming scheme and sort alphabetically at best.
 * The ledger knows when each batch first arrived, and that is the only ordering
 * that means what FIFO means.
 */

const round = (n, d = 6) => Number(Number(n || 0).toFixed(d));
const round2 = (n) => Number(Number(n || 0).toFixed(2));

/**
 * The batches holding this item here, oldest first.
 *
 * The first receipt per batch comes from the ledger. A batch with stock but no
 * IN entry — opening balances posted before the ledger existed, a correction —
 * sorts last rather than being dropped: it is real stock and refusing to issue
 * it because its paperwork is thin would be worse than the imprecision.
 */
export async function batchesFor(item, warehouse, { includeEmpty = false, session } = {}) {
  const balances = await StockBalance.find({
    item,
    warehouse,
    ...(includeEmpty ? {} : { quantity: { $gt: 0 } }),
  })
    .session(session || null)
    .lean();

  if (!balances.length) return [];

  const firstReceipts = await StockLedgerEntry.aggregate([
    { $match: { item: balances[0].item, warehouse: balances[0].warehouse, direction: "IN" } },
    { $group: { _id: { $ifNull: ["$batchNo", ""] }, firstAt: { $min: "$postedAt" } } },
  ]).session(session || null);

  const ageOf = new Map(firstReceipts.map((r) => [r._id || "", r.firstAt]));

  return balances
    .map((b) => ({
      batchNo: b.batchNo || "",
      quantity: round(b.quantity),
      avgCost: b.avgCost,
      valuation: b.valuation,
      receivedAt: ageOf.get(b.batchNo || "") || null,
    }))
    .sort(fifoOrder);
}

/**
 * batchesFor for many items in one store — the same lists in the same order, from two
 * reads instead of two per item (a work order's material check lists every component).
 */
export async function batchesForMany(items, warehouse) {
  const ids = [...new Set((items || []).map((i) => String(i)))];
  const out = new Map(ids.map((id) => [id, []]));
  if (!ids.length || !warehouse) return out;
  const balances = await StockBalance.find({ item: { $in: ids }, warehouse, quantity: { $gt: 0 } }).lean();
  if (!balances.length) return out;
  const stocked = [...new Map(balances.map((b) => [String(b.item), b.item])).values()];
  const firstReceipts = await StockLedgerEntry.aggregate([
    { $match: { item: { $in: stocked }, warehouse: balances[0].warehouse, direction: "IN" } },
    { $group: { _id: { item: "$item", batch: { $ifNull: ["$batchNo", ""] } }, firstAt: { $min: "$postedAt" } } },
  ]);
  const ageOf = new Map(firstReceipts.map((r) => [`${r._id.item}|${r._id.batch || ""}`, r.firstAt]));
  for (const b of balances) {
    out.get(String(b.item)).push({
      batchNo: b.batchNo || "",
      quantity: round(b.quantity),
      avgCost: b.avgCost,
      valuation: b.valuation,
      receivedAt: ageOf.get(`${b.item}|${b.batchNo || ""}`) || null,
    });
  }
  for (const list of out.values()) list.sort(fifoOrder);
  return out;
}

/** Issue order: earliest first receipt first; batches with no receipt date last, by batch number. */
export function fifoOrder(a, b) {
  if (a.receivedAt && b.receivedAt) return (new Date(a.receivedAt) - new Date(b.receivedAt)) || String(a.batchNo).localeCompare(String(b.batchNo));
  if (a.receivedAt) return -1;
  if (b.receivedAt) return 1;
  return String(a.batchNo).localeCompare(String(b.batchNo));
}

/**
 * Splits a quantity across batches, oldest first.
 *
 * Returns the plan without moving anything, so a caller can show it before
 * committing — "this issue will draw 37 from B-1041 at ₹98 and 13 from B-1102
 * at ₹104" is worth seeing before you agree to it, and it is the same list the
 * posting will use.
 */
export async function planIssue({ item, warehouse, quantity, preferBatch, session }) {
  const want = round(quantity);
  if (!(want > 0)) throw badRequest("Issue quantity must be greater than zero.");

  let batches = await batchesFor(item, warehouse, { session });

  /*
   * A named batch jumps the queue.
   *
   * FIFO is a costing convention, not a physical law, and a storekeeper who
   * can see the drum in front of them is a better authority on which one they
   * are opening. Honouring the choice and recording it beats a system that
   * insists the oldest batch was used when it visibly was not.
   */
  if (preferBatch) {
    const chosen = batches.find((b) => b.batchNo === preferBatch);
    if (!chosen) {
      throw conflict(`Batch ${preferBatch} has no stock of this item in that warehouse.`);
    }
    batches = [chosen, ...batches.filter((b) => b.batchNo !== preferBatch)];
  }

  const allocations = [];
  let remaining = want;

  for (const batch of batches) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, batch.quantity);
    if (take <= 0) continue;
    allocations.push({
      batchNo: batch.batchNo,
      quantity: round(take),
      unitCost: batch.avgCost,
      value: round2(take * batch.avgCost),
      receivedAt: batch.receivedAt,
    });
    remaining = round(remaining - take);
  }

  const available = round(batches.reduce((s, b) => s + b.quantity, 0));

  return {
    allocations,
    requested: want,
    allocated: round(want - remaining),
    short: round(remaining),
    available,
    /* The blended rate this issue works out at — for display only. The ledger
       keeps the per-batch entries, because those are the ones that reconcile. */
    effectiveRate: allocations.length
      ? round2(allocations.reduce((s, a) => s + a.value, 0) / round(want - remaining))
      : 0,
    spansBatches: allocations.length > 1,
  };
}

/**
 * What this item is worth here, batch by batch.
 *
 * The number a plant head asks for at month end, and the one a blended average
 * cannot give: which stock is old, what it cost, and what it is holding up in
 * working capital.
 */
export async function stockValue({ item, warehouse, session } = {}) {
  const filter = { quantity: { $ne: 0 } };
  if (item) filter.item = item;
  if (warehouse) filter.warehouse = warehouse;

  const balances = await StockBalance.find(filter)
    .populate("item", "sku name uom movingAverageCost lastPurchaseRate")
    .populate("warehouse", "code name")
    .session(session || null)
    .lean();

  const rows = balances.map((b) => ({
    item: b.item?._id,
    sku: b.item?.sku,
    name: b.item?.name,
    warehouse: b.warehouse?.code,
    batchNo: b.batchNo || "(unbatched)",
    quantity: round(b.quantity),
    unitCost: b.avgCost,
    value: round2(b.valuation),
    /* Gap between what this batch cost and what the item costs today. A large
       one on a large batch is money already spent at a price that has moved. */
    vsLatest: b.item?.lastPurchaseRate
      ? round2((b.avgCost - b.item.lastPurchaseRate) * b.quantity)
      : null,
  }));

  return {
    rows: rows.sort((a, b) => b.value - a.value),
    total: round2(rows.reduce((s, r) => s + r.value, 0)),
    batches: rows.length,
  };
}

/**
 * Records what a purchase cost, on the item.
 *
 * `movingAverageCost` already moved on every receipt, which is the right number
 * for valuing what is in the racks and the wrong one for answering "what does
 * this cost to buy today" — an average over a year of receipts lags the market
 * by exactly half that year. A quotation priced off it quietly loses money in a
 * rising market.
 *
 * So the last purchase price is kept alongside it, with who supplied it and
 * when. Both are true; they answer different questions and should not be the
 * same field.
 */
export async function recordPurchaseRate({ item, rate, supplier, reference, session }) {
  const value = Number(rate);
  if (!(value > 0)) return null;

  const doc = await Item.findById(item).select("lastPurchaseRate").session(session || null).lean();
  if (!doc) return null;

  const previous = doc.lastPurchaseRate ?? null;

  await Item.updateOne(
    { _id: item },
    {
      $set: {
        lastPurchaseRate: round2(value),
        lastPurchaseAt: new Date(),
        ...(supplier ? { lastPurchaseSupplier: supplier } : {}),
        ...(reference ? { lastPurchaseReference: reference } : {}),
        ...(previous != null ? { previousPurchaseRate: previous } : {}),
      },
    },
    session ? { session } : {},
  );

  return {
    rate: round2(value),
    previous,
    /* A jump worth someone's attention. Not enforced — a price can genuinely
       double — but a silent 40% move on a raw material is how a quotation
       written last week stops being profitable. */
    changePct: previous ? round2(((value - previous) / previous) * 100) : null,
  };
}

export default { batchesFor, planIssue, stockValue, recordPurchaseRate };
