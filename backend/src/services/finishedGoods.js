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
  const { quarantine } = await resolveStores({ plant: plant || wo?.plant });

  if (!quarantine) {
    return {
      warehouse: wo?.warehouseTarget,
      quarantined: false,
      reason:
        "No quarantine warehouse is configured, so output posts straight to the target store. " +
        "Create a warehouse of type QUARANTINE to hold output until final inspection passes.",
    };
  }

  return {
    warehouse: quarantine._id,
    quarantined: true,
    reason: "Output is held in quarantine until a final inspection accepts it.",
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
    .select("number item quantity producedQty plant releasedToFgQty")
    .populate("item", "sku name")
    .lean();
  if (!wo) throw notFound("Work order not found");

  const { quarantine, fg } = await resolveStores({ plant: wo.plant });
  if (!quarantine) return { wo, configured: false };

  const held = await StockBalance.findOne({ item: wo.item?._id || wo.item, warehouse: quarantine._id }).lean();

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
    quarantine: { _id: quarantine._id, code: quarantine.code },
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
     ago are now shippable. */
  announceAsync("WorkOrder.releasedToFg", { ...wo, releasedToFgQty: want }, { actor });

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
  resolveStores,
  gateConfigured,
  outputWarehouseFor,
  quarantineStatus,
  releaseToFinishedGoods,
  assertDispatchableFrom,
};
