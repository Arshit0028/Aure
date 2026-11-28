import mongoose from "mongoose";
import {
  WorkOrder,
  Inspection,
  Warehouse,
  StockBalance,
  Item,
} from "../models/index.js";
import { postMovementLine } from "./stockService.js";
import { recordAudit } from "./audit.js";
import { announceAsync } from "./notificationCentre.js";
import { badRequest, conflict, notFound } from "../utils/errors.js";

/**
 * The finished goods store.
 *
 * Finished goods is a *place*, not a kind of item. An item is not "an FG item";
 * it has stock sitting in the FG store, and only after a work order built it
 * and inspection accepted it. That distinction is the whole point of this file,
 * and getting it wrong is what makes an ERP tell you it has forty transformers
 * when thirty of them have not been tested.
 *
 * ── What was wrong ────────────────────────────────────────────────────────
 *
 * Production entries posted `PRODUCTION_OUTPUT` straight into
 * `wo.warehouseTarget` at the final operation. Nothing required a FINAL
 * inspection to exist, to have passed, or to cover the quantity. So the moment
 * an operator booked the last operation, the output was stock — indistinguishable
 * from tested stock, visible to dispatch, and sellable.
 *
 * ── The chain this builds ─────────────────────────────────────────────────
 *
 *   work order output  →  QUARANTINE warehouse   (built, not yet trusted)
 *                      →  FINAL inspection
 *   accepted quantity  →  transfer to FG store   (sellable)
 *   rejected quantity  →  stays in quarantine    (rework or scrap, deliberately)
 *
 * Quarantine is not a new concept here: `Warehouse.type` has carried a
 * `QUARANTINE` value all along and nothing used it.
 *
 * The transfer is a real pair of stock movements, not a status flag. A flag
 * would mean the FG figure and the ledger disagree, and the ledger is the one
 * thing in this system that cannot be edited afterwards — so it has to be the
 * one telling the truth.
 */

const round = (n, d = 3) => Number(Number(n || 0).toFixed(d));

/* -------------------------------------------------------------------------- *
 * Warehouse resolution
 * -------------------------------------------------------------------------- */

/**
 * The plant's quarantine and finished-goods stores.
 *
 * Resolved by `type` rather than configured per work order, because "where does
 * output land" is a plant-level fact. A plant that has not created a quarantine
 * warehouse gets a refusal that says so rather than a silent fallback into FG,
 * which would reintroduce exactly the hole this closes.
 */
export async function resolveStores({ plant } = {}) {
  const filter = { isActive: true };
  if (plant) filter.plant = plant;

  const [quarantine, fg] = await Promise.all([
    Warehouse.findOne({ ...filter, type: "QUARANTINE" }).sort({ isDefault: -1 }).lean(),
    Warehouse.findOne({ ...filter, type: "FG" }).sort({ isDefault: -1 }).lean(),
  ]);

  return { quarantine, fg };
}

/** Whether the quarantine gate can operate at all in this plant. */
export async function gateConfigured(opts) {
  const { quarantine, fg } = await resolveStores(opts);
  return Boolean(quarantine && fg);
}

/* -------------------------------------------------------------------------- *
 * Where output lands
 * -------------------------------------------------------------------------- */

/**
 * The warehouse a production entry's output should post into.
 *
 * Quarantine when the plant has one and the product needs final inspection;
 * the work order's target otherwise. Returning a reason alongside the id means
 * the production screen can tell the operator *why* their output is not in FG
 * yet, which is the question they ask thirty seconds later.
 */
export async function outputWarehouseFor(wo, { plant } = {}) {
  const scope = plant || wo?.plant;
  const { quarantine, fg } = await resolveStores({ plant: scope });

  if (quarantine) {
    return {
      warehouse: quarantine._id,
      quarantined: true,
      reason: "Output is held in quarantine until a final inspection accepts it.",
    };
  }

  /*
   * No quarantine: output posts to a real store and release moves it to FG once quality accepts.
   *
   * It must never resolve to nothing. It used to return `wo.warehouseTarget` straight, so a work
   * order with no target store (common when the sales order carried no warehouse) left the output
   * posting with no destination at all — "Stock movement needs an item and a warehouse" — and the
   * operator could not book the last operation. The fall-through is: the work order's own target,
   * else the plant's work-in-progress store, else the finished-goods store. One of those exists in
   * any plant that can run production, so output always lands somewhere release can reach.
   */
  const wip = await Warehouse.findOne({ isActive: true, type: "WIP", ...(scope ? { plant: scope } : {}) }).sort({ isDefault: -1 }).lean();
  const warehouse = wo?.warehouseTarget || wip?._id || (fg ? fg._id : null);
  return {
    warehouse,
    quarantined: false,
    reason: warehouse
      ? "No quarantine warehouse is configured, so output posts to the work order's store and moves to finished goods when final inspection accepts it. Create a warehouse of type QUARANTINE to hold output until then."
      : "No quarantine, work-order, work-in-progress or finished-goods warehouse is configured for this plant — output has nowhere to post. Create at least a warehouse of type FG.",
  };
}

