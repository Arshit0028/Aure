import { WorkOrder } from "../models/index.js";
import { availableQty } from "./stockService.js";

/**
 * The storekeeper's work list.
 *
 * Everything needed to issue material against a work order's BOM already
 * existed — `materialCheck`, `issueMaterial`, `raiseRequisition`, the screen
 * behind them. What did not exist was a way for a storekeeper to find any of it.
 * The material screen is reachable only from the work order, the work order is
 * reachable only from Production, and the Store module's navigation offered
 * stock, movements, gate entries and masters: everything except the job that
 * takes most of the day.
 *
 * So this is the front door, and it answers the question the storekeeper
 * actually arrives with — not "show me work order 47" but "what is waiting on
 * me". That is a different query, and it is why a nav link on its own would not
 * have been enough: `/workflow/work-orders/:id/material` needs an id, and the
 * store does not know which ids are theirs.
 *
 * ── Which work orders count ───────────────────────────────────────────────
 *
 * One with a BOM attached, not finished, not cancelled, and with at least one
 * component still owed. Work orders still in engineering are excluded by
 * default: `materialCheck` already refuses to raise a requisition before
 * engineering is done, because the BOM may still change, and issuing against a
 * BOM that is about to change is the same mistake one step earlier. The filter
 * is a parameter rather than a rule, because a plant that issues long-lead
 * material early has a real reason to.
 */

const round = (n, d = 3) => Number(Number(n || 0).toFixed(d));

/** Stages where material is the store's business. */
const MATERIAL_STAGES = [
  "READY_FOR_PRODUCTION",
  "MATERIAL_CHECK",
  "MATERIAL_SHORTAGE",
  "MATERIAL_READY",
  "IN_PRODUCTION",
];

const CLOSED_STAGES = ["COMPLETED", "CANCELLED"];

/**
 * Work orders awaiting material, newest requirement first.
 *
 * `live` decides how hard this works. Off, it reports the stored snapshot from
 * the last material check — fast, and honest about being a snapshot. On, it
 * re-reads free stock per component, which is what the list needs if the store
 * is going to trust the "short" badge without opening each one.
 */
export async function listMaterialQueue({
  stage,
  materialStatus,
  includeEngineering = false,
  search,
  live = false,
  limit = 50,
} = {}) {
  const filter = {
    productionStage: { $nin: CLOSED_STAGES },
    "components.0": { $exists: true },
  };

  if (stage) {
    filter.productionStage = { $in: String(stage).split(",") };
  } else if (!includeEngineering) {
    filter.productionStage = { $in: MATERIAL_STAGES };
  }

  if (materialStatus) filter.materialStatus = { $in: String(materialStatus).split(",") };

  if (search) {
    const rx = new RegExp(String(search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    filter.$or = [{ number: rx }, { itemName: rx }, { customerName: rx }];
  }

  const rows = await WorkOrder.find(filter)
    .sort({ requiredBy: 1, priority: -1, createdAt: -1 })
    .limit(Math.min(Number(limit) || 50, 200))
    .select(
      "number item itemName quantity requiredBy priority productionStage materialStatus " +
      "engineeringStatus components warehouseSource customer customerName salesOrder " +
      "materialRequests materialCheckedAt",
    )
    .populate("item", "sku name")
    .populate("customer", "code name")
    .populate("salesOrder", "number")
    .populate("warehouseSource", "code name")
    .populate("components.item", "sku name")
    .populate("components.uom", "code")
    .lean();

  const out = [];

  for (const wo of rows) {
    const components = wo.components || [];
    let outstandingLines = 0;
    let shortLines = 0;
    let issuedLines = 0;

    for (const c of components) {
      const outstanding = round((c.requiredQty || 0) - (c.issuedQty || 0));
      if (outstanding <= 0) {
        issuedLines += 1;
        continue;
      }
      outstandingLines += 1;

      /* The snapshot from the last check, unless the caller wants the truth. */
      let free = c.availableQty || 0;
      if (live && c.item?._id && wo.warehouseSource?._id) {
        /* availableQty returns { quantity, reserved, free }; comparing the object to a number was always false. */
        free = (await availableQty(c.item._id, wo.warehouseSource._id)).free;
      }
      if (free < outstanding) shortLines += 1;
    }

    /* A work order with everything issued is not waiting on the store. It stays
       out of the queue rather than sitting at the bottom greyed out — a work
       list that accumulates finished rows stops being read. */
    if (outstandingLines === 0) continue;

    out.push({
      _id: wo._id,
      number: wo.number,
      item: wo.item ? { sku: wo.item.sku, name: wo.item.name } : null,
      itemName: wo.itemName || wo.item?.name || "",
      quantity: wo.quantity,
      customer: wo.customer ? { code: wo.customer.code, name: wo.customer.name } : null,
      customerName: wo.customerName || wo.customer?.name || "",
      salesOrderNumber: wo.salesOrder?.number || "",
      warehouse: wo.warehouseSource ? { _id: wo.warehouseSource._id, code: wo.warehouseSource.code } : null,
      requiredBy: wo.requiredBy,
      priority: wo.priority,
      productionStage: wo.productionStage,
      materialStatus: wo.materialStatus,
      engineeringStatus: wo.engineeringStatus,
      materialCheckedAt: wo.materialCheckedAt,
      openRequisitions: (wo.materialRequests || []).length,
      lines: {
        total: components.length,
        outstanding: outstandingLines,
        issued: issuedLines,
        short: shortLines,
      },
      /* What the row is asking the storekeeper to do. Derived here rather than
         in the browser so the list and any future queue — a mobile picking
         screen, a shift report — agree on what "short" means. */
      nextAction:
        wo.engineeringStatus !== "READY"
          ? "AWAITING_ENGINEERING"
          : wo.materialStatus === "NOT_CHECKED"
            ? "CHECK"
            : shortLines > 0
              ? "SHORT"
              : "ISSUE",
      live,
    });
  }

  return out;
}

/** Counts for the queue's filter chips, so the chips can show a number. */
export async function materialQueueSummary() {
  const rows = await listMaterialQueue({ limit: 200 });
  return {
    total: rows.length,
    toCheck: rows.filter((r) => r.nextAction === "CHECK").length,
    toIssue: rows.filter((r) => r.nextAction === "ISSUE").length,
    short: rows.filter((r) => r.nextAction === "SHORT").length,
    awaitingEngineering: rows.filter((r) => r.nextAction === "AWAITING_ENGINEERING").length,
  };
}

export default { listMaterialQueue, materialQueueSummary };
