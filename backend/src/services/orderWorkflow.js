import { attachmentProblem, productMismatch } from "./workOrderBomChoices.js";
import mongoose from "mongoose";
import { withLock } from "./locks.js";
import {
  WorkOrder,
  Bom,
  Item,
  DesignPackage,
  DesignRevision,
  MaterialRequest,
  MaterialIssue,
  Warehouse,
  PurchaseOrder,
} from "../models/index.js";
import { nextNumber, numberFromSalesOrder } from "./numberSeries.js";
import { availableQty, availableQtyMany, postMovementLine, issueFifo } from "./stockService.js";
import { withTransaction } from "../config/db.js";
import { recordAudit } from "./audit.js";
import { round2 } from "../utils/totals.js";
import { badRequest, conflict, forbidden, notFound } from "../utils/errors.js";
import { logger } from "../config/logger.js";
import bi from "./bomIngest.js";
/* Email and an in-app row from one call (notificationCentre); email alone used to leave the bell empty. */
import { announceAsync as notifyAsync } from "./notificationCentre.js";
import { explodeBom, componentRows, problemText, quantityProblem, q6, buyQuantity } from "./bomRequirement.js";
import { linePlan, planText, bomUsable, reconcileWorkOrder } from "./woMaterialPlan.js";
import { componentFigures, syncConsumed, loadHoldings, chargedRate, drawDown } from "./woMaterialCost.js";

/**
 * Order → Production → Store.
 *
 * The chain this file implements, in the order a plant actually works it:
 *
 *   1. A confirmed sales order becomes visible to both desks. Nothing is created
 *      for it yet — an order is not work until someone decides how to make it.
 *   2. Production opens a work order against one order line.
 *   3. Production attaches the approved BOM and the approved drawing. Both must
 *      be approved: an unapproved BOM on the floor is how the wrong material
 *      gets cut, and an unapproved drawing is how it gets cut to the wrong size.
 *   4. Production moves the work order on. That act is what puts the BOM in
 *      front of the store.
 *   5. The store nets the BOM against free stock and raises a requisition for
 *      whatever it cannot cover.
 *
 * Two things are deliberately *not* done here. Stock is never reserved or issued
 * by this file — that stays with the existing release gate in
 * `modules/production/routes.js`, which already reserves against the ledger.
 * And nothing writes to the sales module; the sales desk reads this chain
 * through the work order's own fields.
 */

const asId = (v) => (v && v._id ? v._id : v);

/**
 * Resolves SalesOrder through the registry rather than a static import.
 *
 * `salesUpgrade.js` adds paths to the SalesOrder schema after the model has been
 * compiled, then deletes and re-registers the model so the document class picks
 * them up. Its own comment spells out the caveat: anything holding a direct
 * reference to the old class keeps the stale one.
 *
 * This file was holding exactly that. The consequence was a contradiction on
 * screen — an order listed on the board as confirmed, and rejected as
 * unconfirmed the moment you tried to open a work order against it. Both from
 * the same function file, on the same document.
 *
 * The reason the two disagreed is that the list reads with `.lean()`, which
 * bypasses the document class and hands back the raw record, `confirmedAt` and
 * all. The gate read a hydrated document off the stale class, which has no
 * accessor for `confirmedAt` and reported it as undefined. Same field, same
 * document, two answers.
 *
 * Resolving lazily gets the recompiled class every time. It is what the sales v2
 * code already does, and why that module never had this problem.
 */
const salesOrderModel = () => mongoose.model("SalesOrder");

/* -------------------------------------------------------------------------- *
 * "Has this order reached the floor?"
 *
 * Not the same question as "is its status CONFIRMED", and getting that wrong is
 * what made every confirmed order look like a draft.
 *
 * `orderService.confirmOrder` deliberately leaves `SalesOrder.status` alone —
 * that field carries the application's document-status vocabulary (DRAFT,
 * APPROVED, POSTED…) and 'CONFIRMED' is not a value it wants to overload.
 * Confirmation is stamped as `confirmedAt` plus `workflowStatus`. So a properly
 * confirmed order sits at status DRAFT forever, and any check that reads
 * `status` alone rejects it.
 *
 * The test below asks for evidence rather than a label: a confirmation stamp, a
 * workflow state, a Job, or a handoff that was actually raised. `handoffStatus`
 * is deliberately not evidence — it defaults to 'PENDING' on every order ever
 * created, so trusting it would let genuine drafts straight through.
 * -------------------------------------------------------------------------- */

const FLOOR_STATUSES = [
  "APPROVED",
  "CONFIRMED",
  "RELEASED",
  "IN_PRODUCTION",
  "READY",
  "PARTIAL",
  "PARTIALLY_DELIVERED",
  "DELIVERED",
  "COMPLETED",
];

export function floorReadiness(order) {
  if (!order) return { ready: false, reason: "No such sales order." };
  if (order.status === "CANCELLED") {
    return { ready: false, reason: `${order.number} is cancelled.` };
  }
  if (order.confirmedAt) return { ready: true, via: "confirmedAt" };
  if (order.workflowStatus) return { ready: true, via: "workflowStatus" };
  if (order.job) return { ready: true, via: "job" };
  if (order.productionHandoff || order.storeHandoff)
    return { ready: true, via: "handoff" };
  if (FLOOR_STATUSES.includes(order.status))
    return { ready: true, via: "status" };

  /* Name the signals that were checked and what each held.
   *
   * The bare "not confirmed" message cost a long debugging session: the sales
   * screen showed a confirmation timestamp while this gate refused the same
   * order, and the message gave no way to tell a genuinely unconfirmed order
   * from one whose fields were not being read. If the answer is no, say what
   * was looked at. */
  const checked = {
    confirmedAt: order.confirmedAt ?? null,
    workflowStatus: order.workflowStatus ?? null,
    job: order.job ? String(order.job) : null,
    productionHandoff: order.productionHandoff
      ? String(order.productionHandoff)
      : null,
    storeHandoff: order.storeHandoff ? String(order.storeHandoff) : null,
    status: order.status ?? null,
  };

  return {
    ready: false,
    checked,
    reason:
      `${order.number} has not been confirmed, so nothing can be raised against it yet. ` +
      "Open the order in Sales and use Confirm — a confirmed order keeps the status DRAFT " +
      "in this system, so confirmation is recorded separately. " +
      `Signals checked: ${Object.entries(checked)
        .map(([k, v]) => `${k}=${v ?? "none"}`)
        .join(", ")}.`,
  };
}

/** The Mongo half of the same test, for list queries. */
const floorQuery = () => ({
  status: { $ne: "CANCELLED" },
  $or: [
    { confirmedAt: { $ne: null } },
    { workflowStatus: { $exists: true, $ne: null } },
    { job: { $exists: true, $ne: null } },
    { productionHandoff: { $exists: true, $ne: null } },
    { storeHandoff: { $exists: true, $ne: null } },
    { status: { $in: FLOOR_STATUSES } },
  ],
});

/** Records a stage change on the work order without losing the previous one. */
/**
 * `status` follows `productionStage`.
 *
 * A work order carries two: `productionStage`, the fine-grained position in
 * the plant's chain, and `status`, the coarse document state the badges and
 * lists read. Only three routes in the production module ever wrote `status`,
 * and none of the workflow transitions did — so a work order could be issued,
 * started and built while its badge still said DRAFT.
 *
 * Derived rather than set by hand at each call site, because a second place
 * to remember is a second place to forget.
 */
const STATUS_FOR_STAGE = {
  ORDER_RECEIVED: "DRAFT",
  ENGINEERING: "DRAFT",
  READY_FOR_PRODUCTION: "RELEASED",
  MATERIAL_CHECK: "RELEASED",
  MATERIAL_SHORTAGE: "RELEASED",
  MATERIAL_READY: "RELEASED",
  IN_PRODUCTION: "IN_PROGRESS",
  COMPLETED: "COMPLETED",
  INSPECTION: "COMPLETED",
  QC_PASSED: "COMPLETED",
  INVOICING: "COMPLETED",
  CLOSED: "CLOSED",
  CANCELLED: "CANCELLED",
};

function moveStage(wo, to, actor, note) {
  if (wo.productionStage === to) return false;
  wo.stageHistory = wo.stageHistory || [];
  wo.stageHistory.push({
    from: wo.productionStage,
    to,
    at: new Date(),
    by: actor?._id,
    note,
  });
  wo.productionStage = to;

  /*
   * Never walks a status backwards. A work order part-issued after it started
   * can legitimately drop to MATERIAL_SHORTAGE for that line, and the badge
   * saying RELEASED again when the floor is mid-build would be a lie of the
   * same kind the stage bug was.
   */
  const next = STATUS_FOR_STAGE[to];
  if (next && wo.status !== "CANCELLED") {
    const rank = ["DRAFT", "RELEASED", "IN_PROGRESS", "COMPLETED", "CLOSED"];
    const now = rank.indexOf(wo.status);
    const then = rank.indexOf(next);
    if (then > now || next === "CANCELLED") wo.status = next;
  }

  return true;
}

/* -------------------------------------------------------------------------- *
 * 1. The shared queue
 * -------------------------------------------------------------------------- */

/**
 * Confirmed orders, with the work orders raised against each line.
 *
 * Production and store read the same list. The difference is what they do with
 * it, not what they can see — a store that cannot see an order until production
 * has touched it cannot plan, and a production desk that cannot see what the
 * store is short of cannot re-sequence.
 */