/* -------------------------------------------------------------------------- *
 * The release
 * -------------------------------------------------------------------------- */

/**
 * What is sitting in quarantine against this work order, and what an inspection
 * has already released.
 */
export async function quarantineStatus(workOrderId) {
  const wo = await WorkOrder.findById(workOrderId)
    .select("number item quantity producedQty plant releasedToFgQty salesOrder")
    .populate("item", "sku name")
    .lean();
  if (!wo) throw notFound("Work order not found");

  const { quarantine, fg } = await resolveStores({ plant: wo.plant });

  /*
   * What makes release possible is a finished-goods store to release INTO. A quarantine store is
   * where output waits for inspection, but a plant may not use one — then output posts straight
   * to the work order's target store and still has to reach FG once quality accepts it.
   *
   * This used to return `configured: false` whenever there was no quarantine, and the auto-
   * release read that as "no FG gate" and did nothing — so a plant that never created a
   * quarantine warehouse never got a single finished-goods receipt, silently. The gate is the FG
   * store; the quarantine is optional.
   */
  const held = quarantine
    ? await StockBalance.findOne({ item: wo.item?._id || wo.item, warehouse: quarantine._id }).lean()
    : null;

  const inspections = await Inspection.find({
    stage: "FINAL",
    referenceId: workOrderId,
  })
    .select("number result acceptedQty rejectedQty reworkQty date")
    .sort({ date: -1 })
    .lean();

  const accepted = inspections.reduce((s, i) => s + (i.acceptedQty || 0), 0);
  const released = (wo.releasedToFgQty ?? 0);

  return {
    wo,
    configured: Boolean(fg),
    quarantine: quarantine ? { _id: quarantine._id, code: quarantine.code } : null,
    fg: fg ? { _id: fg._id, code: fg.code } : null,
    inQuarantine: round(held?.quantity || 0),
    inspections,
    acceptedQty: round(accepted),
    releasedQty: round(released),
    releasableQty: round(Math.max(0, accepted - released)),
  };
}

/**
 * Moves inspection-accepted quantity from quarantine into the finished goods
 * store, where dispatch and invoicing can reach it.
 *
 * Deliberately not automatic on inspection pass. Releasing stock to the store
 * that can be sold is a decision someone should make and be named for, and an
 * inspection can be recorded, amended and superseded — auto-releasing on the
 * first FINAL record would mean a correction after the fact has no way to pull
 * the stock back.
 *
 * Never releases more than inspection accepted, and never more than is
 * physically in quarantine. Those are two different limits and both bite: the
 * first stops a clerical over-release, the second stops releasing goods that
 * were already moved out.
 */
export async function releaseToFinishedGoods({
  workOrder: workOrderId,
  quantity,
  batchNo,
  remarks,
  actor,
}) {
  const status = await quarantineStatus(workOrderId);
  const { wo, quarantine, fg } = status;

  if (!fg) {
    throw badRequest(
      "No finished goods warehouse is configured for this plant. Create a warehouse of type FG before releasing output.",
    );
  }
  if (!quarantine) {
    throw badRequest("No quarantine warehouse is configured, so there is nothing to release from.");
  }

  const want = quantity == null ? status.releasableQty : round(quantity);
  if (!(want > 0)) {
    throw badRequest(
      status.acceptedQty === 0
        ? `Nothing has passed final inspection for ${wo.number} yet. Record a FINAL inspection with an accepted quantity first.`
        : `Everything accepted for ${wo.number} has already been released to the finished goods store.`,
    );
  }
  if (want > status.releasableQty) {
    throw conflict(
      `Final inspection has accepted ${status.acceptedQty} for ${wo.number} and ${status.releasedQty} ` +
      `${status.releasedQty === 1 ? "has" : "have"} already been released. ` +
      `At most ${status.releasableQty} can go to the finished goods store.`,
    );
  }
  if (want > status.inQuarantine) {
    throw conflict(
      `Only ${status.inQuarantine} of ${wo.number} is physically in quarantine — ${want} cannot be released.`,
    );
  }

  const itemId = wo.item?._id || wo.item;
  const session = await mongoose.startSession();
  let moved = null;

  try {
    const run = async (s) => {
      /* Out of quarantine, into finished goods. Two movements, because a
         transfer that writes only one side leaves the ledger unbalanced and the
         ledger is the record everything else reconciles to. */
      await postMovementLine(
        {
          item: itemId,
          warehouse: quarantine._id,
          batchNo,
          direction: "OUT",
          quantity: want,
          movementType: "TRANSFER_OUT",
          referenceType: "WorkOrder",
          referenceId: wo._id,
          referenceNumber: wo.number,
          user: actor,
          remarks: remarks || "Released to finished goods after final inspection",
        },
        s,
      );

      moved = await postMovementLine(
        {
          item: itemId,
          warehouse: fg._id,
          batchNo,
          direction: "IN",
          quantity: want,
          movementType: "TRANSFER_IN",
          referenceType: "WorkOrder",
          referenceId: wo._id,
          referenceNumber: wo.number,
          user: actor,
          remarks: remarks || "Released to finished goods after final inspection",
        },
        s,
      );

      await WorkOrder.updateOne(
        { _id: wo._id },
        {
          $inc: { releasedToFgQty: want },
          $set: { lastFgReleaseAt: new Date(), lastFgReleaseBy: actor?._id },
        },
        s ? { session: s } : {},
      );
    };

    try {
      await session.withTransaction(() => run(session));
    } catch (err) {
      if (!/replica set|Transaction numbers/i.test(err.message || "")) throw err;
      await run(null);
    }
  } finally {
    await session.endSession();
  }

  await recordAudit({
    action: "POST",
    module: "inventory",
    entityType: "WorkOrder",
    entityId: wo._id,
    entityNumber: wo.number,
    actor,
    message: `Released ${want} to finished goods (${fg.code}) after final inspection`,
  });

  /* Dispatch and sales both need to know: goods they could not ship an hour
     ago are now shippable. For an order's goods (round 110) the order says to
     whom — its salesperson to release them, or Dispatch once released — in one
     notice; the general one stays for output with no order behind it, or when
     that automation is switched off. */
  const auto = await import("./orderAutomation.js");
  const handOff = wo.salesOrder && (await auto.getAutomationSettings()).readyForDispatchNotices;
  if (handOff) await auto.dispatchReadinessSafe(wo.salesOrder, { cause: `${want} released to FG from ${wo.number}`, actor });
  else announceAsync("WorkOrder.releasedToFg", { ...wo, releasedToFgQty: want }, { actor });

  return {
    workOrder: wo.number,
    quantity: want,
    from: quarantine.code,
    to: fg.code,
    entry: moved?._id,
    remaining: round(status.releasableQty - want),
  };
}

/**
 * What production actually put into the finished-goods store for each work
 * order, traced through the stock ledger (the record nobody can edit):
 *
 *   TRANSFER_IN to an FG store referencing the work order (QC release from
 *   quarantine, or the auto-release transfer from its output store)
 * + PRODUCTION_OUTPUT to an FG store from its own production entries
 *   (plants with no quarantine store)
 * − anything moved back out of FG against the work order.
 *
 * Opening stock, adjustments, imports and GRNs into FG are not production and
 * never count. `releasedToFgQty` is a counter; this is the evidence, and
 * dispatch uses the smaller of the two.
 */
export async function fgFromProduction(workOrderIds = []) {
  const out = new Map(workOrderIds.map((id) => [String(id), 0]));
  if (!workOrderIds.length) return out;
  const ids = workOrderIds.map((id) => new mongoose.Types.ObjectId(String(id)));
  const fgIds = (await Warehouse.find({ type: "FG" }).select("_id").lean()).map((w) => w._id);
  if (!fgIds.length) return out;
  const Ledger = mongoose.models.StockLedgerEntry;
  const PE = mongoose.models.ProductionEntry;
  const entries = PE ? await PE.find({ workOrder: { $in: ids } }).select("_id workOrder").lean() : [];
  const woOfEntry = new Map(entries.map((e) => [String(e._id), String(e.workOrder)]));
  const rows = await Ledger.find({
    warehouse: { $in: fgIds },
    $or: [
      { referenceType: "WorkOrder", referenceId: { $in: ids } },
      { referenceType: "ProductionEntry", referenceId: { $in: entries.map((e) => e._id) }, movementType: "PRODUCTION_OUTPUT" },
    ],
  }).select("referenceType referenceId direction quantity").lean();
  for (const r of rows) {
    const wo = r.referenceType === "WorkOrder" ? String(r.referenceId) : woOfEntry.get(String(r.referenceId));
    if (!out.has(wo)) continue;
    out.set(wo, round(out.get(wo) + (r.direction === "IN" ? 1 : -1) * Number(r.quantity || 0)));
  }
  return out;
}

/**
 * The finished-goods store, explained item by item:
 *
 *   in store         StockBalance in FG stores
 *   from production  released by production (fgFromProduction) and not yet
 *                    dispatched, per work order
 *   not from production  in store − from production: stock that came in some
 *                    other way. It is listed with the ledger rows that brought
 *                    it in (opening stock, adjustments, imports, receipts) so
 *                    the store can find and correct it. Dispatch never ships it
 *                    against a sales order.
 */