export async function listOrderQueue({
  status,
  customer,
  search,
  limit = 50,
} = {}) {
  const filter = { deletedAt: null, ...floorQuery() };
  if (status) filter.status = status;
  if (customer) filter.customer = customer;
  if (search) {
    const rx = new RegExp(
      String(search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      "i",
    );
    filter.$and = [{ $or: [{ number: rx }, { customerPoNumber: rx }] }];
  }

  const orders = await salesOrderModel()
    .find(filter)
    .sort({ confirmedAt: -1, date: -1 })
    .limit(Math.min(Number(limit) || 50, 200))
    .select(
      "number date customer customerPoNumber deliveryDate promisedDate priority status confirmedAt workflowStatus job lines grandTotal handoffStatus",
    )
    .populate("customer", "code name")
    .populate("lines.item", "sku name type category subCategory specSheet")
    .populate("lines.uom", "code")
    .lean();

  if (!orders.length) return [];
  /* Each line's shop floor (its product's), and the panel BOM left out: a panel line carries its
     whole BOQ sheet, and this list is read by the dashboard and the queue every few seconds
     (round 116). The sheet is read where it is used — the panels board, the line's BOM view. */
  const { shopfloorOf } = await import("./shopfloors.js");
  /* Lines of the same product share one populated item: every floor is worked out before any
     item is trimmed. */
  for (const o of orders) {
    for (const l of o.lines || []) {
      const f = shopfloorOf(l.item);
      l.floor = { key: f.key, label: f.label };
      if (l.panel) l.panel = { title: l.panel.title || null, boq: l.panel.boq || null, fromBoq: Boolean(l.panel.sheet || l.panel.sheetKey) };
    }
  }
  for (const o of orders) {
    for (const l of o.lines || []) {
      if (l.item && typeof l.item === "object") { delete l.item.category; delete l.item.subCategory; delete l.item.specSheet; }
    }
  }

  const workOrders = await WorkOrder.find({
    salesOrder: { $in: orders.map((o) => o._id) },
  })
    .select(
      "number salesOrder salesOrderLine item quantity producedQty status productionStage engineeringStatus materialStatus bom designRevision priority requiredBy",
    )
    .lean();

  const byOrder = new Map();
  for (const wo of workOrders) {
    const key = String(wo.salesOrder);
    if (!byOrder.has(key)) byOrder.set(key, []);
    byOrder.get(key).push(wo);
  }

  return orders.map((order) => {
    const wos = byOrder.get(String(order._id)) || [];
    const covered = new Set(wos.filter((w) => w.status !== "CANCELLED" && w.productionStage !== "CANCELLED").map((w) => String(w.salesOrderLine)));
    return {
      ...order,
      workOrders: wos,
      lines: (order.lines || []).map((line) => {
        /* A line can be split over several work orders (3 now, 4 later). `workOrder` stays
           the first one for older screens; `workOrders` is all of them. */
        const onLine = wos.filter((w) => String(w.salesOrderLine) === String(line._id) && w.status !== "CANCELLED" && w.productionStage !== "CANCELLED");
        const planned = q6(onLine.reduce((s, w) => s + Number(w.quantity || 0), 0));
        return {
          ...line,
          workOrder: onLine[0] || null,
          workOrders: onLine,
          plannedQty: planned,
          remainingQty: q6(Math.max(0, Number(line.quantity || 0) - planned)),
        };
      }),
      linesWithoutWorkOrder: (order.lines || []).filter(
        (l) => !covered.has(String(l._id)),
      ).length,
      stage:
        wos.length === 0
          ? "AWAITING_PRODUCTION"
          : wos.every((w) => w.productionStage === "COMPLETED")
            ? "COMPLETED"
            : wos.some((w) => w.productionStage === "MATERIAL_SHORTAGE")
              ? "MATERIAL_SHORTAGE"
              : wos.some((w) => w.productionStage === "IN_PRODUCTION")
                ? "IN_PRODUCTION"
                : wos.some((w) =>
                      ["ORDER_RECEIVED", "ENGINEERING"].includes(
                        w.productionStage,
                      ),
                    )
                  ? "ENGINEERING"
                  : "MATERIAL_CHECK",
    };
  });
}

/* -------------------------------------------------------------------------- *
 * 1b. Accept, and attach a BOM from a spreadsheet
 * -------------------------------------------------------------------------- */

/**
 * Production accepts a confirmed order.
 *
 * Records the acknowledgement against the production handoff so the sales desk
 * can see it, and does nothing else. Deliberately separate from opening a work
 * order: "we have seen this and we are taking it" happens on the day the order
 * lands, and how it will be made is decided later.
 */
export async function acceptOrder({ orderId, note, actor }) {
  const order = await salesOrderModel().findById(orderId).lean();
  if (!order) throw notFound("Sales order not found");

  const readiness = floorReadiness(order);
  if (!readiness.ready) throw conflict(readiness.reason);

  const Handoff = mongoose.models.Handoff;
  let acknowledged = 0;
  if (Handoff) {
    const result = await Handoff.updateMany(
      { salesOrder: order._id, target: "PRODUCTION", status: "PENDING" },
      {
        $set: {
          status: "ACKNOWLEDGED",
          acknowledgedAt: new Date(),
          acknowledgedBy: actor?._id,
        },
      },
    );
    acknowledged = result.modifiedCount || 0;
  }

  await recordAudit({
    action: "UPDATE",
    module: "production",
    entityType: "SalesOrder",
    entityId: order._id,
    entityNumber: order.number,
    actor,
    message: `Accepted by production${note ? `: ${note}` : ""}`,
  });

  return {
    order: order.number,
    acknowledgedHandoffs: acknowledged,
    acceptedAt: new Date(),
  };
}

/**
 * Takes a BOM spreadsheet, matches it against the Store Master, writes the BOM,
 * and opens the work order — in one call.
 *
 * The whole point is that these are one decision. A planner holding a customer's
 * BOM wants the job on the floor; making them create the BOM on one screen, get
 * it approved on another and come back to a third is how the chain gets
 * bypassed with a phone call to the store.
 *
 * The BOM is still written as DRAFT and the work order still cannot move to
 * production until it is approved. The convenience is in the data entry, not in
 * the gate.
 */
export async function attachBomFromFile({
  orderId,
  lineId,
  file,
  body = {},
  actor,
}) {
  if (!file?.buffer)
    throw badRequest("Attach the BOM as a .csv or .xlsx file.");

  const order = await salesOrderModel().findById(orderId).lean();
  if (!order) throw notFound("Sales order not found");

  const readiness = floorReadiness(order);
  if (!readiness.ready)
    throw conflict(readiness.reason, { checked: readiness.checked });

  const line = (order.lines || []).find(
    (l) => String(l._id) === String(lineId),
  );
  if (!line) throw notFound("That line is not on this sales order.");

  /* What is still unplanned on the line, checked before anything is written: a
     BOM committed for a work order that then cannot be opened would be left
     behind as a draft nobody asked for. openWorkOrder checks it again, locked. */
  const plan = await linePlan(order._id, line);
  if (!(plan.remaining > 0)) {
    throw conflict(`This line is fully planned: ${planText(plan)}. Nothing is left to open a work order for.`);
  }
  const quantity = Number(body.quantity ?? plan.remaining);
  if (!(quantity > 0))
    throw badRequest("Work order quantity must be greater than zero.");
  if (quantity > plan.remaining) {
    throw conflict(`Only ${plan.remaining} of the ${plan.ordered} on this line is left to plan (${planText(plan)}).`);
  }

  const preview = await bi.previewBom({
    buffer: file.buffer,
    filename: file.originalname,
    sheet: body.sheet,
    quantity,
    warehouse: body.warehouse || line.warehouse || order.warehouse,
    overrides: body.overrides ? JSON.parse(body.overrides) : {},
  });

  /* Refuses on any unresolved row. The message names them, so the planner fixes
     the spreadsheet or maps the row rather than guessing what went wrong. */
  const bom = await bi.commitBom({
    preview,
    item: asId(line.item),
    code: body.code,
    quantity: 1,
    notes: `Extracted for ${order.number} from ${file.originalname}`,
    actor,
  });

  /*
   * Keep the spreadsheet that produced the BOM.
   *
   * The audit row said "93 components extracted" and nothing could answer
   * "extracted from what" — which is the first question asked when a quantity
   * turns out wrong months later. The source is now archived against the BOM
   * and reachable from it.
   *
   * Never allowed to fail the extraction: the BOM is already written by this
   * point, and losing a completed extraction because the archive copy did not
   * upload would trade a real success for a bookkeeping one.
   */
  try {
    const { store: storeFile } = await import("./salesFiles.js");
    const archived = await storeFile({
      buffer: file.buffer,
      filename: file.originalname,
      mimeType: file.mimetype,
      size: file.size,
      category: "boms",
      entityType: "Bom",
      entityId: bom._id,
      uploadedBy: actor?._id,
      notes: `Source sheet for ${bom.code} — ${bom.components.length} components`,
    });
    await mongoose
      .model("Bom")
      .updateOne({ _id: bom._id }, { $set: { sourceFile: archived._id } });
  } catch (err) {
    console.warn(
      `[orderWorkflow] BOM ${bom.code} written but its source sheet was not archived: ${err.message}`,
    );
  }

  const wo = await openWorkOrder({
    orderId,
    lineId,
    payload: {
      quantity,
      /* This upload is the work order's BOM; it does not take the line's first one. */
      inherit: false,
      priority: body.priority,
      requiredBy: body.requiredBy,
      warehouseSource: body.warehouse,
      designApprovalRequired:
        body.designApprovalRequired !== "false" &&
        body.designApprovalRequired !== false,
    },
    actor,
  });

  /*
   * Send it for approval now, tagged with the customer, instead of leaving a
   * draft in Bills of material that nobody was asked to look at. Once approved
   * it attaches itself to this work order (services/engineeringApproval.js).
   * A failure here never undoes the upload: the BOM can be sent from the work
   * order with "Send for approval".
   */
  let sent = null;
  try {
    const ea = await import("./engineeringApproval.js");
    sent = await ea.sendBomForWorkOrder({ bomId: bom._id, workOrderId: wo._id, actor });
  } catch (err) {
    console.warn(`[orderWorkflow] BOM ${bom.code} saved but not sent for approval: ${err.message}`);
  }
  const fresh = await mongoose.model("Bom").findById(bom._id).select("status number").lean();

  return {
    bom: {
      _id: bom._id,
      code: bom.code,
      number: fresh?.number,
      version: bom.version,
      status: fresh?.status || bom.status,
      components: bom.components.length,
    },
    workOrder: await getWorkOrder(wo._id),
    preview: preview.summary,
    /* Said plainly because it is the one thing people assume is done. */
    next: fresh?.status === "APPROVED"
      ? `BOM ${bom.code} v${bom.version} is approved and attached to ${wo.number}.`
      : sent
        ? `BOM ${bom.code} v${bom.version} has been sent for approval. It attaches to ${wo.number} automatically once approved.`
        : `BOM ${bom.code} v${bom.version} is saved as a draft — open ${wo.number} and press "Send for approval".`,
  };
}

/* -------------------------------------------------------------------------- *
 * 2. Production opens the work order
 * -------------------------------------------------------------------------- */

/**
 * One order line can carry several work orders — 3 now and 4 later — as long
 * as together they never exceed the line. Opening runs one at a time per line
 * (services/locks.js), so two planners cannot both take the last 4.
 */
export async function openWorkOrder(args) {
  return withLock(`wo:line:${args.lineId}`, () => openWorkOrderUnlocked(args), {
    busyMessage: "Another work order is being opened on this order line — refresh in a moment.",
  });
}

async function openWorkOrderUnlocked({ orderId, lineId, payload = {}, actor }) {
  /* Read lean, deliberately.
   *
   * `salesUpgrade.js` recompiles the SalesOrder model after adding paths to it,
   * so a hydrated document is only as complete as whichever class happens to be
   * registered at the moment this module resolved it. `confirmedAt` lives on the
   * upgraded schema; read through a stale class it comes back undefined, and the
   * gate below then refuses an order the sales screen is displaying as confirmed.
   *
   * `.lean()` skips the document class entirely and returns what is actually in
   * the collection. For a read-only check that is not a compromise, it is the
   * correct thing to do: the question is what the database says, not what the
   * in-memory schema believes. */
  const order = await salesOrderModel().findById(orderId).lean();
  if (!order) throw notFound("Sales order not found");
  const readiness = floorReadiness(order);
  if (!readiness.ready) throw conflict(readiness.reason);
  /* Order-to-cash: no new, uncosted work order once the order's costing is approved and frozen (O2C-308). */
  await (await import("./o2c/gates.js")).assertCanOpenWorkOrder(order._id);

  // Plain array now that the document is lean — no DocumentArray helpers.
  const line = (order.lines || []).find(
    (l) => String(l._id) === String(lineId),
  );
  if (!line) throw notFound("That line is not on this sales order.");

  /*
   * Split planning. The line used to take exactly one work order, so making 3
   * now and 4 later meant cancelling and re-raising. Now each work order takes
   * part of the line; what is left is the line less every live work order on
   * it, and a new one may take at most that.
   */
  const plan = await linePlan(order._id, line);
  const lineLabel = `${order.number} line ${line.description || ""}`.trim();
  if (!(plan.remaining > 0)) {
    throw conflict(
      `${lineLabel} is fully planned: ${planText(plan)}. Nothing is left to put on another work order.`,
      { workOrders: plan.workOrders.map((w) => ({ _id: w._id, number: w.number, quantity: w.quantity })), ordered: plan.ordered, planned: plan.planned },
    );
  }
  const quantity = Number(payload.quantity ?? plan.remaining);
  const product = await Item.findById(asId(line.item)).select("uom").populate("uom", "code decimals").lean();
  const qtyProblem = quantityProblem(payload.quantity ?? plan.remaining, product?.uom);
  if (qtyProblem) throw badRequest(`Work order quantity ${qtyProblem}.`);
  if (quantity > plan.remaining) {
    throw conflict(
      `Only ${plan.remaining} of the ${plan.ordered} on this line is left to plan (${planText(plan)}). Open the work order for ${plan.remaining} or less.`,
      { ordered: plan.ordered, planned: plan.planned, remaining: plan.remaining },
    );
  }

  /*
   * A further work order on a line that already has one is the same product
   * for the same order: it takes the same approved BOM revision and drawing as
   * the first, rather than asking engineering to attach them again. Taken only
   * when that revision is still approved — never a guess at a superseded one.
   */
  const lead = payload.inherit === false ? null : plan.workOrders.find((w) => w.bom) || plan.workOrders.find((w) => w.pendingBom) || null;

  // The BOM is optional at this point on purpose — production frequently opens
  // the work order to claim the line before engineering has settled the BOM.
  let bom = null;
  /* A line converted from an order inquiry carries the BOM Design settled there: the first work
     order takes it (no second attach) while it is still the approved revision for this product. */
  if (!payload.bomId && !lead && line.bom && payload.inherit !== false) {
    const settled = await Bom.findById(line.bom).select("item status").lean();
    if (settled && settled.status === "APPROVED" && String(settled.item) === String(asId(line.item))) payload = { ...payload, bomId: settled._id };
  }
  if (payload.bomId) {
    bom = await Bom.findById(payload.bomId).lean();
    if (!bom) throw badRequest("BOM not found.");
    if (String(bom.item) !== String(asId(line.item)))
      throw conflict("That BOM is for a different item.");
    if (bom.status !== "APPROVED")
      throw conflict(
        `BOM ${bom.code} is ${bom.status.toLowerCase()} — only an approved BOM can drive a work order.`,
      );
  }

  let wo = new WorkOrder({
    number: await numberFromSalesOrder("WorkOrder", order.number),
    item: asId(line.item),
    quantity,
    salesOrder: order._id,
    salesOrderLine: line._id,
    salesOrderNumber: order.number,
    customer: order.customer,
    customerPoNumber: order.customerPoNumber,
    handoff: order.productionHandoff || undefined,
    job: order.job || undefined,
    priority: payload.priority || order.priority || "NORMAL",
    requiredBy:
      payload.requiredBy ||
      line.deliveryDate ||
      order.deliveryDate ||
      order.promisedDate,
    plannedStart: payload.plannedStart,
    plannedEnd: payload.plannedEnd,
    warehouseSource:
      payload.warehouseSource || lead?.warehouseSource || line.warehouse || order.warehouse,
    warehouseTarget: payload.warehouseTarget || order.warehouse,
    designApprovalRequired: payload.designApprovalRequired != null
      ? payload.designApprovalRequired !== false
      : lead ? lead.designApprovalRequired !== false : true,
    productionStage: "ORDER_RECEIVED",
    engineeringStatus: "PENDING",
    materialStatus: "NOT_CHECKED",
    remarks: payload.remarks,
    status: "DRAFT",
    createdBy: actor?._id,
    stageHistory: [
      {
        from: null,
        to: "ORDER_RECEIVED",
        at: new Date(),
        by: actor?._id,
        note: `Opened from ${order.number}`,
      },
    ],
  });

  if (bom) await applyBom(wo, bom, actor);
  wo=await (await import('./productSerials.js')).saveWorkOrderWithSerials(wo,actor);

  /* Into the line's order package (its WO package), with the BOM it was opened on. */
  {
    const op = await (await import("./orderPackages.js")).linkWorkOrderSafe(wo, {
      actor,
      source: bom && line.bom && String(bom._id) === String(line.bom) ? "INQUIRY" : "LIBRARY",
    });
    if (op) { wo.orderPackage = op._id; wo.packageRef = op.ref; }
  }

  await recordAudit({
    action: "CREATE",
    module: "production",
    entityType: "WorkOrder",
    entityId: wo._id,
    entityNumber: wo.number,
    actor,
    message:
      `Opened against ${lineLabel} for ${quantity} of ${plan.ordered}` +
      (plan.workOrders.length ? ` (split: ${planText(plan)} before this one)` : ""),
  });

  /* Same BOM revision and drawing as the line's first work order (see `lead` above). */
  if (!bom && lead) {
    const leadBom = lead.bom ? await Bom.findById(lead.bom).lean() : null;
    if (leadBom && leadBom.status === "APPROVED") {
      const rev = lead.designRevision ? await DesignRevision.findById(lead.designRevision).select("status").lean() : null;
      try {
        await attachEngineering({ workOrderId: wo._id, bomId: leadBom._id, designRevisionId: rev?.status === "APPROVED" ? rev._id : undefined, actor });
        await recordAudit({ action: "UPDATE", module: "production", entityType: "WorkOrder", entityId: wo._id, entityNumber: wo.number, actor, message: `BOM ${leadBom.number || leadBom.code} v${leadBom.version}${rev?.status === "APPROVED" ? " and its drawing" : ""} taken from ${lead.number} (same order line)` });
      } catch (err) {
        /* The work order stays open without it; engineering attaches as for any first work order. */
        console.warn(`[orderWorkflow] ${wo.number}: BOM from ${lead.number} not attached: ${err.message}`);
      }
    } else if (!lead.bom && lead.pendingBom) {
      /* The first one's BOM is still with the approver: wait for the same approval. */
      await WorkOrder.updateOne({ _id: wo._id }, { $set: { pendingBom: lead.pendingBom } });
      await Bom.updateOne({ _id: lead.pendingBom }, { $addToSet: { forWorkOrders: wo._id } });
    }
    return WorkOrder.findById(wo._id);
  }

  return wo;
}

/* -------------------------------------------------------------------------- *
 * 3. Engineering: BOM and drawing
 * -------------------------------------------------------------------------- */

/**
 * Explodes a BOM onto the work order, scaled to the work-order quantity.
 *
 * Exact (services/bomRequirement.js): per-unit quantity × work-order quantity,
 * plus scrap, converted to each item's stock unit and rounded up only at the
 * end, to that unit's decimals. A line whose unit cannot be converted refuses
 * the whole BOM — it is never taken as 1:1. Each component keeps how its
 * figure was reached, so the store and the auditor can see it.
 */
async function applyBom(wo, bom, actor) {
  const exploded = await explodeBom(bom, wo.quantity);
  if (!exploded.ok) {
    throw conflict(problemText(exploded, `BOM ${bom.code} v${bom.version} cannot be scaled to ${wo.quantity}`), { problems: exploded.problems });
  }

  wo.bom = bom._id;
  wo.bomVersion = bom.version;
  wo.components = componentRows(exploded);
  wo.operations = (bom.operations || []).map((op) => ({
    seq: op.seq,
    name: op.name,
    workCenter: asId(op.workCenter),
    machine: asId(op.machine),
    plannedMinutes: round2(
      Number(op.setupMinutes || 0) +
        Number(op.runMinutesPerUnit || 0) * Number(wo.quantity || 0),
    ),
    inspectionRequired: op.inspectionRequired,
    status: "PENDING",
  }));
  wo.bomAttachedAt = new Date();
  wo.bomAttachedBy = actor?._id;
}

export async function attachEngineering({
  workOrderId,
  bomId,
  designPackageId,
  designRevisionId,
  drawings,
  actor,
  manual = false,
}) {
  const wo = await WorkOrder.findById(workOrderId);
  if (!wo) throw notFound("Work order not found");
  /* Frozen with the order's approved costing (O2C-308): no BOM or drawing change until reopened. */
  await (await import("./o2c/gates.js")).assertEngineeringOpen(wo);
  /*
   * Picking an approved BOM / design by hand is only for a work order that has
   * none: once one was uploaded from the order or attached, changes go through
   * a revision of it (which is approved and then attaches itself). The
   * automatic attach after approval calls this without `manual`.
   */
  if (manual && bomId && (wo.bom || wo.pendingBom)) {
    throw conflict(`${wo.number} already has a BOM${wo.pendingBom && !wo.bom ? " waiting for approval" : ""}. Change it by creating a revision, not by attaching another BOM.`);
  }
  if (manual && (designPackageId || designRevisionId) && (wo.designRevision || wo.pendingDesignRevision)) {
    throw conflict(`${wo.number} already has a drawing${wo.pendingDesignRevision && !wo.designRevision ? " waiting for approval" : ""}. Upload a new revision of it instead of attaching another design.`);
  }
  if (["RELEASED", "COMPLETED", "CLOSED", "CANCELLED"].includes(wo.status)) {
    throw conflict(
      `A ${wo.status.toLowerCase()} work order cannot have its engineering changed. Raise a new one.`,
    );
  }
  if (wo.components?.some((c) => (c.issuedQty || 0) > 0)) {
    throw conflict(
      "Material has already been issued against this work order — changing the BOM now would leave the issues unexplained.",
    );
  }

  const op = await import("./orderPackages.js");
  if (bomId) {
    const bom = await Bom.findById(bomId).lean();
    if (!bom) throw notFound("BOM not found");
    if (manual) {
      const { isWaiting } = await import("../middleware/designHandover.js");
      if (!actor?.permissionSet?.has?.("design.update") && !actor?.permissionSet?.has?.("design.approve") && await isWaiting(wo))
        throw conflict("Production is view-only until Design hands over this order.");
      const product = await Item.findById(asId(wo.item)).select("sku").lean();
      if (!product) throw notFound("Product not found");
      if (productMismatch(wo, product.sku))
        throw conflict("Correct the work order product to the 630 kVA 11/0.800 kV inverter-duty model first.");
      const reason = attachmentProblem(wo, bom, product.sku);
      if (reason) throw conflict(reason);
      if (!["DRAFT", "PENDING_APPROVAL", "APPROVED"].includes(wo.status) || wo.bomCustomised)
        throw conflict("Only an uncustomised planning order can attach an approved BOM.");
      wo.$where = { ...wo.$where, bom: null, pendingBom: null, status: wo.status, item: asId(wo.item) };
    }
    if (String(bom.item) !== String(asId(wo.item)))
      throw conflict("That BOM is for a different item than this work order.");
    const foreign = op.foreignOrder(bom, { customerId: asId(wo.customer), packageId: wo.orderPackage });
    if (foreign) throw conflict(`BOM ${bom.number || bom.code} v${bom.version} ${foreign}`);
    if (bom.status !== "APPROVED")
      throw conflict(
        `BOM ${bom.code} v${bom.version} is ${bom.status.toLowerCase().replace(/_/g, " ")} — attach an approved BOM.`,
      );
    if (!bom.components?.length)
      throw conflict(
        `BOM ${bom.code} has no components. There is nothing for the store to plan against.`,
      );
    await applyBom(wo, bom, actor);
  }

  if (designRevisionId) {
    const rev = await DesignRevision.findById(designRevisionId).lean();
    if (!rev) throw notFound("Design revision not found");
    if (rev.status !== "APPROVED")
      throw conflict(
        `Revision ${rev.revisionNo} is ${rev.status.toLowerCase().replace(/_/g, " ")} — only an approved revision goes to the floor.`,
      );
    /* Only a drawing of this product — another product's drawing used to attach unchecked. */
    const owner = await DesignPackage.findById(rev.package).select("code number status item workOrder customer orderPackage packageRef").lean();
    const problem = op.designProblem(owner, { itemId: asId(wo.item), workOrderId: wo._id, customerId: asId(wo.customer), packageId: wo.orderPackage });
    if (problem) throw conflict(problem);
    wo.designRevision = rev._id;
    wo.designRevisionNo = rev.revisionNo;
    wo.designPackage = wo.designPackage || rev.package;
    wo.designAttachedAt = new Date();
    wo.designAttachedBy = actor?._id;
  } else if (designPackageId) {
    const pkg = await DesignPackage.findById(designPackageId).lean();
    if (!pkg) throw notFound("Design package not found");
    const problem = op.designProblem(pkg, { itemId: asId(wo.item), workOrderId: wo._id, customerId: asId(wo.customer), packageId: wo.orderPackage });
    if (problem) throw conflict(problem);
    if (pkg.status !== "APPROVED")
      throw conflict(
        `Design package ${pkg.code} is ${pkg.status.toLowerCase().replace(/_/g, " ")}.`,
      );
    const rev = pkg.currentRevision
      ? await DesignRevision.findById(pkg.currentRevision).lean()
      : null;
    if (!rev) throw conflict(`${pkg.code} has no current revision to attach.`);
    if (rev.status !== "APPROVED")
      throw conflict(
        `The current revision of ${pkg.code} (${rev.revisionNo}) is not approved.`,
      );
    wo.designPackage = pkg._id;
    wo.designRevision = rev._id;
    wo.designRevisionNo = rev.revisionNo;
    wo.designAttachedAt = new Date();
    wo.designAttachedBy = actor?._id;
  }

  if (Array.isArray(drawings)) wo.drawings = drawings;

  const bomDone = Boolean(wo.bom && wo.components?.length);
  const designDone = wo.designApprovalRequired
    ? Boolean(wo.designRevision)
    : true;

  wo.engineeringStatus =
    bomDone && designDone
      ? "READY"
      : bomDone || wo.designRevision
        ? "IN_PROGRESS"
        : "PENDING";
  moveStage(
    wo,
    bomDone && designDone ? "READY_FOR_PRODUCTION" : "ENGINEERING",
    actor,
    "Engineering package updated",
  );

  wo.updatedBy = actor?._id;
  await wo.save();

  /* What the work order now carries is recorded in its order package (BOM & Design package). */
  try {
    let pkgId = wo.orderPackage;
    if (!pkgId && wo.salesOrder) pkgId = (await op.linkWorkOrderSafe(wo, { actor }))?._id;
    if (pkgId) {
      if (bomId && wo.bom) {
        const b = await Bom.findById(wo.bom).select("orderPackage").lean();
        await op.noteBom(pkgId, wo.bom, { source: String(b?.orderPackage || "") === String(pkgId) ? "ORDER" : "LIBRARY", actor });
      }
      if ((designRevisionId || designPackageId) && wo.designPackage) {
        const d = await DesignPackage.findById(wo.designPackage).select("orderPackage").lean();
        await op.noteDesign(pkgId, wo.designPackage, { source: String(d?.orderPackage || "") === String(pkgId) ? "ORDER" : "LIBRARY", actor });
      }
    }
  } catch (err) {
    logger.warn({ err: err.message }, `[orderWorkflow] ${wo.number}: package not updated`);
  }

  await recordAudit({
    action: "UPDATE",
    module: "production",
    entityType: "WorkOrder",
    entityId: wo._id,
    entityNumber: wo.number,
    actor,
    message: `Engineering: BOM ${bomDone ? "attached" : "missing"}, design ${wo.designRevisionNo || (wo.designApprovalRequired ? "missing" : "not required")}`,
  });

  return getWorkOrder(wo._id);
}

/**
 * The engineering package — BOM and drawing together, in one step (round 101).
 *
 * Production attaches the two as one unit: the work order either takes both or neither. Every
 * check attachEngineering makes on each half (approved, this product, this customer's or the
 * library's, costing not frozen, nothing issued) is made on both before anything is written, and
 * the work order is saved once. A half already on the work order is kept; only the missing half
 * is taken from the package. A drawing is required unless the work order says it needs none.
 *
 * Production still starts only after the store has issued material (workOrderHandoff.startProduction,
 * productionBooking.assertInProduction) — attaching the package is what lets "Move to production"
 * hand the BOM to the store.
 */
export async function attachPackage({ workOrderId, bomId, designPackageId, designRevisionId, actor }) {
  const wo = await WorkOrder.findById(workOrderId).select("number bom components designRevision designApprovalRequired pendingBom pendingDesignRevision").lean();
  if (!wo) throw notFound("Work order not found");
  const needBom = !(wo.bom && wo.components?.length);
  const needDesign = wo.designApprovalRequired !== false && !wo.designRevision;
  if (!needBom && !needDesign) {
    throw conflict(`${wo.number} already has its BOM and drawing. Change either by creating a revision of it.`);
  }
  if (needBom && wo.pendingBom) throw conflict(`${wo.number} has a BOM waiting for approval — it attaches itself once approved. Attach the drawing on its own.`);
  if (needDesign && wo.pendingDesignRevision) throw conflict(`${wo.number} has a drawing waiting for approval — it attaches itself once approved. Attach the BOM on its own.`);
  if (needBom && !bomId) throw badRequest("Choose the BOM of the package.");
  if (needDesign && !designRevisionId) throw badRequest("Choose the drawing (an approved revision) of the package.");
  if (!needBom && bomId && String(bomId) !== String(wo.bom)) {
    throw conflict(`${wo.number} already has a BOM. Change it by creating a revision, not by attaching another.`);
  }
  if (designRevisionId && designPackageId) {
    const rev = await DesignRevision.findById(designRevisionId).select("package").lean();
    if (rev && String(rev.package) !== String(designPackageId)) throw badRequest("That revision belongs to another drawing.");
  }
  const out = await attachEngineering({
    workOrderId,
    bomId: needBom ? bomId : undefined,
    designPackageId: needDesign ? designPackageId : undefined,
    designRevisionId: needDesign ? designRevisionId : undefined,
    actor,
    manual: true,
  });
  await recordAudit({
    action: "UPDATE",
    module: "production",
    entityType: "WorkOrder",
    entityId: wo._id,
    entityNumber: wo.number,
    actor,
    message: `Engineering package attached: ${[needBom && `BOM ${out.bomNumber || out.bom?.number || out.bom?.code || ""} v${out.bomVersion || ""}`.trim(), needDesign && `drawing ${out.designPackage?.number || out.designPackage?.code || ""} ${out.designRevisionNo || ""}`.trim()].filter(Boolean).join(" + ")}`,
  });
  return out;
}

/**
 * "Move to production."
 *
 * This is the act that hands the BOM to the store. Everything downstream — the
 * material check, the requisition, the purchase order — starts from here, which
 * is why it insists on a complete engineering package rather than warning about
 * it. A work order that reaches the store without a BOM produces a requisition
 * for nothing, and nobody notices until the material does not arrive.
 */
export async function moveToProduction({ workOrderId, actor, note }) {
  const wo = await WorkOrder.findById(workOrderId);
  if (!wo) throw notFound("Work order not found");
  /* Order-to-cash: costing approved, drawings and BOM frozen, handed over and planned (O2C-304..401). */
  if (!["MATERIAL_CHECK", "MATERIAL_SHORTAGE", "MATERIAL_READY", "IN_PRODUCTION"].includes(wo.productionStage)) {
    await (await import("./o2c/gates.js")).assertReleasable(wo);
  }

  const blockers = [];
  if (!wo.bom || !wo.components?.length)
    blockers.push(
      "No BOM is attached — the store has nothing to check against.",
    );
  if (wo.designApprovalRequired && !wo.designRevision)
    blockers.push("No approved drawing is attached.");
  if (wo.status === "CANCELLED") blockers.push("This work order is cancelled.");

  if (wo.bom) {
    /* Approved, or superseded after approval while this work order carries that version:
       an existing work order keeps its revision (locked) when a newer one is activated. */
    const bom = await Bom.findById(wo.bom).select("status code number version approval supersededBy activatedAt").lean();
    const usable = bomUsable(bom, wo);
    if (!usable.ok) blockers.push(usable.reason);
  }
  if (wo.designRevision) {
    const rev = await DesignRevision.findById(wo.designRevision)
      .select("status revisionNo")
      .lean();
    if (!rev || rev.status !== "APPROVED")
      blockers.push(
        `Design revision ${rev?.revisionNo || ""} is no longer approved.`,
      );
  }

  if (blockers.length)
    throw conflict("This work order cannot move to production yet.", {
      blockers,
    });

  /*
   * Reconciled before release. Every component's required quantity is worked
   * out again from the locked BOM revision and this work order's quantity, and
   * must match what the work order holds — to the last decimal. A difference
   * is never corrected silently: it is listed, and the work order waits.
   */
  if (!["MATERIAL_CHECK", "MATERIAL_SHORTAGE", "MATERIAL_READY", "IN_PRODUCTION"].includes(wo.productionStage)) {
    const recon = await reconcileWorkOrder(wo._id, { actor, persist: true });
    if (!recon.ok) {
      throw conflict("The material requirement does not reconcile with the approved BOM, so this work order cannot move to production.", {
        blockers: recon.blockers,
        reconciliation: recon,
      });
    }
  }

  if (
    [
      "MATERIAL_CHECK",
      "MATERIAL_SHORTAGE",
      "MATERIAL_READY",
      "IN_PRODUCTION",
    ].includes(wo.productionStage)
  ) {
    return getWorkOrder(wo._id);
  }

  moveStage(
    wo,
    "MATERIAL_CHECK",
    actor,
    note || "Moved to production; store to verify material",
  );
  wo.movedToProductionAt = new Date();
  wo.movedToProductionBy = actor?._id;
  wo.updatedBy = actor?._id;
  await wo.save();

  // Run the check straight away so the store opens a list, not a blank screen.
  await materialCheck({ workOrderId: wo._id, actor, persist: true, notify: false });

  await recordAudit({
    action: "RELEASE",
    module: "production",
    entityType: "WorkOrder",
    entityId: wo._id,
    entityNumber: wo.number,
    actor,
    message:
      "Moved to production — BOM sent to store for material verification" + ((await (await import("./o2c/gates.js")).parallelDesignForOrder(wo.salesOrder)) ? " (temporary parallel Design mode)" : ""),
  });

  const fresh = await getWorkOrder(wo._id);
  notifyAsync("WorkOrder.movedToProduction", fresh, {
    actor,
    moduleLabel: "Production",
  });

  /* A shortage found by the automatic check is told separately, because the two
     mails go to different desks: the first asks the store to look, the second
     asks purchasing to buy. Folding them into one means one of the two audiences
     reads a mail that is not for them. */
  if (
    fresh.materialStatus === "SHORTAGE" ||
    fresh.materialStatus === "PARTIAL"
  ) {
    notifyAsync(
      "WorkOrder.materialShortage",
      {
        ...fresh,
        shortageCount: (fresh.components || []).filter((c) => c.shortageQty > 0)
          .length,
      },
      { actor, moduleLabel: "Store" },
    );
  }

  return fresh;
}

/* -------------------------------------------------------------------------- *
 * 4. Store: check the BOM against stock
 * -------------------------------------------------------------------------- */

/**
 * Nets each BOM component against free stock in the work order's source
 * warehouse.
 *
 * "Free" means on hand minus reserved, not on hand. Stock reserved for another
 * released work order is not available to this one, and a check that ignores
 * reservations produces a requisition that gets cancelled a day later when the
 * other job draws it down.
 *
 * Quantity already on an open purchase order is netted off too, so a second
 * check on the same work order does not raise a second requisition for material
 * that is already inbound.
 */
/**
 * Pure: one BOM line against what is left of its item's free stock and open
 * requests. `free` / `requested` are what is available to this line; the
 * line uses free stock first, then open requests; the rest is short.
 */
export function coverLine({ outstanding = 0, free = 0, requested = 0 }) {
  const out = Math.max(0, Number(outstanding) || 0);
  const f = Math.max(0, Number(free) || 0);
  const q = Math.max(0, Number(requested) || 0);
  const fromFree = Math.min(out, f);
  const fromRequest = Math.min(out - fromFree, q);
  return {
    free: q6(f), requested: q6(q),
    shortage: q6(out - fromFree - fromRequest),
    freeAfter: q6(f - fromFree), requestedAfter: q6(q - fromRequest),
  };
}

export async function materialCheck({ workOrderId, actor, persist = false, withBatches = true, notify = true }) {
  const wo = await WorkOrder.findById(workOrderId);
  if (!wo) throw notFound("Work order not found");
  if (!wo.components?.length)
    throw conflict(
      "This work order has no BOM components to check. Attach an approved BOM first.",
    );

  /*
   * The drawing has to be on before the store checks stock.
   *
   * Checking against a BOM whose drawing is still being worked on means the
   * store reserves and issues to a bill that is about to change — and material
   * already on the floor is the hardest kind of change to unwind. The BOM gate
   * above catches the obvious case; this catches the one where a BOM exists
   * and engineering has not finished around it.
   *
   * `designApprovalRequired: false` opts a work order out. Some genuinely have
   * no drawing — a rewind, a repair — and forcing one would have somebody
   * attach a blank page to get past the gate.
   */
  if (wo.designApprovalRequired !== false) {
    /*
     * Approved is approved, whichever screen did it.
     *
     * This first asked only for `designApprovedAt` — the per-work-order sign
     * off written by /work-orders/:id/design/approve. But a revision approved
     * through the Design Packages screen, which is how most of them are
     * approved, never sets that field. So a work order showing
     * "Rev R01 · APPROVED" was refused for having an unapproved drawing, which
     * is a gate arguing with the screen above it.
     *
     * The revision's own status is the fact. The per-work-order stamp is a
     * second, stricter sign off that some plants want and this one has not
     * asked for, so it counts when present and is not required.
     */
    const revision = wo.designRevision
      ? await mongoose
          .model("DesignRevision")
          .findById(wo.designRevision)
          .select("revisionNo status")
          .lean()
      : null;

    const approved =
      Boolean(wo.designApprovedAt) || revision?.status === "APPROVED";

    if (!approved) {
      throw conflict(
        revision
          ? `${wo.number} is on drawing ${revision.revisionNo}, which is ${String(
              revision.status || "draft",
            )
              .toLowerCase()
              .replace(/_/g, " ")}. ` +
              "Get the revision approved before the store checks material — reserving against a bill whose " +
              "drawing is still in review puts stock aside for something that may change."
          : `${wo.number} has no drawing attached yet. Engineering attaches and approves it first; ` +
              "checking stock against a BOM that is still moving puts material on the floor that may not be needed.",
      );
    }

    /*
     * Record it on the work order the first time it passes, so the milestone
     * list and the release gate stop asking. The approval happened elsewhere;
     * this is just the work order noticing.
     */
    if (!wo.designApprovedAt && revision?.status === "APPROVED") {
      wo.designApprovedAt = new Date();
      wo.designApprovedRevisionNo = revision.revisionNo;
    }
  }

  const itemIds = wo.components.map((c) => asId(c.item));
  const items = await Item.find({ _id: { $in: itemIds } })
    .select(
      "sku name type uom leadTimeDays movingAverageCost standardCost preferredSupplier reorderLevel",
    )
    .populate("preferredSupplier", "code name")
    .populate("uom", "code")
    .lean();
  const itemMap = new Map(items.map((i) => [String(i._id), i]));
  /* Codes of the BOM-line units, for showing how each requirement was converted. */
  const bomUomIds = [...new Set(wo.components.map((c) => c.bomUom && String(c.bomUom)).filter(Boolean))];
  const bomUomCode = new Map(bomUomIds.length ? (await mongoose.model("Uom").find({ _id: { $in: bomUomIds } }).select("code").lean()).map((u) => [String(u._id), u.code]) : []);

  // Quantities already requisitioned or ordered against this work order.
  const openRequests = await MaterialRequest.find({
    workOrder: wo._id,
    status: { $nin: ["CANCELLED", "REJECTED"] },
  })
    .select("number status lines")
    .lean();

  /*
   * "On request" is what has been asked for and has NOT arrived yet. Material
   * received against a requisition (posted GRN → PO line receivedQty) is
   * already in free stock, so counting it here as well counted it twice: the
   * shortage read low and a new requisition could not be raised once that
   * stock had gone to another job.
   */
  const receivedByLine = new Map();
  if (openRequests.length && mongoose.models.PurchaseOrder) {
    const mrIds = openRequests.map((r) => r._id);
    /* A PO may combine several requisitions (lines.allocations): look for all of them. */
    const pos = await mongoose.models.PurchaseOrder.find({
      $or: [{ materialRequest: { $in: mrIds } }, { materialRequests: { $in: mrIds } }, { "lines.allocations.materialRequest": { $in: mrIds } }],
      status: { $nin: ["CANCELLED", "REJECTED"] },
    }).select("materialRequest lines.item lines.materialRequestLine lines.receivedQty lines.allocations").lean();
    for (const po of pos) {
      for (const pl of po.lines || []) {
        if ((pl.allocations || []).length) {
          /* Consolidated line: what arrived is credited to its requisition lines in allocation order. */
          let left = Number(pl.receivedQty || 0);
          for (const a of pl.allocations) {
            const take = Math.min(left, Math.max(0, Number(a.quantity || 0) - Number(a.releasedQty || 0)));
            if (take > 0) receivedByLine.set(`line:${a.materialRequestLine}`, q6((receivedByLine.get(`line:${a.materialRequestLine}`) || 0) + take));
            left -= take;
          }
          continue;
        }
        const k = pl.materialRequestLine ? `line:${pl.materialRequestLine}` : `item:${po.materialRequest}:${asId(pl.item)}`;
        receivedByLine.set(k, q6((receivedByLine.get(k) || 0) + Number(pl.receivedQty || 0)));
      }
    }
  }
  const onRequest = new Map();
  for (const mr of openRequests) {
    for (const line of mr.lines || []) {
      const key = String(asId(line.item));
      const received = (receivedByLine.get(`line:${line._id}`) || 0) + (receivedByLine.get(`item:${mr._id}:${key}`) || 0);
      const pending = Math.max(0, Number(line.quantity || 0) - received);
      onRequest.set(key, q6((onRequest.get(key) || 0) + pending));
    }
  }

  const rows = [];
  /*
   * The same item can sit on several BOM lines (one per panel or
   * sub-assembly). Free stock and open requests are one pool per item: each
   * line takes from what the lines before it left, so 10 in stock covers
   * 5 + 1 + 3 once — not 10 for every line.
   */
  /* One stock read for every component (same figures as availableQty, item by item) — the
     per-line reads made a 100-line work order's check, and every dashboard built on it, slow. */
  const stockOf = await availableQtyMany(wo.components.map((c) => asId(c.item)), wo.warehouseSource);
  const fifoAll = withBatches && wo.warehouseSource ? await (await import("./fifo.js")).batchesForMany(wo.components.map((c) => asId(c.item)), wo.warehouseSource) : null;
  const fifoOf = new Map();
  const freeLeft = new Map();
  const requestedLeft = new Map();
  for (const comp of wo.components) {
    const key = String(asId(comp.item));
    const item = itemMap.get(key);
    const stock = stockOf.get(key);
    /* The batches an issue from this store would draw, oldest first (FIFO). */
    if (fifoAll && !fifoOf.has(key)) {
      fifoOf.set(key, (fifoAll.get(key) || []).slice(0, 3).map((b) => ({ batchNo: b.batchNo || "", quantity: b.quantity, receivedAt: b.receivedAt })));
    }

    /* Quantities at the ledger's precision (q6), the same figures the issue checks against: rounded
       to two places, 10.752 kg needed and 10.746 kg free both read 10.75 — "available", no shortage
       raised — and then the issue was refused for the 0.006 kg nobody had been told to buy. */
    const required = q6(Number(comp.requiredQty || 0));
    const issued = q6(Number(comp.issuedQty || 0));
    const returned = q6(Number(comp.returnedQty || 0));

    /*
     * Net of returns.
     *
     * `issuedQty` only ever went up: a return incremented `returnedQty` and
     * left it alone. So outstanding never grew back when material came off the
     * floor, and an over-issue could not be undone — the BOM still believed it
     * held everything that had ever gone out.
     *
     * Net is what the work order actually holds, and it is the number both
     * "still needs" and "over-issued" have to be measured against.
     */
    const netIssued = q6(issued - returned);
    const outstanding = q6(Math.max(0, required - netIssued));

    /*
     * Issued beyond what the BOM asked for.
     *
     * Allowed — a storekeeper cuts a 6-metre length off a bar and the offcut
     * goes with it, and refusing that would have them lie about the quantity
     * instead. But it is money out of the plant against a job that did not ask
     * for it, so it is measured and shown until a return brings it back.
     */
    const excess = q6(Math.max(0, netIssued - required));
    if (!freeLeft.has(key)) { freeLeft.set(key, q6(Math.max(0, stock.free))); requestedLeft.set(key, q6(onRequest.get(key) || 0)); }
    const cover = coverLine({ outstanding, free: freeLeft.get(key), requested: requestedLeft.get(key) });
    const free = cover.free;
    const requested = cover.requested;
    const shortage = cover.shortage;
    freeLeft.set(key, cover.freeAfter);
    requestedLeft.set(key, cover.requestedAfter);

    comp.availableQty = free;
    comp.shortageQty = shortage;
    comp.orderedQty = requested;

    rows.push({
      componentId: comp._id,
      item: item
        ? { _id: item._id, sku: item.sku, name: item.name, type: item.type }
        : { _id: asId(comp.item) },
      uom: item?.uom?.code || null,
      requiredQty: required,
      issuedQty: issued,
      returnedQty: returned,
      netIssuedQty: netIssued,
      outstandingQty: outstanding,
      /* Same figure, the name the store screens use: still to issue against the BOM. */
      remainingQty: outstanding,
      /* How the requirement was reached (bomRequirement.js), for the drill-down. Absent on
         lines exploded before exact scaling. */
      calc: comp.basis
        ? {
            basis: comp.basis, bomLine: comp.bomLine, bomQty: comp.bomQty, bomOutputQty: comp.bomOutputQty,
            perUnitQty: comp.perUnitQty, woQty: wo.quantity, netQty: comp.netQty, scrapPct: comp.scrapPct || 0,
            scrapQty: comp.scrapQty, grossQty: comp.grossQty, uomFactor: comp.uomFactor, uomVia: comp.uomVia || null, roundingQty: comp.roundingQty,
            bomUom: comp.bomUom ? bomUomCode.get(String(comp.bomUom)) || null : null,
          }
        : { basis: "LEGACY", woQty: wo.quantity, scrapPct: comp.scrapPct || 0 },
      excessQty: excess,
      onHandQty: q6(stock.quantity),
      fifoBatches: fifoOf.get(key) || [],
      reservedQty: q6(stock.reserved),
      freeQty: free,
      onRequestQty: requested,
      shortageQty: shortage,
      isCritical: Boolean(comp.isCritical),
      leadTimeDays: item?.leadTimeDays || 0,
      estimatedRate: round2(item?.movingAverageCost || item?.standardCost || 0),
      preferredSupplier: item?.preferredSupplier || null,
      status:
        /* Over-issue is reported before shortage: a line can be both — more
           went out than the BOM asked, and the next one still cannot be
           covered — and the one somebody has to act on first is the material
           already off the floor. */
        excess > 0
          ? "OVER_ISSUED"
          : shortage > 0
            ? "SHORTAGE"
            : requested > 0 && outstanding > free
              ? "ON_ORDER"
              : "AVAILABLE",
    });
  }

  const overIssued = rows.filter((r) => r.excessQty > 0);
  const shortages = rows.filter((r) => r.shortageQty > 0);
  const materialStatus = shortages.length
    ? rows.some((r) => r.freeQty > 0)
      ? "PARTIAL"
      : "SHORTAGE"
    : rows.every((r) => r.outstandingQty === 0)
      ? "ISSUED"
      : "AVAILABLE";

  if (persist) {
    wo.materialStatus = materialStatus;
    wo.materialCheckedAt = new Date();
    wo.materialCheckedBy = actor?._id;

    /*
     * A re-check must not drag the work order backwards.
     *
     * This used to move the stage to MATERIAL_SHORTAGE or MATERIAL_READY on
     * every persisted check, unconditionally. So a work order that had been
     * fully issued and moved to IN_PRODUCTION went back to MATERIAL_READY the
     * next time anyone opened the store screen — and if one line was short of
     * the *next* run's needs, back to MATERIAL_SHORTAGE. Which is exactly what
     * WO/2026/00004 shows: every line issued in full, short zero, and a badge
     * reading Material Shortage.
     *
     * The check reports on stock. It should only move a work order that is
     * still waiting on material, and never past a work order the floor has
     * already started.
     */
    const stillWaiting = [
      "MATERIAL_CHECK",
      "MATERIAL_SHORTAGE",
      "MATERIAL_READY",
    ].includes(wo.productionStage);
    const fullyIssued = rows.every((r) => r.outstandingQty === 0);
    const stageBefore = wo.productionStage;

    if (stillWaiting) {
      if (fullyIssued) {
        /* Everything the BOM asked for has gone out. The check is not the
           thing that starts production, but leaving it parked at
           MATERIAL_READY after the store has finished is how a work order
           disappears from everybody's queue at once. */
        moveStage(wo, "IN_PRODUCTION", actor, "All BOM material issued");
        if (!wo.actualStart) wo.actualStart = new Date();
      } else {
        moveStage(
          wo,
          shortages.length ? "MATERIAL_SHORTAGE" : "MATERIAL_READY",
          actor,
          "Store material check",
        );
      }
    }
    await wo.save();

    /* A re-check that finds a new shortfall tells purchasing and the store, as the first
       check on moving to production does (moveToProduction sends that one itself). */
    if (notify && stageBefore !== "MATERIAL_SHORTAGE" && wo.productionStage === "MATERIAL_SHORTAGE") {
      notifyAsync(
        "WorkOrder.materialShortage",
        { ...wo.toObject(), shortageCount: shortages.length },
        { actor, moduleLabel: "Store" },
      );
    }
  }

  const warehouse = wo.warehouseSource
    ? await Warehouse.findById(wo.warehouseSource).select("code name").lean()
    : null;

  return {
    workOrder: {
      _id: wo._id,
      number: wo.number,
      quantity: wo.quantity,
      productionStage: wo.productionStage,
      materialStatus,
      bom: wo.bom,
      bomVersion: wo.bomVersion,
      designRevisionNo: wo.designRevisionNo,
      requiredBy: wo.requiredBy,
      priority: wo.priority,
    },
    warehouse,
    rows,
    summary: {
      components: rows.length,
      /* Issue progress, counted — not inferred from materialStatus, which
         describes stock and not how much of it has gone out. */
      issuedLines: rows.filter(
        (r) => r.outstandingQty === 0 && r.requiredQty > 0,
      ).length,
      outstandingLines: rows.filter((r) => r.outstandingQty > 0).length,
      shortages: shortages.length,
      shortageValue: round2(
        shortages.reduce((s, r) => s + r.shortageQty * r.estimatedRate, 0),
      ),
      /* Over-issue, counted and valued. The value is the point: three lines
         over by a kilo each is housekeeping, three over by a hundred is money
         sitting on the floor against a job that did not ask for it. */
      overIssued: overIssued.length,
      overIssuedValue: round2(
        overIssued.reduce((s, r) => s + r.excessQty * r.estimatedRate, 0),
      ),
      materialStatus,
      checkedAt: wo.materialCheckedAt,
    },
  };
}

/* -------------------------------------------------------------------------- *
 * 5. Store raises the purchase requisition
 * -------------------------------------------------------------------------- */

/**
 * Creates a requisition for the shortfall on a work order.
 *
 * Called with no `lines`, it takes every shortage from a fresh check. Called
 * with lines, it takes exactly what the storekeeper typed — which matters, since
 * they routinely round a 3.4 m shortfall up to a 6 m bar because that is how the
 * material is sold.
 */
/**
 * One requisition run per work order at a time (services/locks.js). Two
 * clicks, or two storekeepers, used to both see the same shortfall and both
 * raise a requisition for it; now the second waits, then finds the first
 * one's quantities "on request" and either raises only what is still short or
 * is told there is nothing left to buy.
 */
export async function raiseRequisition(args) {
  /* Sending names a buyer only from the purchase team of the work order's plant — checked before
     anything is created, so a wrong name cannot leave a draft behind. */
  if (args.send && args.assignTo) {
    const { listBuyers } = await import("./procurementWorkflow.js");
    const plant = (await WorkOrder.findById(args.workOrderId).select("plant").lean())?.plant || null;
    const buyers = await listBuyers({ plant });
    if (!buyers.some((b) => String(b._id) === String(args.assignTo))) {
      throw badRequest("That person is not a purchase employee of this plant — choose someone from the purchase team.");
    }
  }
  const doc = await withLock(`requisition:wo:${args.workOrderId}`, () => raiseRequisitionUnlocked(args), {
    busyMessage: "A requisition is already being raised for this work order — refresh in a moment.",
  });
  return args.send ? sendRaisedRequisition(doc, args) : doc;
}

/**
 * Raised and sent in one act.
 *
 * A requisition is born a draft and reaches the purchase desk only when the store sends it. From
 * the material check that is one more button on the page it lands on. From the shortage list and
 * from a store requisition's shortfall there was no such page: the screen said "raised", the
 * requisition stayed a draft, nobody was told, and Purchase — who could see it listed — was
 * refused when it tried to accept it or buy against it. Work-order requisitions sat there.
 *
 * Sending here goes through the same submitRequisition the button uses, so the status, the review
 * on the purchase desk, the audit line and the notification are the same either way. If the send
 * itself fails the requisition is kept as the draft it is, and the error names it.
 */
export async function sendRaisedRequisition(doc, { assignTo, note, actor } = {}) {
  const { submitRequisition } = await import("./procurementWorkflow.js");
  try {
    const out = await submitRequisition({ id: doc._id, assignTo: assignTo || undefined, note, actor });
    return out.requisition;
  } catch (err) {
    err.message = `${doc.number} was raised but not sent to purchase: ${err.message} It is saved as a draft — open it and send it.`;
    err.details = { ...(err.details && typeof err.details === "object" ? err.details : {}), requisition: { _id: doc._id, number: doc.number, status: "DRAFT", lines: (doc.lines || []).length } };
    throw err;
  }
}

async function raiseRequisitionUnlocked({
  workOrderId,
  lines,
  requiredBy,
  priority,
  remarks,
  actor,
}) {
  const wo = await WorkOrder.findById(workOrderId);
  if (!wo) throw notFound("Work order not found");
  if (!wo.bom)
    throw conflict(
      "This work order has no BOM. A requisition needs a specification to quote against.",
    );
  if (
    wo.productionStage === "ORDER_RECEIVED" ||
    wo.productionStage === "ENGINEERING"
  ) {
    throw conflict(
      "Engineering has not finished with this work order yet — its BOM may still change.",
    );
  }
  /* Order-to-cash: material is planned and bought for a released order (O2C-401..404). */
  await (await import("./o2c/gates.js")).assertReleasable(wo);

  const check = await materialCheck({
    workOrderId: wo._id,
    actor,
    persist: true,
  });
  /* Per item, not per BOM line: an item on two BOM lines is one shortfall (the check pools
     its stock across the lines), and keying by item used to keep only the last line's. */
  const shortageByItem = new Map();
  for (const r of check.rows) {
    const k = String(r.item._id);
    const prev = shortageByItem.get(k);
    shortageByItem.set(k, prev
      ? { ...prev, shortageQty: q6(prev.shortageQty + r.shortageQty), requiredQty: q6(prev.requiredQty + r.requiredQty) }
      : { ...r });
  }

  let requested;
  const typedLines = Array.isArray(lines) && lines.length;
  const unitIds = typedLines
    ? lines.map((l) => l.item).filter((v) => mongoose.isValidObjectId(String(v)))
    : check.rows.filter((r) => r.shortageQty > 0).map((r) => r.item._id);
  const units = new Map((await Item.find({ _id: { $in: unitIds } }).select("uom").populate("uom", "code decimals").lean()).map((i) => [String(i._id), i.uom]));
  if (typedLines) {
    const typedByItem = new Map();
    requested = lines
      .map((input) => {
        const row = shortageByItem.get(String(input.item));
        if (!row)
          throw badRequest(
            "One of the requested items is not a component of this work order.",
          );
        /* No quantity given means the shortfall, as before; an explicit 0 / blank leaves the line out. */
        const typed = input.quantity == null ? (row.shortageQty > 0 ? row.shortageQty : null) : input.quantity;
        if (typed == null || typed === "" || Number(typed) === 0) return null;
        const problem = quantityProblem(typed, units.get(String(input.item)));
        if (problem) throw badRequest(`${row.item.sku || "A line"}: quantity ${problem}.`);
        /* Purchase orders keep two decimals: 10.752 kg is bought as 10.76, never 10.75 (see buyQuantity). */
        const qty = buyQuantity(typed, units.get(String(input.item)));
        /*
         * Nothing short, nothing to buy. Free stock or an open requisition
         * already covers the item, so a requisition for it would buy the same
         * material twice. Rounding a real shortfall up to how it is sold (a
         * 6 m bar for 3.4 m) stays the storekeeper's call, and is noted.
         */
        if (!(row.shortageQty > 0)) {
          throw conflict(
            `${row.item.sku || "That item"} is not short — free stock or an open requisition already covers it. A requisition for it would buy it twice.`,
            { itemId: String(input.item), shortageQty: 0 },
          );
        }
        typedByItem.set(String(input.item), q6((typedByItem.get(String(input.item)) || 0) + qty));
        return {
          row,
          quantity: qty,
          purchaseRounded: qty !== q6(Number(typed)),
          requiredBy: input.requiredBy,
          remarks: input.remarks,
        };
      })
      .filter(Boolean);
    for (const r of requested) {
      const typed = typedByItem.get(String(r.row.item._id));
      if (typed > r.row.shortageQty && !r.remarks) {
        r.remarks = r.purchaseRounded
          ? `Short ${r.row.shortageQty}; requisitioned ${typed} — purchase orders are kept to 2 decimals`
          : `Short ${r.row.shortageQty}; requisitioned ${typed} (rounded up by the store)`;
      }
    }
  } else {
    requested = check.rows
      .filter((r) => r.shortageQty > 0)
      .map((row) => {
        /* Purchase orders keep two decimals: a 10.752 kg shortfall is bought as 10.76, never 10.75 (see buyQuantity). */
        const quantity = buyQuantity(row.shortageQty, units.get(String(row.item._id)));
        return {
          row,
          quantity,
          ...(quantity > row.shortageQty ? { remarks: `Short ${row.shortageQty}; requisitioned ${quantity} — purchase orders are kept to 2 decimals` } : {}),
        };
      });
  }

  if (!requested.length)
    throw conflict(
      "There is no shortfall to purchase — every component is covered by free stock or an open request.",
    );

  const order = wo.salesOrder
    ? await salesOrderModel()
        .findById(wo.salesOrder)
        .select("number customer deliveryDate promisedDate")
        .lean()
    : null;
  const due =
    requiredBy || wo.requiredBy || order?.deliveryDate || order?.promisedDate;

  const doc = await MaterialRequest.create({
    number: await nextNumber("MaterialRequest"),
    date: new Date(),
    requiredBy: due,
    source: "WORK_ORDER",
    workOrder: wo._id,
    workOrderNumber: wo.number,
    salesOrder: wo.salesOrder,
    job: wo.job,
    bom: wo.bom,
    bomVersion: wo.bomVersion,
    customer: wo.customer,
    warehouse: wo.warehouseSource,
    priority: priority || wo.priority || "NORMAL",
    lines: requested.map(
      ({
        row,
        quantity,
        requiredBy: lineDue,
        remarks: lineRemarks,
      }) => ({
        item: row.item._id,
        description: row.item.name,
        quantity,
        bomQty: row.requiredQty,
        availableQty: row.freeQty,
        shortageQty: row.shortageQty,
        /* No price on a requisition (round 65): the purchase team prices the order. */
        requiredBy: lineDue || due,
        status: "OPEN",
        remarks: lineRemarks,
      }),
    ),
    status: "DRAFT",
    procurementStatus: "NOT_STARTED",
    remarks:
      remarks ||
      `Shortfall against ${wo.number} (BOM v${wo.bomVersion || "—"})`,
    createdBy: actor?._id,
  });

  await WorkOrder.updateOne(
    { _id: wo._id },
    { $addToSet: { materialRequests: doc._id } },
  );

  await recordAudit({
    action: "CREATE",
    module: "purchase",
    entityType: "MaterialRequest",
    entityId: doc._id,
    entityNumber: doc.number,
    actor,
    message: `Raised by store against ${wo.number} — ${doc.lines.length} short line(s)`,
  });

  return doc;
}

/* -------------------------------------------------------------------------- *
 * 6. Store issues material against the BOM
 * -------------------------------------------------------------------------- */

/**
 * Issues (or takes back) material for a work order.
 *
 * This is the store's counterpart to the material check: having established
 * what the BOM needs and confirmed it is on the shelf, someone physically hands
 * it over, and the ledger has to hear about it in the same breath.
 *
 * Three things it insists on:
 *
 *   - An approved BOM. Issuing against a work order with no BOM produces stock
 *     movements nobody can later explain.
 *   - Engineering finished. If the BOM might still change, so might the
 *     quantities, and material already on the floor cannot be un-issued neatly.
 *   - Either the quantity is within what the BOM still asks for, or the person
 *     types a reason. Over-issue happens constantly and legitimately — two
 *     frames scrapped, re-cut from fresh bar — and refusing it outright just
 *     teaches people to issue against a different work order.
 *
 * The whole thing runs in one transaction with the ledger post, so a failure
 * halfway through does not leave the work order claiming material the warehouse
 * still has.
 */
/**
 * One issue (or return) per work order at a time. The work order is read
 * before the stock transaction and saved inside it, so two issues running
 * together each started from the same issuedQty and the second overwrote the
 * first's count (stock moved twice, the work order recorded it once).
 */
export async function issueMaterial(args) {
  return withLock(`issue:wo:${args.workOrderId}`, () => issueMaterialUnlocked(args), {
    busyMessage: "Material is being issued to this work order right now — refresh in a moment.",
  });
}

async function issueMaterialUnlocked({
  workOrderId,
  lines,
  direction = "ISSUE",
  overrideReason,
  warehouse,
  actor,
  /* Called inside the transaction once the issue is posted, so a caller's own record (a store requisition's
     issued counts) commits or rolls back with the stock movement instead of being saved separately after it. */
  onPosted,
}) {
  if (!["ISSUE", "RETURN"].includes(direction))
    throw badRequest("Direction must be ISSUE or RETURN.");

  /* Defense-in-depth: only Store (inventory.post) can issue or return stock against a work order. */
  if (actor?.permissionSet && !actor.permissionSet.has("inventory.post") && !actor.permissionSet.has("*")) {
    throw forbidden("Only Store can issue or return material against a work order.");
  }

  const wo = await WorkOrder.findById(workOrderId);
  if (!wo) throw notFound("Work order not found");
  if (!wo.bom || !wo.components?.length)
    throw conflict(
      "This work order has no BOM. Attach an approved BOM before issuing anything against it.",
    );
  if (["ORDER_RECEIVED", "ENGINEERING"].includes(wo.productionStage)) {
    throw conflict(
      "Engineering has not finished with this work order — its BOM may still change.",
    );
  }
  if (wo.status === "CANCELLED")
    throw conflict("This work order is cancelled.");

  /*
   * Which store this comes out of.
   *
   * The caller's choice wins, then the work order's own. If neither is set,
   * fall back to the plant's issuing store rather than refusing: a plant with
   * one raw-material store has nothing to choose between, and the old refusal
   * — "set a source warehouse on it first" — pointed at a field no screen
   * exposed, so there was no way to comply with it.
   *
   * The fallback is only taken when it is unambiguous. Two candidate stores is
   * a real decision and the refusal then names them, which is a question
   * somebody can answer.
   */
  let store = warehouse || wo.warehouseSource;

  if (!store) {
    const Warehouse = mongoose.model("Warehouse");
    const candidates = await Warehouse.find({
      isActive: true,
      type: { $in: ["RAW", "GENERAL", "STORES"] },
      ...(wo.plant ? { plant: wo.plant } : {}),
    })
      .select("code name isDefault")
      .lean();

    const chosen =
      candidates.find((w) => w.isDefault) ||
      (candidates.length === 1 ? candidates[0] : null);

    if (!chosen) {
      throw badRequest(
        candidates.length > 1
          ? `${wo.number} has no issuing store and this plant has several: ` +
              `${candidates.map((w) => w.code).join(", ")}. Choose one on the issue screen, ` +
              "or set it on the work order so it stops asking."
          : "No raw-material store is set up for this plant. Create a warehouse of type RAW or GENERAL first — " +
              "material has to come out of somewhere.",
      );
    }

    store = chosen._id;
    /* Remembered, so the next issue against this work order does not ask
       again and the material check reads the same store. */
    wo.warehouseSource = chosen._id;
    /* No transaction is open yet at this point: `session` was an undefined name here and threw
       a ReferenceError on exactly this path (work order without an issuing store). */
    await wo.save();
  }

  /*
   * Lines are matched by BOM LINE, not by item.
   *
   * A BOM can carry the same item twice — WO/2026/00006 has GI WASHER 12MM at
   * 0.25 KG on one line and 1.5 KG on another, for two different assemblies.
   * Matching by item found the first line every time: the 1.5 KG issue landed
   * on the 0.25 KG line, over-issued it, and left the 1.5 KG line at zero
   * forever. "92 of 93 lines, 1 still owed" could never clear however many
   * times the store issued.
   *
   * `component` is the work order's own component `_id`, which the material
   * check has always returned as `componentId` and nothing used. Requests
   * without one — older screens, scripts — are split across that item's lines
   * in order, filling what is still owed before anything goes over, so a
   * duplicate item can never again swallow an issue meant for its twin.
   */
  /* Quantities are taken as typed, never rounded: a figure with more decimals than the
     item's unit takes (2.5 NOS, 0.1255 KG) is refused rather than quietly altered. */
  const unitOf = new Map(
    (await Item.find({ _id: { $in: (lines || []).map((l) => l?.item).filter((v) => mongoose.isValidObjectId(String(v))) } })
      .select("sku uom").populate("uom", "code decimals").lean()).map((i) => [String(i._id), i]),
  );
  const requested = [];
  for (const l of lines || []) {
    if (l?.quantity == null || l.quantity === "" || Number(l.quantity) === 0) continue;
    const unit = unitOf.get(String(l.item));
    const problem = quantityProblem(l.quantity, unit?.uom);
    if (problem) throw badRequest(`${unit?.sku || "A line"}: quantity ${problem}.`);
    const quantity = Number(l.quantity);
    const base = {
      item: String(l.item),
      batchNo: l.batchNo,
      remarks: l.remarks,
    };

    if (l.component) {
      requested.push({ ...base, component: String(l.component), quantity });
      continue;
    }

    const twins = wo.components.filter(
      (c) => String(asId(c.item)) === base.item,
    );
    if (twins.length <= 1) {
      requested.push({
        ...base,
        component: twins[0] ? String(twins[0]._id) : null,
        quantity,
      });
      continue;
    }

    /* Split across the duplicates: owed first, in BOM order, then any excess
       onto the last line so an over-issue still lands somewhere visible. */
    let left = quantity;
    twins.forEach((c, i) => {
      if (left <= 0) return;
      const owed = q6(
        direction === "RETURN"
          ? componentFigures(c).returnable
          : Number(c.requiredQty || 0) -
              Number(c.issuedQty || 0) +
              Number(c.returnedQty || 0),
      );
      const take =
        i === twins.length - 1 ? left : Math.max(0, Math.min(left, owed));
      if (take > 0) {
        requested.push({
          ...base,
          component: String(c._id),
          quantity: q6(take),
        });
        left = q6(left - take);
      }
    });
  }

  const componentOf = (line) =>
    (line.component &&
      wo.components.find((c) => String(c._id) === line.component)) ||
    wo.components.find((c) => String(asId(c.item)) === line.item);
  if (!requested.length)
    throw badRequest("Enter a quantity on at least one component.");

  const isReturn = direction === "RETURN";

  // Validate everything before a single movement is written.
  /* Stock is checked per ITEM across the whole request. With duplicate BOM
     lines split into separate requests, checking each on its own would let
     0.25 and 1.5 of the same washer both pass against 1.6 on hand. */
  const demandByItem = new Map();
  for (const line of requested) {
    const comp = componentOf(line);
    if (!comp)
      throw badRequest(
        "One of the lines is not a component of this work order.",
      );

    if (isReturn) {
      /* Wasted material is not with the job any more, so it cannot come back. */
      const { returnable, wasted } = componentFigures(comp);
      if (line.quantity > returnable) {
        throw conflict(
          `Only ${returnable} of that component was issued and not yet returned${wasted ? ` (${wasted} recorded as wasted)` : ""}.`,
        );
      }
    } else {
      const outstanding = q6(
        Number(comp.requiredQty || 0) -
          Number(comp.issuedQty || 0) +
          Number(comp.returnedQty || 0),
      );
      /* The screen shows the need to two decimals (7.17 for 7.168); the store typing what it read is
         issuing the need, not more than it — the issue is trimmed to the exact figure (round 68). */
      if (line.quantity > outstanding && line.quantity <= Math.round(outstanding * 100) / 100 + 1e-9) line.quantity = outstanding;
      if (line.quantity > outstanding && !overrideReason) {
        throw conflict(
          `Issuing ${line.quantity} exceeds the ${outstanding} the BOM still asks for. Record a reason to proceed.`,
          { itemId: line.item, requested: line.quantity, outstanding },
        );
      }
      const demand = q6((demandByItem.get(line.item) || 0) + line.quantity);
      demandByItem.set(line.item, demand);
      const stock = await availableQty(line.item, store);
      if (demand > stock.free) {
        throw conflict(
          `Not enough free stock. ${stock.free} available, ${demand} requested across this issue.`,
          {
            itemId: line.item,
            available: stock.free,
            requested: demand,
          },
        );
      }
    }
  }

  const result = await withTransaction(async (session) => {
    /*
     * The work order is read again inside the transaction, on every attempt.
     *
     * A transaction that hits a write conflict on a stock balance (another
     * work order issuing the same item at the same moment) is retried from
     * the top. The counts used to be added to the work order read before the
     * transaction, so the lines already counted in the failed attempt were
     * counted again in the retry: the store moved 75 kg and the work order
     * recorded 110. Starting each attempt from the stored figures makes the
     * retry count each line exactly once.
     */
    const live = session ? await WorkOrder.findById(wo._id).session(session) : wo;
    if (!live) throw notFound("Work order not found");
    const liveComponentOf = (line) =>
      (line.component && live.components.find((c) => String(c._id) === line.component)) ||
      live.components.find((c) => String(asId(c.item)) === line.item);
    /* The same limits, against the figures this attempt will write. */
    for (const line of requested) {
      const comp = liveComponentOf(line);
      if (!comp) throw badRequest("One of the lines is not a component of this work order.");
      if (isReturn && line.quantity > componentFigures(comp).returnable) {
        throw conflict(`Only ${componentFigures(comp).returnable} of that component was issued and not yet returned.`);
      }
      if (!isReturn && !overrideReason && line.quantity > q6(Number(comp.requiredQty || 0) - Number(comp.issuedQty || 0) + Number(comp.returnedQty || 0))) {
        throw conflict(`Issuing ${line.quantity} exceeds what the BOM still asks for. Record a reason to proceed.`);
      }
    }

    /* What the job holds of each component and what it was charged for it — returns are credited at that, not at
       the store's current average (services/woMaterialCost.js). Read inside the attempt, like the counts, and
       before this return's own document exists. */
    const holdings = isReturn ? await loadHoldings(live, session) : null;

    const [issue] = await MaterialIssue.create(
      [
        {
          number: await nextNumber("MaterialIssue"),
          workOrder: wo._id,
          direction,
          date: new Date(),
          warehouse: store,
          lines: requested.map((l) => ({
            item: l.item,
            component: l.component || liveComponentOf(l)?._id,
            uom: unitOf.get(l.item)?.uom?._id,
            quantity: l.quantity,
            batchNo: l.batchNo,
            remarks: l.remarks,
          })),
          overrideReason,
          status: "POSTED",
          postedAt: new Date(),
          postedBy: actor?._id,
          createdBy: actor?._id,
        },
      ],
      session ? { session } : {},
    );

    let cost = 0;
    for (const [lineIndex, line] of requested.entries()) {
      const context = {
        item: line.item,
        warehouse: store,
        batchNo: line.batchNo,
        movementType: isReturn ? "RETURN_IN" : "PRODUCTION_CONSUME",
        referenceType: "MaterialIssue",
        referenceId: issue._id,
        referenceNumber: issue.number,
        user: actor,
        remarks:
          overrideReason || line.remarks || `Store issue for ${wo.number}`,
      };

      let lineValue = 0;

      if (isReturn) {
        /* A return goes back to the batch it came from, which is why the
           screen asks for it. With no batch named it joins the unbatched pool
           rather than guessing at an origin. */
        const held = holdings.get(String(liveComponentOf(line)?._id));
        const rate = chargedRate(held, line.batchNo || "");
        const entry = await postMovementLine(
          { ...context, direction: "IN", quantity: line.quantity, ...(rate != null ? { unitCost: rate } : {}) },
          session,
        );
        lineValue = entry.value || 0;
        drawDown(held, line.batchNo || "", line.quantity, lineValue);
        issue.lines[lineIndex].batchesUsed = [{ batchNo: line.batchNo || "", quantity: line.quantity, unitCost: entry.unitCost || 0 }];
      } else {
        /*
         * Issues draw FIFO, oldest batch first, at each batch's own cost.
         *
         * This used to post a single OUT against `line.batchNo` — and the
         * screens do not collect a batch, so everything landed on the unnamed
         * batch and costed at its blended average. Careful receiving produced
         * batch records nothing ever drew from, and a work order issued after
         * a price rise was costed at a rate nobody had paid.
         *
         * `issueFifo` posts one ledger entry per batch it touches, so the work
         * order's material cost is the sum of what those specific goods
         * actually cost.
         */
        const { consumeReservation } = await import("./stockService.js");
        await consumeReservation({ referenceType: "WorkOrder", referenceId: wo._id, item: line.item, warehouse: store, quantity: line.quantity }, session);
        const out = await issueFifo(
          { ...context, quantity: line.quantity },
          session,
        );
        lineValue = out.totalValue;
        /* Which batches FIFO actually drew from — kept on the issue so the
           store and the work order can see them, not only the ledger. */
        const used = (out.entries || []).map((e) => ({
          batchNo: e.batchNo || "",
          quantity: q6(e.quantity),
          unitCost: e.unitCost || 0,
        }));
        issue.lines[lineIndex].batchesUsed = used;
        issue.lines[lineIndex].batchNo = used.map((u) => u.batchNo || "unbatched").join(", ");
        issue.lines[lineIndex].unitCost = line.quantity ? round2(lineValue / line.quantity) : 0;
        /* What is issued no longer needs holding for this work order. */

      }

      cost = round2(cost + lineValue * (isReturn ? -1 : 1));

      const comp = liveComponentOf(line);
      if (!comp) continue;
      if (isReturn)
        /* `issuedQty` is the running total of what has ever gone out and stays
           that way — it is the audit figure. `returnedQty` is what came back,
           and the material check subtracts one from the other. That is what
           lets a return clear an over-issue instead of leaving it flagged
           forever. */
        comp.returnedQty = q6(
          Number(comp.returnedQty || 0) + line.quantity,
        );
      else comp.issuedQty = q6(Number(comp.issuedQty || 0) + line.quantity);
      /* consumed = issued − returned − wasted. It used to go up with every issue and never come
         down, so a return left the job "consuming" material that was back on the shelf. */
      syncConsumed(comp);
    }

    live.materialCost = round2(Number(live.materialCost || 0) + cost);
    live.totalCost = round2(
      Number(live.materialCost || 0) + Number(live.operationCost || 0),
    );
    /*
     * Where the work order goes once material has moved.
     *
     * This used to set materialStatus to ISSUED and then move the stage to
     * MATERIAL_READY — which is the stage meaning "ready to be issued". So a
     * fully issued work order sat on the board saying Material Ready forever,
     * and nothing distinguished it from one nobody had touched.
     *
     * Measured net of returns, for the same reason the material check is:
     * issuedQty only ever goes up, so a work order whose material had gone out
     * and come back would still have read as fully issued.
     */
    const netOf = (c) =>
      q6(Number(c.issuedQty || 0) - Number(c.returnedQty || 0));
    /*
     * Measured at the precision stock is kept in.
     *
     * A requirement is exact to six decimals (28.672 litres of epoxy for eight
     * units); a stock movement is recorded to two, because that is what the
     * store counts and types. Compared exactly, 28.67 issued against 28.672
     * required left the work order a fifth of a millilitre short of complete —
     * for ever. It never read as issued, it never went to the floor on its own,
     * and the order's control tower sat on "issue material to production" with
     * nothing left to issue. The material check already calls that residue
     * nothing (it rounds the outstanding to two decimals); this now agrees.
     */
    const fullyIssued = live.components.every(
      (c) => round2(Number(c.requiredQty || 0) - netOf(c)) <= 0,
    );
    const partlyIssued = live.components.some((c) => netOf(c) > 0);

    if (fullyIssued) {
      live.materialStatus = "ISSUED";
      /* Straight to the floor. Material in hand is the only thing production
         was waiting on, and a separate "now start it" click is a step nobody
         performs — the work order simply sits. */
      if (
        ["MATERIAL_CHECK", "MATERIAL_SHORTAGE", "MATERIAL_READY"].includes(
          live.productionStage,
        )
      ) {
        moveStage(live, "IN_PRODUCTION", actor, "All BOM material issued");
        if (!live.actualStart) live.actualStart = new Date();
      }
    }
    /*
     * Part-issued is deliberately NOT written to materialStatus.
     *
     * The first version set it to PARTIAL here — but the material check
     * already uses PARTIAL to mean "some lines are short of stock", so the one
     * word carried two meanings and each writer overwrote the other. How much
     * has been issued is a count over the components, and the screens now read
     * it from there directly, where it cannot go stale.
     */
    void partlyIssued;
    await live.save({ session });
    /* The batches FIFO drew from, written back onto the issue document. */
    await issue.save(session ? { session } : {});
    if (onPosted) await onPosted({ issue, session });

    await recordAudit(
      {
        action: "POST",
        module: "inventory",
        entityType: "MaterialIssue",
        entityId: issue._id,
        entityNumber: issue.number,
        actor,
        message:
          `${isReturn ? "Returned" : "Issued"} ${requested.length} line(s) against ${wo.number}` +
          (overrideReason ? ` (override: ${overrideReason})` : ""),
      },
      session,
    );

    return {
      materialIssue: issue,
      lines: requested.length,
      owedLines: live.components.filter((c) => netOf(c) < Number(c.requiredQty || 0)).length,
      fullyIssued,
    };
  });

  /* Production hears that material is on its way to the floor (in-app). */
  notifyAsync(
    "WorkOrder.materialIssued",
    { _id: wo._id, number: wo.number, issueNumber: result.materialIssue.number, direction, lines: result.lines, owedLines: result.owedLines, fullyIssued: result.fullyIssued },
    { actor, moduleLabel: "Store" },
  );

  return { ...result, workOrder: await getWorkOrder(wo._id) };
}

/* -------------------------------------------------------------------------- *
 * Reads
 * -------------------------------------------------------------------------- */

export async function getWorkOrder(id) {
  const wo = await WorkOrder.findById(id)
    .populate("item", "sku name type")
    .populate("customer", "code name")
    .populate("salesOrder", "number date customerPoNumber deliveryDate status")
    .populate("bom", "code number version status quantity orderPackage packageRef")
    .populate("pendingBom", "code number version status customerName customerCode salesOrderNumber approval.status components.item updatedAt")
    .populate({ path: "pendingDesignRevision", select: "revisionNo status package updatedAt", populate: { path: "package", select: "code number title customerName customerCode" } })
    .populate("designPackage", "code number title status currentRevision orderPackage packageRef customerName derivedFrom")
    .populate("designRevision", "revisionNo status effectiveDate")
    .populate("components.item", "sku name type")
    .populate("components.uom", "code")
    .populate("warehouseSource", "code name")
    .populate("warehouseTarget", "code name")
    .populate(
      "materialRequests",
      "number status procurementStatus date",
    )
    .lean();
  if (!wo) throw notFound("Work order not found");
  wo.parallelDesignActive = await (await import("./o2c/gates.js")).parallelDesignForOrder(wo.salesOrder);
  /* The voltage ratio is written on the sales order line (round 105), not on the product. */
  if (wo.salesOrder && wo.salesOrderLine) {
    const so = await salesOrderModel().findOne({ _id: wo.salesOrder._id || wo.salesOrder, "lines._id": wo.salesOrderLine }, { "lines.$": 1 }).lean();
    const line = so?.lines?.[0];
    if (line?.voltageRatio) wo.voltageRatio = line.voltageRatio;
  }
  return wo;
}

export async function listWorkOrders({
  stage,
  materialStatus,
  salesOrder,
  engineeringStatus,
  search,
  limit = 50,
} = {}) {
  const filter = {
    isActive: { $ne: false },
    status: { $ne: "CANCELLED" },
    productionStage: { $ne: "CANCELLED" },
  };
  if (stage) filter.productionStage.$in = String(stage).split(",");
  if (materialStatus)
    filter.materialStatus = { $in: String(materialStatus).split(",") };
  if (engineeringStatus) filter.engineeringStatus = engineeringStatus;
  if (salesOrder) filter.salesOrder = salesOrder;
  if (search) {
    const rx = new RegExp(
      String(search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      "i",
    );
    filter.$or = [
      { number: rx },
      { salesOrderNumber: rx },
      { customerPoNumber: rx },
    ];
  }

  return WorkOrder.find(filter)
    .sort({ priority: -1, requiredBy: 1, createdAt: -1 })
    .limit(Math.min(Number(limit) || 50, 200))
    .select(
      "number item quantity producedQty status productionStage engineeringStatus materialStatus priority requiredBy salesOrder salesOrderNumber customer bom bomVersion designRevisionNo materialCheckedAt",
    )
    .populate("item", "sku name")
    .populate("customer", "code name")
    .populate("salesOrder", "number")
    .lean();
}

/**
 * What may be attached to this work order: the order package's approved BOMs and drawings, or —
 * for the first work order of an order, before its package holds any — the product's approved
 * library to start from. Never every approved BOM of the product presented as this order's,
 * never a drawing of another product (services/orderPackages.js engineeringOptions).
 */
export async function engineeringOptions(workOrderId) {
  return (await import("./orderPackages.js")).engineeringOptions(workOrderId);
}

/** Kept for callers of the old names: the same lists, package first. */
export async function eligibleBoms(workOrderId) {
  return (await engineeringOptions(workOrderId)).boms;
}
export async function eligibleDesigns(workOrderId) {
  return (await engineeringOptions(workOrderId)).designs;
}

/** Material movements already booked against a work order. */
export async function listMaterialIssues(workOrderId) {
  return MaterialIssue.find({ workOrder: workOrderId })
    .sort({ createdAt: -1 })
    .populate("lines.item", "sku name")
    .populate("warehouse", "code name")
    .populate("postedBy", "name")
    .lean();
}

/**
 * Goods have landed — re-read the shortage on the work orders that were waiting for them.
 *
 * The material check writes what it found onto the work order (materialStatus and the
 * per-component shortageQty). Those figures are a photograph of the stock at the moment the
 * store ran the check, so a work order that was short when the requisition went out stayed
 * short on every screen after the GRN posted, until somebody thought to open the material
 * screen and run the check again. The control tower read the same stale figure and kept the
 * order parked at "material available?" while the material was on the shelf.
 *
 * Posting the receipt is the moment the answer changes, so the re-read belongs here. It only
 * touches work orders still waiting on material (materialCheck itself refuses to drag a work
 * order backwards), it books nothing, and a failure never fails the receipt.
 */
export async function refreshMaterialAfterReceipt({ grn, actor }) {
  if (!grn) return [];
  const woIds = new Set();
  const mrIds = [];
  const add = (v) => { if (v) woIds.add(String(v)); };
  const addMr = (v) => { if (v) mrIds.push(v); };
  add(grn.workOrder);
  addMr(grn.materialRequest);
  if (grn.purchaseOrder) {
    const po = await PurchaseOrder.findById(grn.purchaseOrder)
      .select("workOrder materialRequest materialRequests")
      .lean();
    add(po?.workOrder);
    addMr(po?.materialRequest);
    for (const m of po?.materialRequests || []) addMr(m);
  }
  if (mrIds.length) {
    const mrs = await MaterialRequest.find({ _id: { $in: mrIds } }).select("workOrder").lean();
    for (const m of mrs) add(m.workOrder);
  }
  if (!woIds.size) return [];
  /* Only work orders the store has already checked and that have not started: the check is a
     re-read of what it found, never a first check nobody asked for, and never a word on a job
     the floor is already building. */
  const waiting = await WorkOrder.find({
    _id: { $in: [...woIds] },
    materialStatus: { $nin: [null, "NOT_CHECKED", "ISSUED"] },
    productionStage: {
      $in: ["ORDER_RECEIVED", "ENGINEERING", "READY_FOR_PRODUCTION", "MATERIAL_CHECK", "MATERIAL_SHORTAGE", "MATERIAL_READY"],
    },
  })
    .select("_id")
    .lean();
  const done = [];
  for (const wo of waiting) {
    try {
      await materialCheck({ workOrderId: wo._id, actor, persist: true, withBatches: false, notify: false });
      done.push(String(wo._id));
    } catch (err) {
      /* A stale shortage is a reporting problem; it must never undo a posted receipt. */
      logger.warn(`Material re-check after ${grn.number || "a receipt"} failed on one work order: ${err?.message || err}`);
    }
  }
  return done;
}

export default {
  listOrderQueue,
  acceptOrder,
  attachBomFromFile,
  openWorkOrder,
  attachEngineering,
  attachPackage,
  moveToProduction,
  materialCheck,
  refreshMaterialAfterReceipt,
  raiseRequisition,
  sendRaisedRequisition,
  issueMaterial,
  listMaterialIssues,
  getWorkOrder,
  listWorkOrders,
  eligibleBoms,
  eligibleDesigns,
  engineeringOptions,
  floorReadiness,
};