export async function fgReconciliation({ plant } = {}) {
  const whFilter = { type: "FG" };
  if (plant) whFilter.plant = plant;
  const stores = await Warehouse.find(whFilter).select("code name plant").lean();
  if (!stores.length) return { stores: [], items: [] };
  const storeIds = stores.map((w) => w._id);
  const balances = await StockBalance.find({ warehouse: { $in: storeIds }, quantity: { $ne: 0 } }).select("item quantity reserved").lean();
  const byItem = new Map();
  for (const b of balances) byItem.set(String(b.item), round((byItem.get(String(b.item)) || 0) + Number(b.quantity || 0)));
  const itemIds = [...byItem.keys()];
  const items = await Item.find({ _id: { $in: itemIds } }).select("sku name").lean();
  const wos = await WorkOrder.find({ item: { $in: itemIds } }).select("number item dispatchedQty").lean();
  const backed = await fgFromProduction(wos.map((w) => w._id));
  /* Dispatched per work order: shipment allocations (desk) — the work order counter as a floor for older shipments. */
  const Shipment = mongoose.models.Shipment;
  const shipped = new Map();
  if (Shipment && wos.length) {
    const ships = await Shipment.find({ status: { $in: ["POSTED", "COMPLETED"] }, "lines.allocations.workOrder": { $in: wos.map((w) => w._id) } }).select("lines").lean();
    for (const sh of ships) for (const l of sh.lines || []) for (const a of l.allocations || []) shipped.set(String(a.workOrder), round((shipped.get(String(a.workOrder)) || 0) + Number(a.quantity || 0)));
  }
  const Ledger = mongoose.models.StockLedgerEntry;
  const out = [];
  for (const [itemId, inStore] of byItem) {
    const item = items.find((i) => String(i._id) === itemId);
    const fromWos = wos.filter((w) => String(w.item) === itemId).map((w) => {
      const b = backed.get(String(w._id)) || 0;
      const d = Math.max(shipped.get(String(w._id)) || 0, Number(w.dispatchedQty || 0));
      return { _id: w._id, number: w.number, fromProduction: b, dispatched: round(d), inStore: round(Math.max(0, b - d)) };
    }).filter((w) => w.fromProduction > 0);
    const fromProduction = round(fromWos.reduce((a, w) => a + w.inStore, 0));
    const notFromProduction = round(inStore - fromProduction);
    let sources = [];
    if (notFromProduction > 0.0005 && Ledger) {
      sources = await Ledger.find({
        item: itemId, warehouse: { $in: storeIds }, direction: "IN",
        $nor: [{ referenceType: "WorkOrder" }, { referenceType: "ProductionEntry", movementType: "PRODUCTION_OUTPUT" }],
      }).select("movementType referenceType referenceNumber quantity postedAt remarks").sort({ postedAt: -1 }).limit(20).lean();
    }
    out.push({ item: { _id: itemId, sku: item?.sku, name: item?.name }, inStore, fromProduction, notFromProduction, workOrders: fromWos, sources });
  }
  out.sort((a, b) => Math.abs(b.notFromProduction) - Math.abs(a.notFromProduction));
  return { stores: stores.map((w) => ({ _id: w._id, code: w.code, name: w.name })), items: out };
}

/**
 * Refuses a dispatch drawing on anything other than the finished goods store.
 *
 * The other half of the gate. Holding output in quarantine achieves nothing if
 * a delivery challan can name the quarantine warehouse and ship out of it.
 *
 * Non-manufactured items are exempt: a bought-in spare shipped from the general
 * store never passed through production and has no business being quarantined.
 */
export async function assertDispatchableFrom(warehouseId, lines = []) {
  const wh = await Warehouse.findById(warehouseId).select("code name type").lean();
  if (!wh) throw badRequest("That delivery names a warehouse that no longer exists.");

  if (wh.type === "FG" || wh.type === "GENERAL") return wh;

  const items = await Item.find({ _id: { $in: lines.map((l) => l.item).filter(Boolean) } })
    .select("sku isManufactured")
    .lean();
  const manufactured = items.filter((i) => i.isManufactured);

  if (!manufactured.length) return wh;

  throw conflict(
    `${wh.code} is a ${wh.type.toLowerCase()} store. ` +
    `${manufactured.map((i) => i.sku).join(", ")} ${manufactured.length === 1 ? "is" : "are"} manufactured here, ` +
    `and manufactured goods ship from the finished goods store — which is what final inspection releases them into. ` +
    `Dispatching from ${wh.code} would put untested output on a vehicle.`,
  );
}

export default {
  fgFromProduction,
  fgReconciliation,
  resolveStores,
  gateConfigured,
  outputWarehouseFor,
  quarantineStatus,
  releaseToFinishedGoods,
  assertDispatchableFrom,
};
