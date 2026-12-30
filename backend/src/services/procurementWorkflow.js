import mongoose from "mongoose";
import {
  MaterialRequest,
  Rfq,
  SupplierQuotation,
  PurchaseOrder,
  Supplier,
  WorkOrder,
  Item,
} from "../models/index.js";
import { nextNumber } from "./numberSeries.js";
import { submitDocument, decideDocument } from "./documentFlow.js";
import { recordAudit } from "./audit.js";
import { withTransaction } from "../config/db.js";
import { withLock } from "./locks.js";
import { computeTotals, round2 } from "../utils/totals.js";
import { badRequest, conflict, forbidden, notFound } from "../utils/errors.js";
/* Email and an in-app row from one call (notificationCentre); email alone used to leave the bell empty. */
import { announceAsync as notifyAsync } from "./notificationCentre.js";
import { validateProcurementDivision } from "./prDivisions.js";

/**
 * Purchase requisition → RFQ → supplier quotations → comparison → purchase order.
 *
 * The rule this file exists to enforce is a single sentence: a purchase order is
 * only ever raised against an approved requisition. Everything else here —
 * the RFQ, the comparison sheet, the selection — is the buyer's working method
 * between those two points, and the code stays out of the way of it. A buyer
 * with a standing rate contract skips the RFQ and goes straight from the
 * approved requisition to the order; a buyer spending real money runs the full
 * three-quote comparison. Both paths end at the same gate.
 *
 * Approval itself is not reimplemented here. `documentFlow` already owns submit
 * and decide, and routes through the existing approval engine, so a policy the
 * plant configures for purchase orders applies to these ones too without any
 * special-casing.
 */

const asId = (v) => (v && v._id ? v._id : v);

/* -------------------------------------------------------------------------- *
 * Requisition
 * -------------------------------------------------------------------------- */

export async function listRequisitions({
  status,
  procurementStatus,
  workOrder,
  source,
  search,
  assigned,
  actor,
  limit = 50,
} = {}) {
  const filter = {};
  /* assigned=me (my assigned requisitions), none (not yet assigned) or a user id. */
  if (assigned === "me" && actor?._id) filter["assignment.to"] = actor._id;
  else if (assigned === "none") filter["assignment.to"] = null;
  else if (assigned && /^[a-f0-9]{24}$/i.test(String(assigned))) filter["assignment.to"] = assigned;
  if (status) filter.status = { $in: String(status).split(",") };
  if (procurementStatus)
    filter.procurementStatus = { $in: String(procurementStatus).split(",") };
  if (workOrder) filter.workOrder = workOrder;
  if (source) filter.source = source;
  if (search) {
    const rx = new RegExp(
      String(search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      "i",
    );
    filter.$or = [{ number: rx }, { workOrderNumber: rx }];
  }

  /*
   * The list shows one line per requisition and, of its material lines, only how many there are.
   * So it reads the fields the list draws and nothing else: the material lines come back as bare
   * ids (the count is still `lines.length`, as every screen expects), and the assignment history
   * stays on the requisition's own page, which is the only place it is read.
   *
   * On a loaded plant a hundred requisitions carried 2,995 bytes each, of which the lines and the
   * assignment history were 1,365 — a megabyte and a half of detail nobody on this screen looks at
   * for every ten openings.
   */
  return MaterialRequest.find(filter)
    .sort({ createdAt: -1 })
    .limit(Math.min(Number(limit) || 50, 200))
    .select(
      "number date requiredBy source workOrder workOrderNumber salesOrder bom bomVersion customer"
      + " priority lines._id estimatedValue rfqs purchaseOrders procurementStatus status approval"
      + " remarks createdBy isActive createdAt updatedAt owner submittedAt submittedBy review"
      + " updatedBy assignment sharedWith attachments division procurementDivision",
    )
    .populate("workOrder", "number item quantity productionStage")
    .populate("salesOrder", "number")
    .populate("customer", "code name")
    .lean();
}

export async function getRequisition(id) {
  const doc = await MaterialRequest.findById(id)
    /* approvedSuppliers: which suppliers each line's item is approved for — the ticked-items actions
       (add to a supplier, enquiry, order) say per item whether it can go to the chosen supplier. */
    .populate("lines.item", "sku name type specifications catalogueMake catalogueNo hsnSac leadTimeDays preferredSupplier approvedSuppliers.supplier approvedSuppliers.source")
    .populate("lines.uom", "code")
    .populate(
      "workOrder",
      "number item quantity productionStage bomVersion designRevisionNo requiredBy",
    )
    .populate("salesOrder", "number customerPoNumber deliveryDate")
    .populate("customer", "code name")
    .populate("bom", "code version status")
    .populate("warehouse", "code name")
    .populate("department", "code name")
    /* Who raised it: a draft says so on both desks, so the purchase team knows whom to ask. */
    .populate("createdBy", "name email")
    .populate("assignment.to", "name email")
    .populate("attachments", "originalName mimeType bytes createdAt")
    .populate("rfqs", "number date dueDate status suppliers selectedQuotation")
    .populate(
      "purchaseOrders",
      "number date status grandTotal supplier receiptStatus",
    )
    .lean();
  if (!doc) throw notFound("Purchase requisition not found");
  return { ...doc, pricing: await requisitionPricing(doc) };
}

/**
 * What the requisition was estimated at, and what it was actually bought for:
 * per line the PO rate (weighted over every PO allocation of the line, from the
 * POs themselves) beside the estimate, and the totals. Only live POs count.
 */
export async function requisitionPricing(mr) {
  const pos = await PurchaseOrder.find({
    status: { $nin: ["CANCELLED", "REJECTED"] },
    $or: [{ materialRequest: mr._id }, { materialRequests: mr._id }, { "lines.allocations.materialRequest": mr._id }],
  }).select("number supplier status lines materialRequest").populate("supplier", "name").lean();
  const perLine = new Map();
  for (const po of pos) {
    for (const pl of po.lines || []) {
      const allocs = (pl.allocations || []).length
        ? pl.allocations.filter((a) => String(a.materialRequest) === String(mr._id))
        : (pl.materialRequestLine && String(po.materialRequest) === String(mr._id) ? [{ materialRequestLine: pl.materialRequestLine, quantity: pl.quantity, releasedQty: 0 }] : []);
      for (const a of allocs) {
        const qty = round2(Number(a.quantity || 0) - Number(a.releasedQty || 0));
        if (!(qty > 0)) continue;
        const cur = perLine.get(String(a.materialRequestLine)) || { qty: 0, value: 0, orders: [] };
        cur.qty = round2(cur.qty + qty);
        cur.value = round2(cur.value + qty * Number(pl.rate || 0));
        cur.orders.push({ po: po._id, number: po.number, supplier: po.supplier?.name, rate: pl.rate, quantity: qty, taxRate: pl.taxRate });
        perLine.set(String(a.materialRequestLine), cur);
      }
    }
  }
  const lines = (mr.lines || []).map((l) => {
    const p = perLine.get(String(l._id));
    const estimated = round2(Number(l.quantity || 0) * Number(l.estimatedRate || 0));
    return {
      line: l._id, estimatedRate: Number(l.estimatedRate || 0), estimatedValue: estimated,
      orderedQty: p?.qty || 0, actualRate: p?.qty ? round2(p.value / p.qty) : null, actualValue: p?.value || 0,
      variance: p?.qty ? round2(p.value - p.qty * Number(l.estimatedRate || 0)) : null, orders: p?.orders || [],
      noPriceHistory: !(Number(l.estimatedRate) > 0),
    };
  });
  return {
    lines,
    estimatedValue: round2(lines.reduce((t, l) => t + l.estimatedValue, 0)),
    actualValue: round2(lines.reduce((t, l) => t + l.actualValue, 0)),
  };
}

/**
 * A requisition raised by hand, with no work order behind it.
 *
 * Consumables, tooling, a broken hand-drill — the store buys plenty that no BOM
 * ever asked for. Routing all of that through a fake work order to satisfy the
 * software is worse than letting it in the front door, so this exists and takes
 * the same approval path as a BOM-driven one.
 */
/**
 * Manual requisition. A double submit (same person, same items and
 * quantities, within two minutes) returns a clear refusal naming the first
 * requisition instead of creating a second one.
 */
export async function createRequisition(args) {
  const { withLock } = await import("./locks.js");
  return withLock(`requisition:manual:${args?.actor?._id}`, () => createRequisitionUnlocked(args), {
    busyMessage: "Your previous requisition is still being saved — check the list before submitting again.",
  });
}

/** Pure: a fingerprint of the lines, order-independent. Tested. */
export function requisitionFingerprint(lines = []) {
  return lines.map((l) => `${String(l.item?._id || l.item)}:${Number(l.quantity || 0)}`).sort().join("|");
}

/**
 * A purchase requisition is for materials: every line must name an active
 * item from the ITEM MASTER (Item with isProduct false). Products — what the
 * plant sells and builds — are bought through production, not requisitioned
 * by hand. A line with a quantity but no item is refused rather than silently
 * dropped. Shared by the manual requisition and the generic create route.
 */
export async function assertItemMasterLines(rawLines = []) {
  const withQty = (rawLines || []).map((l, i) => ({ l, n: i + 1 })).filter(({ l }) => Number(l?.quantity) > 0 || l?.item);
  const missing = withQty.filter(({ l }) => !l.item).map(({ n }) => n);
  if (missing.length) throw badRequest(`Line ${missing.join(", ")}: pick the item from the item master — a requisition line cannot be free text.`);
  const ids = [...new Set(withQty.map(({ l }) => String(l.item?._id || l.item)))];
  if (!ids.every((id) => /^[a-f\d]{24}$/i.test(id))) throw badRequest("One of the lines does not name a valid item.");
  const found = await Item.find({ _id: { $in: ids } }).select("sku name isProduct isActive").lean();
  if (found.length !== ids.length) throw badRequest("One or more of those items is not on the item master.");
  const products = found.filter((i) => i.isProduct === true).map((i) => i.sku);
  if (products.length) throw badRequest(`${products.join(", ")} ${products.length > 1 ? "are products" : "is a product"} (Product Master). A purchase requisition takes materials from the Item Master.`);
  const inactive = found.filter((i) => i.isActive === false).map((i) => i.sku);
  if (inactive.length) throw badRequest(`${inactive.join(", ")} ${inactive.length > 1 ? "are" : "is"} inactive on the item master.`);
  return found;
}

async function createRequisitionUnlocked({ payload = {}, actor }) {
  if (payload.source === "PROJECT_BOQ") throw badRequest("Raise a BOQ requisition from its National project.");
  await assertItemMasterLines(payload.lines);
  const lines = (payload.lines || [])
    .map((l) => ({
      item: l.item,
      description: l.description,
      uom: l.uom || undefined,
      quantity: round2(Number(l.quantity || 0)),
      /* No price on a requisition (round 65): the purchase team prices the order. */
      requiredBy: l.requiredBy || payload.requiredBy,
      status: "OPEN",
      remarks: l.remarks,
    }))
    .filter((l) => l.item && l.quantity > 0);

  if (!lines.length)
    throw badRequest(
      "A requisition needs at least one line with an item and a quantity.",
    );

  if (actor?._id) {
    const recent = await MaterialRequest.find({
      createdBy: actor._id,
      createdAt: { $gte: new Date(Date.now() - 2 * 60_000) },
      status: { $nin: ["CANCELLED", "REJECTED"] },
    }).select("number lines.item lines.quantity").lean();
    const fp = requisitionFingerprint(lines);
    const twin = recent.find((r) => requisitionFingerprint(r.lines || []) === fp);
    if (twin) throw conflict(`This looks like a repeat of ${twin.number}, raised a moment ago with the same items and quantities. Open it instead of raising it again.`);
  }

  const items = await Item.find({ _id: { $in: lines.map((l) => l.item) } })
    .select("sku name uom movingAverageCost standardCost")
    .lean();
  const byId = new Map(items.map((i) => [String(i._id), i]));
  if (items.length !== new Set(lines.map((l) => String(l.item))).size) {
    throw badRequest("One or more of those items is not on the item master.");
  }

  for (const line of lines) {
    const item = byId.get(String(line.item));
    if (!line.description) line.description = item?.name;
    if (!line.uom) line.uom = item?.uom;
  }

  /* The division a general requisition is filed under, when the person chose one (they hold several). */
  let division;
  if (payload.division) {
    const code = String(payload.division).trim().toUpperCase();
    const known = await mongoose.connection.db.collection("divisions").findOne({ code, active: { $ne: false } });
    if (!known) throw badRequest(`Unknown division ${code}.`);
    division = code;
  }

  const procurementDivision=validateProcurementDivision(payload.procurementDivision,division);
  const doc = await MaterialRequest.create({
    number: await nextNumber("MaterialRequest"),
    date: new Date(),
    ...(division ? { division } : {}),
    ...(procurementDivision ? { procurementDivision } : {}),
    requiredBy: payload.requiredBy,
    source: payload.source || "MANUAL",
    warehouse: payload.warehouse || undefined,
    department: payload.department || undefined,
    priority: payload.priority || "NORMAL",
    lines,
    status: "DRAFT",
    procurementStatus: "NOT_STARTED",
    remarks: payload.remarks,
    createdBy: actor?._id,
  });

  await recordAudit({
    action: "CREATE",
    module: "purchase",
    entityType: "MaterialRequest",
    entityId: doc._id,
    entityNumber: doc.number,
    actor,
    message: `Raised by hand — ${lines.length} line(s)`,
  });

  return doc;
}

/** Edits are only allowed while the requisition is still the requester's to change. */
export async function updateRequisition({ id, payload = {}, actor }) {
  const doc = await MaterialRequest.findById(id);
  if (!doc) throw notFound("Purchase requisition not found");
  if (doc.nationalProject && payload.lines !== undefined) {
    throw conflict("BOQ lines are locked. Cancel this request and select the corrected quantities on the project.");
  }
  if (!["DRAFT", "REJECTED"].includes(doc.status)) {
    throw conflict(
      `${doc.number} is ${String(doc.status).toLowerCase().replace(/_/g, " ")} and can no longer be edited. Cancel it and raise a new one.`,
    );
  }
  if ((doc.lines || []).some((l) => Number(l.orderedQty || 0) > 0)) {
    throw conflict(
      "Part of this requisition has already been ordered — editing it now would misstate what was approved.",
    );
  }

  for (const field of [
    "requiredBy",
    "priority",
    "warehouse",
    "department",
    "remarks",
  ]) {
    if (payload[field] !== undefined) doc[field] = payload[field];
  }

  if (Array.isArray(payload.lines)) {
    const lines = payload.lines
      .map((l) => ({
        item: l.item,
        description: l.description,
        uom: l.uom || undefined,
        quantity: round2(Number(l.quantity || 0)),
        bomQty: l.bomQty,
        availableQty: l.availableQty,
        shortageQty: l.shortageQty,
        requiredBy: l.requiredBy || doc.requiredBy,
        status: "OPEN",
        remarks: l.remarks,
      }))
      .filter((l) => l.item && l.quantity > 0);
    if (!lines.length)
      throw badRequest("A requisition needs at least one line.");
    doc.lines = lines;
  }

  doc.updatedBy = actor?._id;
  await doc.save();

  await recordAudit({
    action: "UPDATE",
    module: "purchase",
    entityType: "MaterialRequest",
    entityId: doc._id,
    entityNumber: doc.number,
    actor,
  });
  return doc;
}

export async function cancelRequisition({ id, reason, actor }) {
  const doc = await MaterialRequest.findById(id);
  if (!doc) throw notFound("Purchase requisition not found");
  if (doc.status === "CANCELLED") return doc;
  if ((doc.lines || []).some((l) => Number(l.orderedQty || 0) > 0)) {
    throw conflict(
      "Purchase orders have already been raised against this requisition. Cancel those first.",
    );
  }
  if (!reason)
    throw badRequest(
      "A cancellation needs a reason — the store will want to know why.",
    );

  if (doc.source === "PROJECT_BOQ") {
    // Do not release the plan if a buyer has claimed a line since this read.
    doc.$where = { status: doc.status, "lines.orderedQty": { $not: { $gt: 0 } } };
  }
  doc.status = "CANCELLED";
  doc.remarks = `${doc.remarks ? `${doc.remarks}\n` : ""}Cancelled: ${reason}`;
  doc.updatedBy = actor?._id;
  try {
    await doc.save();
  } catch (error) {
    if (doc.source === "PROJECT_BOQ" && error.name === "DocumentNotFoundError")
      throw conflict("This requisition changed during cancellation. Reload and check its orders.");
    throw error;
  }

  if (doc.workOrder) {
    await WorkOrder.updateOne(
      { _id: doc.workOrder },
      { $pull: { materialRequests: doc._id } },
    );
  }

  await recordAudit({
    action: "CANCEL",
    module: "purchase",
    entityType: "MaterialRequest",
    entityId: doc._id,
    entityNumber: doc.number,
    actor,
    message: reason,
  });
  return doc;
}

/** Sends the requisition to the purchase desk for review. It carries no price (round 65). */

export async function submitRequisition({ id, actor, assignTo, note }) {
  const doc = await MaterialRequest.findById(id);
  if (!doc) throw notFound("Purchase requisition not found");
  /* The store names the purchase employee who will work it (validated before anything is saved). */
  const buyer = assignTo ? await buyerFor(assignTo, doc) : null;
  if (!doc.lines?.length)
    throw conflict("There is nothing on this requisition to approve.");
  if (!["DRAFT", "REJECTED"].includes(doc.status)) {
    throw conflict(`${doc.number} is ${String(doc.status).toLowerCase().replace(/_/g, " ")} — only a draft (or a returned / rejected requisition) is submitted.`);
  }
  doc.submittedAt = new Date();
  doc.submittedBy = actor?._id;
  if (buyer) applyAssignment(doc, buyer, actor, note);
  await doc.save();

  /*
   * A purchase requisition is reviewed by the purchase desk — the assigned buyer or the
   * purchase team accepts, returns or rejects it — and is never put through an approval chain.
   * An approval rule for requisitions (e.g. a management "critical approval") used to be applied
   * here and held routine PRs until management signed them off; Purchase is the desk that
   * decides them (Setup › Approval configuration says so).
   */
  const now = new Date();
  const res = await MaterialRequest.updateOne({ _id: doc._id, status: { $in: ["DRAFT", "REJECTED"] } }, {
    $set: { status: "PENDING_APPROVAL", approval: { status: "PENDING" }, review: { desk: "PURCHASE", state: "PENDING", at: now }, updatedBy: actor?._id },
  });
  if (res.modifiedCount !== 1) throw conflict(`${doc.number} was sent a moment ago — reload.`);
  const out = { required: false, doc: await MaterialRequest.findById(doc._id) };

  await recordAudit({
    action: "SUBMIT",
    module: "purchase",
    entityType: "MaterialRequest",
    entityId: doc._id,
    entityNumber: doc.number,
    actor,
    message: `Sent to the purchase desk for review${doc.assignment?.toName ? ` — assigned to ${doc.assignment.toName}` : ""}`,
  });

  /* Fired after the audit write, not before: the mail says "this happened", and
     it should only say so once the record of it is safely down. */
  notifyAsync("MaterialRequest.submitted", await getRequisition(doc._id), { actor, moduleLabel: "Purchase" });

  return { requisition: out.doc, approvalRequired: out.required };
}

/**
 * Sends several drafts to the purchase desk in one go: each through submitRequisition, so each is
 * checked, audited and announced exactly as when it is sent alone. One that cannot be sent (already
 * sent, cancelled, empty) is reported with its reason and does not stop the rest.
 */
export async function sendRequisitions({ ids = [], assignTo, note, actor }) {
  const list = [...new Set([].concat(ids || []).map(String))].filter((x) => /^[a-f0-9]{24}$/i.test(x)).slice(0, 100);
  if (!list.length) throw badRequest("Choose the requisition(s) to send to purchase.");
  const results = [];
  for (const id of list) {
    try {
      const out = await submitRequisition({ id, assignTo: assignTo || undefined, note, actor });
      results.push({ _id: id, number: out.requisition.number, ok: true, status: out.requisition.status });
    } catch (err) {
      const doc = await MaterialRequest.findById(id).select("number status").lean().catch(() => null);
      results.push({ _id: id, number: doc?.number || null, ok: false, status: doc?.status || null, reason: err.message });
    }
  }
  return { results, sent: results.filter((r) => r.ok).length };
}

/** Requisitions by status, as this user sees them; plus the two that wait on nobody. */
export async function requisitionCounts({ actor } = {}) {
  const [byStatus, unassigned, mine] = await Promise.all([
    MaterialRequest.aggregate([{ $group: { _id: "$status", n: { $sum: 1 } } }]),
    MaterialRequest.countDocuments({ status: "PENDING_APPROVAL", "assignment.to": null }),
    actor?._id ? MaterialRequest.countDocuments({ status: "PENDING_APPROVAL", "assignment.to": actor._id }) : 0,
  ]);
  const status = Object.fromEntries(byStatus.map((r) => [r._id || "UNKNOWN", r.n]));
  return {
    status,
    total: byStatus.reduce((t, r) => t + r.n, 0),
    /* Drafts and returned requisitions: with the store, not yet with purchase. */
    notSent: (status.DRAFT || 0),
    /* Sent to the desk, no buyer named: the manager assigns it or a buyer takes it up. */
    waitingUnassigned: unassigned,
    waitingOnMe: mine,
  };
}

/**
 * Pure: may this person accept, return or reject the requisition? (round 65)
 *   assigned to a buyer  that buyer, the purchase manager (purchase.approve) or an administrator —
 *                        not every buyer: the rest of the desk sees it but does not decide it
 *   not assigned yet     the purchase manager or an administrator, or a buyer (purchase.update) of
 *                        the desk, which takes it in hand
 * Never the person who raised it (checked by the caller as well). Tested.
 */
export function reviewRight(doc = {}, actor = {}) {
  const has = (k) => Boolean(actor?.permissionSet?.has?.(k));
  const to = doc.assignment?.to ? String(doc.assignment.to?._id || doc.assignment.to) : null;
  if (has("admin.update")) return { ok: true, as: "ADMIN" };
  if (has("purchase.approve")) return { ok: true, as: "MANAGER" };
  if (to && to === String(actor?._id)) return { ok: true, as: "ASSIGNEE" };
  if (to) return { ok: false, reason: `${doc.number || "This requisition"} is assigned to ${doc.assignment?.toName || "another buyer"} — they or the purchase manager review it.` };
  if (has("purchase.update")) return { ok: true, as: "DESK" };
  return { ok: false, reason: `${doc.number || "This requisition"} is reviewed by the purchase desk.` };
}

/**
 * Purchase's decision on a requisition: ACCEPT, REJECT (reason) or RETURN to the store for
 * changes (reason). Decided on the purchase desk by the purchase team (purchase.update /
 * purchase.approve) or by the buyer it is assigned to — never by an approval chain, and never by
 * the person who raised it.
 *
 * A requisition sent before requisitions left the approval engine may still have an open
 * approval request (a "critical approval" by management, say). Purchase decides it here all the
 * same, and that request is closed with a note, so it leaves the approvers' queues.
 */
export async function decideRequisition({ id, action, comment, actor }) {
  const doc = await MaterialRequest.findById(id);
  if (!doc) throw notFound("Purchase requisition not found");
  const a = String(action || "").toUpperCase();
  const act = { ACCEPT: "APPROVE", APPROVE: "APPROVE", REJECT: "REJECT", RETURN: "REQUEST_CHANGES", REQUEST_CHANGES: "REQUEST_CHANGES" }[a];
  if (!act) throw badRequest("Decide with ACCEPT, REJECT or RETURN.");
  if (act !== "APPROVE" && String(comment || "").trim().length < 5) throw badRequest(act === "REJECT" ? "Give the reason for rejecting (at least 5 characters)." : "Say what the store has to change (at least 5 characters).");
  if (String(doc.createdBy) === String(actor?._id) && !actor?.permissionSet?.has?.("admin.update")) throw conflict("You raised this requisition — someone else on the purchase desk reviews it.");
  const right = reviewRight(doc, actor);
  if (!right.ok) throw forbidden(right.reason);
  const team = right.as !== "ASSIGNEE";
  if (doc.status !== "PENDING_APPROVAL") throw conflict(`${doc.number} is ${String(doc.status).toLowerCase().replace(/_/g, " ")} — there is nothing to decide.`);

  const now = new Date();
  const res = await MaterialRequest.updateOne({ _id: doc._id, status: "PENDING_APPROVAL" }, { $set: {
    status: act === "APPROVE" ? "APPROVED" : act === "REJECT" ? "REJECTED" : "DRAFT",
    "approval.status": act === "APPROVE" ? "APPROVED" : act === "REJECT" ? "REJECTED" : "CHANGES_REQUESTED",
    ...(act === "APPROVE" ? { "approval.approvedBy": actor?._id, "approval.approvedAt": now } : {}),
    ...(act === "REJECT" ? { "approval.rejectedBy": actor?._id, "approval.rejectedAt": now } : {}),
    review: { desk: "PURCHASE", state: act === "REQUEST_CHANGES" ? "RETURNED" : act === "APPROVE" ? "ACCEPTED" : "REJECTED", by: actor?._id, byName: actor?.name, at: now, comment: String(comment || "").trim().slice(0, 500) },
  } });
  if (res.modifiedCount !== 1) throw conflict(`${doc.number} was decided by someone else a moment ago — reload.`);

  /* An approval request left open from before: closed, with the reason, so no approver acts on it. */
  if (doc.approval?.requestId) {
    const { ApprovalRequest } = await import("../models/index.js");
    const closed = await ApprovalRequest.updateOne({ _id: doc.approval.requestId, status: "PENDING" }, {
      $set: { status: "CANCELLED", closedAt: now },
      $push: { history: { action: "CANCEL", by: actor?._id, byName: actor?.name, at: now, comment: `Purchase requisitions are reviewed by the purchase desk — ${a === "ACCEPT" || a === "APPROVE" ? "accepted" : a === "REJECT" ? "rejected" : "returned"} by ${actor?.name || "purchase"}` } },
    });
    if (closed.modifiedCount) {
      await recordAudit({ action: "CANCEL", module: "purchase", entityType: "MaterialRequest", entityId: doc._id, entityNumber: doc.number, actor,
        message: "Open approval request closed — purchase requisitions are reviewed by the purchase desk, not an approval chain" });
    }
  }

  const word = act === "APPROVE" ? "Accepted" : act === "REJECT" ? "Rejected" : "Returned to the store";
  await recordAudit({ action: act === "APPROVE" ? "APPROVE" : act === "REJECT" ? "REJECT" : "RETURN", module: "purchase", entityType: "MaterialRequest", entityId: doc._id, entityNumber: doc.number, actor,
    message: `${word} by ${team ? "purchase" : "the assigned buyer"}${comment ? ` — ${String(comment).trim().slice(0, 300)}` : ""}` });
  const view = await getRequisition(doc._id);
  notifyAsync(act === "APPROVE" ? "MaterialRequest.approved" : act === "REJECT" ? "MaterialRequest.rejected" : "MaterialRequest.returned", view, { actor, comment, moduleLabel: "Purchase" });
  return { requisition: view, approvalStatus: act === "APPROVE" ? "APPROVED" : act === "REJECT" ? "REJECTED" : "DRAFT" };
}

/* -------------------------------------------------------------------------- *
 * Assignment: the purchase employee who works a requisition
 * -------------------------------------------------------------------------- */

const BUYER_KEYS = ["purchase.update", "purchase.create"];

/**
 * The purchase employees a requisition can be assigned to: active users whose role (or a direct
 * grant) gives purchase.update or purchase.create — not administrators through the "*" grant —
 * who work in the requisition's plant (or in every plant).
 */
export async function listBuyers({ plant } = {}) {
  const { Role, User } = await import("../models/index.js");
  const roles = await Role.find({ permissions: { $in: [...BUYER_KEYS, "purchase.*"] } }).select("_id name code").lean();
  const users = await User.find({
    isActive: { $ne: false },
    deletedAt: null,
    $or: [{ roles: { $in: roles.map((r) => r._id) } }, { extraPermissions: { $in: BUYER_KEYS } }],
  }).select("name email roles plants deniedPermissions").populate("roles", "name code").sort({ name: 1 }).lean();
  return users
    .filter((u) => !BUYER_KEYS.every((k) => (u.deniedPermissions || []).includes(k)))
    .filter((u) => !plant || !(u.plants || []).length || u.plants.some((p) => String(p) === String(plant)))
    .map((u) => ({ _id: u._id, name: u.name, email: u.email, roles: (u.roles || []).map((r) => r.name || r.code) }));
}

async function buyerFor(userId, doc) {
  if (!/^[a-f0-9]{24}$/i.test(String(userId || ""))) throw badRequest("Choose the purchase employee to assign it to.");
  const buyers = await listBuyers({ plant: doc.plant });
  const buyer = buyers.find((b) => String(b._id) === String(userId));
  if (!buyer) throw badRequest("That person is not a purchase employee of this plant — choose someone from the purchase team.");
  return buyer;
}

function applyAssignment(doc, buyer, actor, note) {
  const prev = doc.assignment?.to ? String(doc.assignment.to) : null;
  const at = new Date();
  doc.assignment = { to: buyer._id, toName: buyer.name, by: actor?._id, byName: actor?.name, at, note: note ? String(note).trim().slice(0, 300) : undefined };
  doc.assignmentHistory = [...(doc.assignmentHistory || []), { to: buyer._id, toName: buyer.name, by: actor?._id, byName: actor?.name, at, note: note ? String(note).trim().slice(0, 300) : undefined }];
  /* Visibility: the assignee sees it (record visibility "own" includes what is shared with you); the previous assignee no longer does. */
  const shared = (doc.sharedWith || []).map(String).filter((u) => u !== prev || u === String(doc.owner) || u === String(doc.createdBy));
  if (!shared.includes(String(buyer._id))) shared.push(String(buyer._id));
  doc.sharedWith = shared;
  return prev;
}

/**
 * Assigns (or reassigns) a requisition to a purchase employee. The purchase manager
 * (purchase.approve) may do it at any time before it is closed; the store only while it waits for
 * purchase's review (pending approval, nothing bought yet).
 */
export async function assignRequisition({ id, userId, note, actor }) {
  const doc = await MaterialRequest.findById(id);
  if (!doc) throw notFound("Purchase requisition not found");
  if (["CANCELLED", "CLOSED", "COMPLETED"].includes(doc.status)) throw conflict(`${doc.number} is ${String(doc.status).toLowerCase()} — there is nothing to assign.`);
  if (["DRAFT", "REJECTED"].includes(doc.status)) throw conflict(`${doc.number} is not with purchase — the store picks the buyer when it sends it.`);
  const manager = actor?.permissionSet?.has?.("purchase.approve") || actor?.permissionSet?.has?.("admin.update");
  /* The store may correct its choice only while the requisition waits for purchase's review. */
  if (!manager && (doc.status !== "PENDING_APPROVAL" || (doc.procurementStatus && doc.procurementStatus !== "NOT_STARTED"))) {
    throw conflict(`Purchase has already taken up ${doc.number}; only the purchase manager can reassign it now.`);
  }
  const buyer = await buyerFor(userId, doc);
  if (String(doc.assignment?.to || "") === String(buyer._id)) return getRequisition(doc._id);
  const prev = applyAssignment(doc, buyer, actor, note);
  await doc.save();
  await recordAudit({ action: "UPDATE", module: "purchase", entityType: "MaterialRequest", entityId: doc._id, entityNumber: doc.number, actor,
    message: `${prev ? "Reassigned" : "Assigned"} to ${buyer.name}${note ? ` — ${String(note).trim().slice(0, 200)}` : ""}` });
  const view = await getRequisition(doc._id);
  notifyAsync("MaterialRequest.assigned", view, { actor, comment: note, moduleLabel: "Purchase" });
  return view;
}

/** The gate every downstream document passes through. */
function assertApproved(requisition) {
  if (requisition.status === "APPROVED") return;
  if (requisition.status === "PENDING_APPROVAL") {
    throw conflict(
      `${requisition.number} is still with the approver. Purchasing cannot commit against it yet.`,
    );
  }
  if (requisition.status === "REJECTED") {
    throw conflict(
      `${requisition.number} was rejected. Revise it and resubmit rather than ordering against it.`,
    );
  }
  throw conflict(
    `${requisition.number} is ${String(requisition.status).toLowerCase().replace(/_/g, " ")} — only an approved requisition can be purchased against.`,
  );
}

/* -------------------------------------------------------------------------- *
 * RFQ
 * -------------------------------------------------------------------------- */

export async function createRfq({
  requisitionId,
  supplierIds,
  dueDate,
  lineIds,
  remarks,
  actor,
}) {
  const mr = await MaterialRequest.findById(requisitionId);
  if (!mr) throw notFound("Purchase requisition not found");
  assertApproved(mr);

  const suppliers = (supplierIds || []).filter(Boolean);
  if (!suppliers.length)
    throw badRequest("Pick at least one supplier to send the enquiry to.");

  const found = await Supplier.find({
    _id: { $in: suppliers },
    ...(await import('./supplierRegistration.js')).eligibleSupplierFilter(),
  })
    .select("_id name")
    .lean();
  if (found.length !== suppliers.length)
    throw badRequest(
      "One or more selected suppliers is missing, inactive, blocked or ineligible under the current supplier ordering policy.",
    );

  /*
   * Round 111: the ticked lines (lineIds), each asked for what is still open on it — the quantity
   * already ordered is not enquired again. A ticked line that is fully ordered or cancelled is named
   * and refused rather than dropped. Without lineIds (older callers) every open line, at what is open.
   */
  const ticked = Array.isArray(lineIds) && lineIds.length > 0;
  const openOf = (l) => round2(Number(l.quantity || 0) - Number(l.orderedQty || 0));
  const chosen = ticked
    ? mr.lines.filter((l) => lineIds.map(String).includes(String(l._id)))
    : mr.lines.filter((l) => l.status !== "CANCELLED" && openOf(l) > 0);
  if (ticked && chosen.length !== new Set(lineIds.map(String)).size) throw badRequest(`One of the ticked lines is not on ${mr.number}.`);
  if (ticked) {
    const shut = chosen.filter((l) => l.status === "CANCELLED" || !(openOf(l) > 0));
    if (shut.length) {
      throw conflict(`Nothing is left to enquire for ${shut.map((l) => l.description || "a line").join(", ")} — ${shut.length === 1 ? "it is" : "they are"} fully ordered or cancelled on ${mr.number}. Untick ${shut.length === 1 ? "it" : "them"}.`, { code: "NOTHING_OPEN" });
    }
  }
  const source = chosen;
  if (!source.length) throw badRequest("No requisition lines selected.");

  /* Only suppliers approved for at least one of these items may be asked. */
  const { mappingFor } = await import("./supplierItems.js");
  const map = await mappingFor(source.map((l) => asId(l.item)));
  const covering = (sid) => source.filter((l) => map.get(String(asId(l.item)))?.suppliers.has(String(sid))).length;
  const notEligible = found.filter((f) => covering(f._id) === 0);
  if (notEligible.length) {
    throw badRequest(
      `${notEligible.map((f) => f.name).join(", ")} ${notEligible.length === 1 ? "is" : "are"} not an approved supplier for any item on this enquiry. ` +
      "Map the supplier to the item on the Item Master (or the supplier's page) first.",
      { code: "SUPPLIER_NOT_MAPPED" },
    );
  }
  /* Ticked items: each must be approved for at least one supplier asked — nobody could quote it otherwise. */
  if (ticked) {
    const uncovered = source.filter((l) => !found.some((f) => map.get(String(asId(l.item)))?.suppliers.has(String(f._id))));
    if (uncovered.length) {
      throw badRequest(
        `None of the suppliers asked is approved for ${uncovered.map((l) => map.get(String(asId(l.item)))?.sku || l.description || "an item").join(", ")}. ` +
        "Add a supplier approved for it, untick it, or approve a supplier for it first (Add Selected Items to Supplier).",
        { code: "ITEM_NOT_COVERED", items: uncovered.map((l) => String(l._id)) },
      );
    }
  }

  const rfq = await Rfq.create({
    number: await nextNumber("Rfq"),
    date: new Date(),
    dueDate: dueDate || mr.requiredBy,
    suppliers,
    materialRequest: mr._id,
    workOrder: mr.workOrder,
    salesOrder: mr.salesOrder,
    lines: source.map((l) => ({
      item: asId(l.item),
      description: l.description,
      /* What is still open on the line, in the line's own unit — never the full quantity again. */
      quantity: openOf(l),
      uom: asId(l.uom),
      requiredBy: l.requiredBy || mr.requiredBy,
      materialRequestLine: l._id,
    })),
    status: "DRAFT",
    remarks,
    createdBy: actor?._id,
  });

  mr.rfqs = [...new Set([...(mr.rfqs || []).map(String), String(rfq._id)])];
  mr.procurementStatus = "RFQ_SENT";
  await mr.save();

  await recordAudit({
    action: "CREATE",
    module: "purchase",
    entityType: "Rfq",
    entityId: rfq._id,
    entityNumber: rfq.number,
    actor,
    message: `Raised from ${mr.number} to ${suppliers.length} supplier(s) for ${source.length} item(s)${ticked ? " (ticked)" : ""}: ${source.map((l) => `${map.get(String(asId(l.item)))?.sku || l.description} × ${openOf(l)}`).join(", ")}`,
  });

  notifyAsync("Rfq.raised", rfq.toObject(), { actor, moduleLabel: "Purchase" });

  return rfq;
}

export async function listRfqs({
  status,
  materialRequest,
  workOrder,
  search,
  limit = 50,
} = {}) {
  const filter = {};
  if (status) filter.status = { $in: String(status).split(",") };
  if (materialRequest) filter.materialRequest = materialRequest;
  if (workOrder) filter.workOrder = workOrder;
  if (search) {
    const rx = new RegExp(
      String(search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      "i",
    );
    filter.number = rx;
  }

  const rows = await Rfq.find(filter)
    .sort({ createdAt: -1 })
    .limit(Math.min(Number(limit) || 50, 200))
    .populate("suppliers", "code name")
    .populate("materialRequest", "number status workOrderNumber")
    .populate("selectedQuotation", "number supplier grandTotal")
    .lean();

  /* How many suppliers have actually replied. Without it the list shows an RFQ
     as open with no way to tell whether it is waiting on suppliers or waiting
     on the buyer, which is the only question anyone asks of this screen. */
  const counts = await SupplierQuotation.aggregate([
    {
      $match: {
        rfq: { $in: rows.map((r) => r._id) },
        status: { $ne: "CANCELLED" },
      },
    },
    { $group: { _id: "$rfq", responses: { $sum: 1 } } },
  ]);
  const byRfq = new Map(counts.map((c) => [String(c._id), c.responses]));

  return rows.map((r) => ({
    ...r,
    invited: r.suppliers?.length || 0,
    responses: byRfq.get(String(r._id)) || 0,
  }));
}

export async function updateRfq({ id, payload = {}, actor }) {
  const rfq = await Rfq.findById(id);
  if (!rfq) throw notFound("RFQ not found");
  if (rfq.selectedQuotation || rfq.awards?.length)
    throw conflict(
      `${rfq.number} has been awarded and can no longer be changed.`,
    );

  if (payload.dueDate !== undefined) rfq.dueDate = payload.dueDate;
  if (payload.remarks !== undefined) rfq.remarks = payload.remarks;

  if (Array.isArray(payload.supplierIds)) {
    const added=payload.supplierIds.filter(s=>!rfq.suppliers.map(String).includes(String(s)));
    if(added.length)await (await import('./supplierRegistration.js')).assertRegistered(added);
    const quoted = await SupplierQuotation.find({
      rfq: rfq._id,
      status: { $ne: "CANCELLED" },
    })
      .select("supplier")
      .lean();
    const quotedIds = quoted.map((q) => String(q.supplier));
    const removed = rfq.suppliers
      .map(String)
      .filter((sid) => !payload.supplierIds.map(String).includes(sid));
    const stillQuoted = removed.filter((sid) => quotedIds.includes(sid));
    if (stillQuoted.length) {
      throw conflict(
        "A supplier who has already quoted cannot be removed from the enquiry — the comparison would stop showing who was asked.",
      );
    }
    rfq.suppliers = payload.supplierIds;
  }

  rfq.updatedBy = actor?._id;
  await rfq.save();
  await recordAudit({
    action: "UPDATE",
    module: "purchase",
    entityType: "Rfq",
    entityId: rfq._id,
    entityNumber: rfq.number,
    actor,
  });
  return rfq;
}

export async function cancelRfq({ id, reason, actor }) {
  const rfq = await Rfq.findById(id);
  if (!rfq) throw notFound("RFQ not found");
  if (rfq.selectedQuotation || rfq.awards?.length)
    throw conflict(
      `${rfq.number} has been awarded. Cancel the purchase order instead.`,
    );
  if (!reason) throw badRequest("Say why the enquiry is being dropped.");

  rfq.status = "CANCELLED";
  rfq.remarks = `${rfq.remarks ? `${rfq.remarks}\n` : ""}Cancelled: ${reason}`;
  await rfq.save();

  if (rfq.materialRequest) {
    const others = await Rfq.countDocuments({
      materialRequest: rfq.materialRequest,
      status: { $ne: "CANCELLED" },
    });
    if (!others)
      await MaterialRequest.updateOne(
        { _id: rfq.materialRequest },
        { $set: { procurementStatus: "NOT_STARTED" } },
      );
  }

  await recordAudit({
    action: "CANCEL",
    module: "purchase",
    entityType: "Rfq",
    entityId: rfq._id,
    entityNumber: rfq.number,
    actor,
    message: reason,
  });
  return rfq;
}

export async function getRfq(id) {
  const rfq = await Rfq.findById(id)
    .populate(
      "suppliers",
      "code name email phone rating onTimeDeliveryPct qualityRejectPct",
    )
    .populate("lines.item", "sku name type")
    .populate("lines.uom", "code")
    .populate("materialRequest", "number status workOrderNumber requiredBy")
    .populate("workOrder", "number bomVersion designRevisionNo")
    .lean();
  if (!rfq) throw notFound("RFQ not found");
  return rfq;
}

/**
 * Records what a supplier came back with.
 *
 * Rates arrive keyed by RFQ line rather than by item, because a supplier can
 * legitimately quote the same item twice at different rates for different
 * delivery dates.
 */
export async function recordSupplierQuotation({
  rfqId,
  supplierId,
  lines,
  leadTimeDays,
  validUntil,
  paymentTermDays,
  supplierRefNo,
  freight,
  otherCharges,
  remarks,
  actor,
}) {
  const rfq = await Rfq.findById(rfqId);
  if (!rfq) throw notFound("RFQ not found");
  if (rfq.selectedQuotation || rfq.status === "COMPLETED")
    throw conflict(
      `${rfq.number} has already been awarded. Reopen it before adding another quote.`,
    );
  if (!rfq.suppliers.map(String).includes(String(supplierId))) {
    throw badRequest(
      "That supplier was not on this enquiry. Add them to the RFQ first, so the comparison stays honest about who was asked.",
    );
  }

  const existing = await SupplierQuotation.findOne({
    rfq: rfq._id,
    supplier: supplierId,
    status: { $ne: "CANCELLED" },
  }).lean();
  if (existing)
    throw conflict(
      `A quotation from this supplier is already recorded against ${rfq.number} (${existing.number}).`,
    );

  const payload = {
    number: await nextNumber("SupplierQuotation"),
    rfq: rfq._id,
    materialRequest: rfq.materialRequest,
    workOrder: rfq.workOrder,
    supplier: supplierId,
    supplierRefNo,
    date: new Date(),
    validUntil,
    leadTimeDays,
    paymentTermDays,
    lines: (lines || []).map((input) => {
      const rfqLine =
        rfq.lines.id(input.rfqLine) ||
        rfq.lines.find((l) => String(l.item) === String(input.item));
      if (!rfqLine)
        throw badRequest(
          "A quoted line does not correspond to anything on this enquiry.",
        );
      return {
        item: asId(rfqLine.item),
        description: rfqLine.description,
        quantity: Number(input.quantity ?? rfqLine.quantity),
        uom: asId(rfqLine.uom),
        rate: Number(input.rate || 0),
        discountPct: Number(input.discountPct || 0),
        /* GST comes from the Item Master (purchaseTax.js); an authorised override travels with a reason. */
        taxOverride: input.taxOverride,
        requiredBy: rfqLine.requiredBy,
        materialRequestLine: rfqLine.materialRequestLine,
        remarks: input.remarks,
      };
    }),
    freight: Number(freight || 0),
    otherCharges: Number(otherCharges || 0),
    status: "DRAFT",
    remarks,
    createdBy: actor?._id,
  };

  if (!payload.lines.length)
    throw badRequest("A quotation needs at least one line.");
  /* A supplier quotes only the items it is approved for. */
  const { assertMapped } = await import("./supplierItems.js");
  await assertMapped(payload.lines.map((l) => ({ item: l.item, supplier: supplierId })));
  const { resolvePurchaseTax } = await import("./purchaseTax.js");
  /* The requisition says where the goods are wanted, and which plant wants them — the quotation is
     priced for that plant's GST, not for whichever plant the buyer happens to be looking at. */
  const mrDoc = rfq.materialRequest ? await MaterialRequest.findById(rfq.materialRequest).select("warehouse plant").lean() : null;
  const taxed = await resolvePurchaseTax({ lines: payload.lines, supplier: supplierId, plant: mrDoc?.plant, warehouse: mrDoc?.warehouse, actor, freight: payload.freight, otherCharges: payload.otherCharges });
  Object.assign(payload, {
    lines: taxed.lines.map(({ taxOverride, ...l }) => l), // eslint-disable-line no-unused-vars
    subTotal: taxed.subTotal, discountTotal: taxed.discountTotal, taxTotal: taxed.taxTotal, roundOff: taxed.roundOff, grandTotal: taxed.grandTotal,
  });

  const quote = await SupplierQuotation.create(payload);

  if (rfq.status === "DRAFT") {
    rfq.status = "PARTIAL";
    await rfq.save();
  }
  if (rfq.materialRequest) {
    await MaterialRequest.updateOne(
      { _id: rfq.materialRequest },
      { $set: { procurementStatus: "QUOTED" } },
    );
  }

  await recordAudit({
    action: "CREATE",
    module: "purchase",
    entityType: "SupplierQuotation",
    entityId: quote._id,
    entityNumber: quote.number,
    actor,
    message: `Quoted against ${rfq.number}`,
  });

  return quote;
}

/* -------------------------------------------------------------------------- *
 * Comparison sheet
 * -------------------------------------------------------------------------- */

/**
 * The comparison sheet a buyer signs off.
 *
 * Built per item rather than per quotation, because that is the decision being
 * made: "who is cheapest on this bar stock", not "whose total is smallest". The
 * two answers differ whenever a supplier is cheap on one line and expensive on
 * another, and a total-only view hides split awards entirely.
 *
 * `landedRate` is what gets compared — rate net of discount, which is what the
 * plant actually pays. Tax is shown but not ranked on: input credit makes it
 * neutral between GST-registered suppliers, and ranking on it would favour the
 * unregistered one for the wrong reason.
 */
export async function buildComparison(rfqId) {
  const rfq = await Rfq.findById(rfqId)
    .populate("lines.item", "sku name type")
    .populate("lines.uom", "code")
    .populate(
      "suppliers",
      "code name rating onTimeDeliveryPct qualityRejectPct paymentTermDays",
    )
    .populate("materialRequest", "number status requiredBy workOrderNumber")
    .lean();
  if (!rfq) throw notFound("RFQ not found");

  const quotes = await SupplierQuotation.find({
    rfq: rfq._id,
    status: { $ne: "CANCELLED" },
  })
    .populate("supplier", "code name rating onTimeDeliveryPct qualityRejectPct")
    .lean();

  const columns = quotes.map((q) => ({
    quotationId: q._id,
    number: q.number,
    supplier: q.supplier,
    supplierRefNo: q.supplierRefNo,
    date: q.date,
    validUntil: q.validUntil,
    leadTimeDays: q.leadTimeDays ?? null,
    paymentTermDays: q.paymentTermDays ?? null,
    technicallyQualified: q.technicallyQualified !== false,
    disqualifiedReason: q.disqualifiedReason || null,
    subTotal: round2(q.subTotal),
    taxTotal: round2(q.taxTotal),
    freight: round2(q.freight),
    grandTotal: round2(q.grandTotal),
    selected: Boolean(q.selected),
  }));

  const qualified = quotes.filter((q) => q.technicallyQualified !== false);

  const awardOf = new Map((rfq.awards || []).map((a) => [String(a.line), a]));
  const rows = rfq.lines.map((line) => {
    const award = awardOf.get(String(line._id)) || null;
    const cells = quotes.map((q) => {
      const ql = (q.lines || []).find(
        (l) => String(asId(l.item)) === String(asId(line.item)),
      );
      if (!ql) {
        return {
          quotationId: q._id,
          quoted: false,
          rate: null,
          landedRate: null,
          extended: null,
        };
      }
      const landed = round2(
        Number(ql.rate || 0) * (1 - Number(ql.discountPct || 0) / 100),
      );
      return {
        quotationId: q._id,
        quoted: true,
        quantity: round2(ql.quantity),
        rate: round2(ql.rate),
        discountPct: round2(ql.discountPct),
        landedRate: landed,
        taxRate: round2(ql.taxRate),
        extended: round2(landed * Number(ql.quantity || 0)),
        lineTotal: round2(ql.lineTotal),
      };
    });

    const contenders = cells.filter((c) => {
      if (!c.quoted || !(c.landedRate > 0)) return false;
      const q = qualified.find((x) => String(x._id) === String(c.quotationId));
      return Boolean(q);
    });

    const best = contenders.length
      ? contenders.reduce((a, b) => (b.landedRate < a.landedRate ? b : a))
      : null;
    const worst = contenders.length
      ? contenders.reduce((a, b) => (b.landedRate > a.landedRate ? b : a))
      : null;

    return {
      lineId: line._id,
      item: line.item,
      uom: line.uom?.code || null,
      quantity: round2(line.quantity),
      requiredBy: line.requiredBy,
      cells: cells.map((c) => ({
        ...c,
        isLowest: Boolean(
          best && c.quotationId === best.quotationId && c.quoted,
        ),
      })),
      lowest: best
        ? {
            quotationId: best.quotationId,
            landedRate: best.landedRate,
            extended: best.extended,
          }
        : null,
      spreadPct:
        best && worst && best.landedRate > 0
          ? round2(
              ((worst.landedRate - best.landedRate) / best.landedRate) * 100,
            )
          : 0,
      quotedBy: contenders.length,
      awaiting: rfq.suppliers.length - quotes.length,
      /* Awarded by line (round 68): who won it and the order it went on. */
      award: award ? {
        quotationId: award.quotation, supplier: columns.find((c) => String(c.quotationId) === String(award.quotation))?.supplier || null,
        quantity: award.quantity, rate: award.rate, purchaseOrder: award.purchaseOrder, purchaseOrderNumber: award.purchaseOrderNumber, awardedAt: award.awardedAt,
      } : null,
    };
  });

  /* A recommendation, not a decision. It counts line wins and breaks ties on
     lead time then supplier rating, which is what a buyer does by eye. It is
     labelled as a recommendation in the UI and never applied automatically. */
  const wins = new Map();
  for (const row of rows) {
    if (!row.lowest) continue;
    const key = String(row.lowest.quotationId);
    wins.set(key, (wins.get(key) || 0) + 1);
  }

  let recommended = null;
  if (wins.size) {
    const ranked = [...wins.entries()]
      .map(([quotationId, count]) => {
        const col = columns.find((c) => String(c.quotationId) === quotationId);
        return { quotationId, lineWins: count, column: col };
      })
      .sort(
        (a, b) =>
          b.lineWins - a.lineWins ||
          (a.column?.leadTimeDays ?? 9999) - (b.column?.leadTimeDays ?? 9999) ||
          (b.column?.supplier?.rating || 0) -
            (a.column?.supplier?.rating || 0) ||
          (a.column?.grandTotal || 0) - (b.column?.grandTotal || 0),
      );
    const top = ranked[0];
    recommended = {
      quotationId: top.quotationId,
      supplier: top.column?.supplier,
      lineWins: top.lineWins,
      of: rows.length,
      grandTotal: top.column?.grandTotal,
      reason:
        top.lineWins === rows.length
          ? "Lowest on every line."
          : `Lowest on ${top.lineWins} of ${rows.length} lines; ties broken on lead time, then supplier rating.`,
    };
  }

  const totalIfSplit = round2(
    rows.reduce((s, r) => s + (r.lowest?.extended || 0), 0),
  );
  /* Only a quotation that priced every line can be the cheapest single supplier — one that
     quoted two lines of three is not cheaper, it is incomplete (found in round 68). */
  const coversAll = (c) => {
    const q = quotes.find((x) => String(x._id) === String(c.quotationId));
    return rfq.lines.every((line) => (q?.lines || []).some((l) => String(asId(l.item)) === String(asId(line.item)) && Number(l.rate) > 0));
  };
  const cheapestSingle =
    columns
      .filter((c) => c.technicallyQualified && coversAll(c))
      .sort((a, b) => a.grandTotal - b.grandTotal)[0] || null;

  return {
    rfq: {
      _id: rfq._id,
      number: rfq.number,
      date: rfq.date,
      dueDate: rfq.dueDate,
      status: rfq.status,
      selectedQuotation: rfq.selectedQuotation,
      selectionReason: rfq.selectionReason,
      selectedAt: rfq.selectedAt,
      awardReason: rfq.awardReason || null,
      awardedLines: (rfq.awards || []).length,
      lines: rfq.lines.length,
    },
    requisition: rfq.materialRequest || null,
    invited: rfq.suppliers,
    columns,
    rows,
    summary: {
      invited: rfq.suppliers.length,
      responded: quotes.length,
      qualified: qualified.length,
      awaiting: Math.max(0, rfq.suppliers.length - quotes.length),
      cheapestSingleSupplier: cheapestSingle
        ? {
            quotationId: cheapestSingle.quotationId,
            supplier: cheapestSingle.supplier,
            grandTotal: cheapestSingle.grandTotal,
          }
        : null,
      totalIfSplitByLine: totalIfSplit,
      savingIfSplit: cheapestSingle
        ? round2(Math.max(0, cheapestSingle.subTotal - totalIfSplit))
        : 0,
      recommended,
    },
  };
}

/** Marks a quote as technically out before it distorts the price comparison. */
export async function qualifyQuotation({
  quotationId,
  qualified,
  reason,
  actor,
}) {
  const quote = await SupplierQuotation.findById(quotationId);
  if (!quote) throw notFound("Supplier quotation not found");
  if (quote.selected && qualified === false)
    throw conflict(
      "This quotation has already been awarded — cancel the award first.",
    );
  if (qualified === false && await Rfq.exists({ _id: quote.rfq, "awards.quotation": quote._id }))
    throw conflict("Lines of this enquiry were awarded to this quotation — cancel those purchase orders first.");
  quote.technicallyQualified = qualified !== false;
  quote.disqualifiedReason = quote.technicallyQualified
    ? undefined
    : reason || "Not technically acceptable";
  quote.updatedBy = actor?._id;
  await quote.save();

  await recordAudit({
    action: "UPDATE",
    module: "purchase",
    entityType: "SupplierQuotation",
    entityId: quote._id,
    entityNumber: quote.number,
    actor,
    message: quote.technicallyQualified
      ? "Marked technically qualified"
      : `Disqualified: ${quote.disqualifiedReason}`,
  });
  return quote;
}

export async function selectQuotation({ quotationId, reason, actor }) {
  const quote = await SupplierQuotation.findById(quotationId);
  if (!quote) throw notFound("Supplier quotation not found");
  if (quote.technicallyQualified === false)
    throw conflict(
      "This quotation was marked technically unacceptable. Requalify it before awarding.",
    );
  if (!reason)
    throw badRequest(
      "Record why this supplier was chosen — the comparison sheet is an audit document.",
    );
  if (quote.rfq && await Rfq.exists({ _id: quote.rfq, "awards.0": { $exists: true } }))
    throw conflict("This enquiry is being awarded line by line — award the remaining lines the same way.");

  if (quote.rfq) {
    await SupplierQuotation.updateMany(
      { rfq: quote.rfq, _id: { $ne: quote._id } },
      { $set: { selected: false, selectedAt: null, selectedBy: null } },
    );
  }

  quote.selected = true;
  quote.selectedAt = new Date();
  quote.selectedBy = actor?._id;
  quote.status = "APPROVED";
  await quote.save();

  if (quote.rfq) {
    await Rfq.updateOne(
      { _id: quote.rfq },
      {
        $set: {
          selectedQuotation: quote._id,
          selectionReason: reason,
          selectedAt: new Date(),
          selectedBy: actor?._id,
          status: "COMPLETED",
        },
      },
    );
  }

  await recordAudit({
    action: "APPROVE",
    module: "purchase",
    entityType: "SupplierQuotation",
    entityId: quote._id,
    entityNumber: quote.number,
    actor,
    message: `Selected: ${reason}`,
  });

  return quote;
}

/* -------------------------------------------------------------------------- *
 * Purchase order
 * -------------------------------------------------------------------------- */

/**
 * Raises a PO against an approved requisition.
 *
 * In one transaction: read the requisition, check what is still outstanding,
 * create the PO and roll the ordered quantity onto the requisition. Two buyers
 * clicking at once used to both see the same remainder and both order it; now
 * the second transaction conflicts on the requisition, is retried, re-reads
 * the remainder and is refused ("already ordered"). The PO number is taken
 * once, before the transaction, so a retry does not burn a second number.
 */
/*
 * A PO against one requisition (the requisition screen, or a selected supplier
 * quotation). Built here, created by services/purchaseOrders.js — the same code
 * that makes consolidated POs — so every PO gets Item Master tax with the GST
 * split, per-line requisition allocations, and the conditional claim on the
 * requisition's open quantity.
 */
export async function createPurchaseOrder({ requisitionId, supplierQuotationId, supplierId, lines, expectedDate, remarks, warehouse, actor, requestKey, session = null,
  paymentTerms, paymentTermDays, deliveryTerms, termsTemplate, termsVersion, freight, dryRun = false }) {
  const mr = await MaterialRequest.findById(requisitionId).session(session).lean();
  if (!mr) throw notFound("Purchase requisition not found");
  assertApproved(mr);

  let quote = null;
  if (supplierQuotationId) {
    quote = await SupplierQuotation.findById(supplierQuotationId).lean();
    if (!quote) throw notFound("Supplier quotation not found");
    if (quote.technicallyQualified === false) throw conflict("That quotation was disqualified on technical grounds.");
  }
  const supplier = asId(quote?.supplier) || supplierId;
  if (!supplier) throw badRequest("Pick a supplier, or select a quotation to order against.");

  const outstanding = mr.lines
    .filter((l) => l.status !== "CANCELLED")
    .map((l) => ({ line: l, remaining: round2(Number(l.quantity || 0) - Number(l.orderedQty || 0)) }))
    .filter((x) => x.remaining > 0);
  if (!outstanding.length) throw conflict(`Everything on ${mr.number} has already been ordered.`);

  /* From an awarded quotation with no lines named: the requisition lines that quotation priced — not
     every open line, some of which were never on its enquiry (round 111). */
  const quoted = quote && !lines?.length
    ? outstanding.filter((x) => (quote.lines || []).some((ql) => (ql.materialRequestLine && String(asId(ql.materialRequestLine)) === String(x.line._id)) || (!ql.materialRequestLine && String(asId(ql.item)) === String(asId(x.line.item)))))
    : null;
  if (quoted && !quoted.length) throw conflict(`Nothing quoted on ${quote.number} is still open on ${mr.number}.`);
  const selected = lines?.length
    ? lines.map((input) => {
        const match = mr.nationalProject
          ? outstanding.find((x) => String(x.line._id) === String(input.requisitionLine))
          : outstanding.find((x) => String(x.line._id) === String(input.requisitionLine) || String(asId(x.line.item)) === String(input.item));
        if (!match) throw badRequest("One of the order lines is not outstanding on this requisition.");
        const qty = round2(Number(input.quantity ?? match.remaining));
        if (!(qty > 0)) throw badRequest("Order quantity must be greater than zero.");
        if (qty > match.remaining) throw conflict(`${qty} exceeds the ${match.remaining} still outstanding on that requisition line.`);
        return { source: match.line, quantity: qty, rate: input.rate, discountPct: input.discountPct, taxOverride: input.taxOverride };
      })
    : (quoted || outstanding).map((x) => ({ source: x.line, quantity: x.remaining }));

  /* Quote line by the requisition line it was quoted against, else by item. */
  const quoteLineFor = (itemId, mrLineId) => {
    const ql = quote?.lines || [];
    return (mrLineId && ql.find((l) => l.materialRequestLine && String(asId(l.materialRequestLine)) === String(mrLineId)))
      || ql.find((l) => String(asId(l.item)) === String(itemId)) || null;
  };

  /* With no rate given and no quotation, the item's last purchase price is the starting rate (the
     buyer changes it on the order); a requisition itself carries no price (round 65). */
  const itemMeta = await Item.find({ _id: { $in: selected.map((x) => asId(x.source.item)) } }).select("lastPurchaseRate type").lean();
  const lastPaid = new Map(itemMeta.map((i) => [String(i._id), Number(i.lastPurchaseRate) || 0]));
  const typeOfItem = new Map(itemMeta.map((i) => [String(i._id), String(i.type || "RAW").toUpperCase()]));

  /* One PO line per item: the same item twice on a requisition becomes one line with two allocations. */
  const byItem = new Map();
  for (const { source, quantity, rate, discountPct, taxOverride } of selected) {
    const ql = quoteLineFor(asId(source.item), source._id);
    const key = String(asId(source.item));
    const finalRate = Number(rate ?? ql?.rate ?? (lastPaid.get(key) || 0));
    const cur = byItem.get(key) || { item: asId(source.item), description: source.description, rate: finalRate, discountPct: Number(discountPct ?? ql?.discountPct ?? 0), taxOverride, allocations: [] };
    cur.allocations.push({ materialRequest: mr._id, materialRequestLine: source._id, quantity });
    byItem.set(key, cur);
  }
  const poLines = [...byItem.values()];
  const serviceLines = poLines.filter((l) => typeOfItem.get(String(l.item)) === "SERVICE");
  const materialLines = poLines.filter((l) => typeOfItem.get(String(l.item)) !== "SERVICE");
  if (serviceLines.length > 0 && materialLines.length > 0) {
    throw badRequest("Material items and Service/Work BOQ lines require separate Purchase Orders. Select only Material lines or only Service lines for this PO.");
  }
  const resolvedPoType = serviceLines.length > 0 ? "SERVICE" : "MATERIAL";
  const rateless = poLines.filter((l) => !(l.rate > 0));
  /* A preview shows the rateless lines for the buyer to price; only creating refuses them. */
  if (rateless.length && !dryRun) {
    const named = rateless.slice(0, 5).map((l) => l.description || String(l.item)).join(", ");
    throw badRequest(
      `${rateless.length} line(s) have no rate: ${named}` + (rateless.length > 5 ? ` and ${rateless.length - 5} more` : "") +
      `. ${quote ? `They are not on quotation ${quote.number}` : "No supplier quotation was selected"} — record the quoted rate against those lines, or drop them from this order.`,
    );
  }

  const { createPurchaseOrder: create } = await import("./purchaseOrders.js");
  const has = (v) => v !== undefined && v !== null && String(v).trim() !== "";
  // Show quoted days during review, but respect a buyer who clears the field.
  const days = paymentTermDays === undefined ? quote?.paymentTermDays : paymentTermDays;
  return create({
    /* Where the goods land: the store the buyer names, else the requisition's own. It decides which
       plant takes delivery, and so the GST split (round 70) — a requisition raised against a work
       order with no store of its own left the order with nothing to go on. */
    supplier, lines: poLines, poType: resolvedPoType, expectedDate: expectedDate || mr.requiredBy, warehouse: warehouse || mr.warehouse,
    paymentTermDays: has(days) ? days : undefined, paymentTerms,
    deliveryTerms, termsTemplate, termsVersion, freight: has(freight) ? Number(freight) : Number(quote?.freight || 0),
    supplierQuotation: quote?._id, rfq: quote?.rfq || (mr.rfqs?.length === 1 ? mr.rfqs[0] : undefined),
    remarks: remarks || `Against ${mr.number}${mr.workOrderNumber ? ` for ${mr.workOrderNumber}` : mr.projectNumber ? ` for ${mr.projectNumber}` : ""}${quote ? ` from quotation ${quote.number}` : ""}`,
    requestKey: dryRun ? undefined : requestKey, actor, session, dryRun,
  });
}

/* -------------------------------------------------------------------------- *
 * Award by line (round 68)
 * -------------------------------------------------------------------------- */

/**
 * Pure: groups the buyer's choices by quotation and checks each against the
 * enquiry — every line on the enquiry, not awarded before, each quotation on
 * the enquiry, qualified, with a priced line for that item. Returns one group
 * per winning quotation. Tested.
 */
export function groupAwardChoices({ rfq, quotes, choices }) {
  if (!Array.isArray(choices) || !choices.length) throw badRequest("Choose the supplier for at least one line.");
  const alreadyAwarded = new Set((rfq.awards || []).map((a) => String(a.line)));
  const quoteOf = new Map(quotes.map((q) => [String(q._id), q]));
  const groups = new Map();
  const seen = new Set();
  for (const c of choices) {
    const line = (rfq.lines || []).find((l) => String(l._id) === String(c.lineId));
    if (!line) throw badRequest("One of the chosen lines is not on this enquiry.");
    if (seen.has(String(line._id))) throw badRequest(`${line.description || "A line"} was chosen twice — one supplier per line.`);
    seen.add(String(line._id));
    if (alreadyAwarded.has(String(line._id))) throw conflict(`${line.description || "A line"} has already been awarded.`);
    const q = quoteOf.get(String(c.quotationId));
    if (!q) throw badRequest(`${line.description || "A line"}: that quotation is not on this enquiry.`);
    if (q.status === "CANCELLED") throw conflict(`${line.description || "A line"}: quotation ${q.number} was cancelled.`);
    if (q.technicallyQualified === false) throw conflict(`${line.description || "A line"}: ${q.number} was disqualified on technical grounds.`);
    const ql = (q.lines || []).find((l) => String(asId(l.item)) === String(asId(line.item)));
    if (!ql || !(Number(ql.rate) > 0)) throw badRequest(`${line.description || "A line"}: ${q.number} did not quote it.`);
    const g = groups.get(String(q._id)) || { quotation: q, lines: [] };
    g.lines.push({ line, quoteLine: ql, quantity: round2(Number(c.quantity ?? line.quantity) || 0) });
    groups.set(String(q._id), g);
  }
  for (const g of groups.values()) for (const l of g.lines) if (!(l.quantity > 0)) throw badRequest(`${l.line.description || "A line"}: the quantity must be above zero.`);
  return [...groups.values()];
}

/**
 * Awards enquiry lines to the quotations that won them and raises one purchase
 * order per winning supplier — in one transaction, so either every order is
 * raised or none is. Each award records the line, the winner, the rate and the
 * order it went on; the quotation is marked selected; the enquiry completes
 * once every line is awarded. The reason is kept: the sheet is an audit record.
 */
/*
 * Round 111 — `dryRun` returns, per winning supplier, the purchase order as it would be raised (the
 * Review & Confirm screen); `orders` carries what the buyer confirmed there, per quotation: payment
 * terms (words and days — the supplier's, fetched), delivery terms, freight, expected date, and per
 * line the quantity (never above what is open on the requisition line), rate and discount.
 */
export async function awardRfqLines({ rfqId, lines: choices, reason, actor, orders: confirmed = null, dryRun = false }) {
  const why = String(reason || "").trim();
  if (why.length < 5 && !dryRun) throw badRequest("Record why these suppliers were chosen (at least 5 characters) — the comparison sheet is an audit document.");
  return withLock(`rfq:award:${String(rfqId)}`, async () => {
    const rfq = await Rfq.findById(rfqId).lean();
    if (!rfq) throw notFound("RFQ not found");
    if (rfq.status === "CANCELLED") throw conflict(`${rfq.number} was cancelled.`);
    if (rfq.selectedQuotation) throw conflict(`${rfq.number} was awarded whole to one supplier — raise the purchase order from that award.`);
    if (!rfq.materialRequest) throw conflict(`${rfq.number} is not linked to a purchase requisition, so no order can be raised against it.`);
    const quotes = await SupplierQuotation.find({ rfq: rfq._id }).lean();
    const groups = groupAwardChoices({ rfq, quotes, choices });

    /* Each line's quantity is capped to what its requisition line still has open. */
    const mr = await MaterialRequest.findById(rfq.materialRequest).lean();
    if (!mr) throw notFound("Purchase requisition not found");
    for (const g of groups) {
      for (const l of g.lines) {
        const ml = (mr.lines || []).find((x) => String(x._id) === String(l.line.materialRequestLine)) || (mr.lines || []).find((x) => String(asId(x.item)) === String(asId(l.line.item)) && x.status !== "CANCELLED");
        if (!ml) throw conflict(`${l.line.description || "A line"} is no longer on ${mr.number}.`);
        const open = round2(Number(ml.quantity || 0) - Number(ml.orderedQty || 0));
        if (!(open > 0)) throw conflict(`${l.line.description || "A line"}: ${mr.number} has nothing left to order on that line.`);
        l.requisitionLine = ml._id;
        l.quantity = Math.min(l.quantity, open);
        l.open = open;
      }
    }

    /* What the buyer confirmed on the review, per quotation and per line. */
    const confirmedFor = (qid) => (Array.isArray(confirmed) ? confirmed : []).find((o) => String(o.quotationId) === String(qid)) || null;
    const has = (v) => v !== undefined && v !== null && String(v).trim() !== "";
    const rateChanges = [];
    const orderArgs = (g) => {
      const o = confirmedFor(g.quotation._id);
      const lines = g.lines.map((l) => {
        const ov = (o?.lines || []).find((x) => String(x.lineId) === String(l.line._id)) || null;
        if (ov && has(ov.quantity)) {
          const q = round2(Number(ov.quantity));
          if (!(q > 0)) throw badRequest(`${l.line.description || "A line"}: the quantity must be above zero.`);
          if (q > l.open + 1e-9) throw conflict(`${l.line.description || "A line"}: ${q} is more than the ${l.open} still open on ${mr.number}.`, { code: "OVER_ORDER" });
          l.quantity = q;
        }
        if (ov && has(ov.rate) && round2(Number(ov.rate)) !== round2(Number(l.quoteLine.rate || 0))) rateChanges.push(`${l.line.description || "a line"} ${l.quoteLine.rate} → ${round2(Number(ov.rate))}`);
        return { requisitionLine: l.requisitionLine, item: asId(l.line.item), quantity: l.quantity, ...(ov && has(ov.rate) ? { rate: Number(ov.rate) } : {}), ...(ov && has(ov.discountPct) ? { discountPct: Number(ov.discountPct) } : {}) };
      });
      return {
        requisitionId: rfq.materialRequest, supplierQuotationId: g.quotation._id, lines,
        ...(o ? { paymentTerms: o.paymentTerms, paymentTermDays: o.paymentTermDays, deliveryTerms: o.deliveryTerms, termsTemplate: o.termsTemplate, termsVersion: o.termsVersion, freight: o.freight, expectedDate: o.expectedDate || undefined } : {}),
        remarks: `Against ${mr.number} from quotation ${g.quotation.number} — ${rfq.number} awarded by line${why ? `: ${why}` : ""}`,
      };
    };

    if (dryRun) {
      const previews = [];
      for (const g of groups) {
        const po = await createPurchaseOrder({ ...orderArgs(g), actor, dryRun: true });
        previews.push({ quotationId: g.quotation._id, quotationNumber: g.quotation.number, lines: g.lines.map((l) => ({ lineId: l.line._id, requisitionLine: l.requisitionLine, open: l.open, quotedRate: l.quoteLine.rate, quotedDiscountPct: l.quoteLine.discountPct || 0 })), po });
      }
      return { previews };
    }

    const out = await withTransaction(async (session) => {
      const orders = [];
      for (const g of groups) {
        const key = `rfq-award:${rfq._id}:${g.quotation._id}:${g.lines.map((l) => String(l.line._id)).sort().join(",")}`.slice(0, 80);
        const po = await createPurchaseOrder({ ...orderArgs(g), requestKey: key, actor, session });
        orders.push({ po, group: g });
      }
      const now = new Date();
      const awards = orders.flatMap(({ po, group }) => group.lines.map((l) => ({
        line: l.line._id, item: asId(l.line.item), quotation: group.quotation._id, supplier: asId(group.quotation.supplier),
        quantity: l.quantity, rate: round2(Number(l.quoteLine.rate || 0) * (1 - Number(l.quoteLine.discountPct || 0) / 100)),
        purchaseOrder: po._id, purchaseOrderNumber: po.number, awardedAt: now, awardedBy: actor?._id,
      })));
      const allAwarded = new Set([...(rfq.awards || []), ...awards].map((a) => String(a.line)));
      const complete = (rfq.lines || []).every((l) => allAwarded.has(String(l._id)));
      await SupplierQuotation.updateMany(
        { _id: { $in: orders.map((o) => o.group.quotation._id) } },
        { $set: { selected: true, selectedAt: now, selectedBy: actor?._id, status: "APPROVED" } }, { session },
      );
      await Rfq.updateOne({ _id: rfq._id }, {
        $push: { awards: { $each: awards } },
        $set: { awardReason: rfq.awardReason ? `${rfq.awardReason}\n${why}` : why, selectedAt: now, selectedBy: actor?._id, ...(complete ? { status: "COMPLETED" } : {}) },
      }, { session });
      await recordAudit({
        action: "APPROVE", module: "purchase", entityType: "Rfq", entityId: rfq._id, entityNumber: rfq.number, actor,
        message: `Awarded by line: ${orders.map(({ po, group }) => `${group.lines.length} line(s) → ${po.number} (${group.quotation.number})`).join("; ")}${complete ? " — every line awarded" : ""}. ${why}${rateChanges.length ? ` Rates corrected on the review: ${rateChanges.join("; ")}.` : ""}`,
      }, session);
      return { orders: orders.map((o) => o.po), complete };
    });
    return { rfq: await getRfq(rfq._id), purchaseOrders: out.orders, complete: out.complete };
  }, { busyMessage: "This enquiry is being awarded by someone else right now — reload in a moment." });
}

/**
 * Gives a cancelled PO's quantities back to its requisition, so they can be
 * ordered again. Without this a cancelled PO left the requisition "ordered"
 * and re-ordering was refused as a duplicate. Lines are matched by the
 * requisition line the PO line was raised from (else by item). Tested live.
 */
export async function releaseRequisitionQty(po, session = null) {
  const { releaseLineToRequisitions } = await import("./purchaseOrders.js");
  const released = [];
  for (const pl of po.lines || []) {
    const back = Math.max(0, round2(Number(pl.quantity || 0) - Number(pl.receivedQty || 0) - Number(pl.cancelledQty || 0)));
    if (back > 0) released.push(...await releaseLineToRequisitions(po, pl, back, session));
  }
  const mrIds = new Set([...(po.materialRequests || []), po.materialRequest].filter(Boolean).map(String));
  for (const id of mrIds) {
    await MaterialRequest.updateOne({ _id: id }, { $pull: { purchaseOrders: po._id } }, session ? { session } : {});
  }
  return released;
}

export async function submitPurchaseOrder({ id, actor }) {
  const po = await PurchaseOrder.findById(id);
  if (!po) throw notFound("Purchase order not found");
  if (!po.lines?.length)
    throw conflict("An empty purchase order cannot be sent for approval.");

  const out = await submitDocument({
    doc: po,
    module: "purchase",
    entityType: "PurchaseOrder",
    user: actor,
  });

  await recordAudit({
    action: "SUBMIT",
    module: "purchase",
    entityType: "PurchaseOrder",
    entityId: po._id,
    entityNumber: po.number,
    actor,
    message: out.required
      ? "Sent to admin for final approval"
      : "No approval policy matched — approved on submit",
  });

  if (!out.required) await stampApproval(out.doc, actor);

  notifyAsync(
    out.required ? "PurchaseOrder.submitted" : "PurchaseOrder.approved",
    await getPurchaseOrder(po._id),
    { actor, moduleLabel: "Purchase" },
  );

  return { purchaseOrder: out.doc, approvalRequired: out.required };
}

export async function decidePurchaseOrder({ id, action, comment, actor, requestId }) {
  const po = await PurchaseOrder.findById(id);
  if (!po) throw notFound("Purchase order not found");
  const out = await decideDocument({
    doc: po,
    module: "purchase",
    entityType: "PurchaseOrder",
    requestId, action,
    comment,
    user: actor,
  });

  if (out.doc.status === "APPROVED") await stampApproval(out.doc, actor);

  await recordAudit({
    action: String(action).toUpperCase(),
    module: "purchase",
    entityType: "PurchaseOrder",
    entityId: po._id,
    entityNumber: po.number,
    actor,
    message: comment,
  });

  if (out.doc.status === "APPROVED") {
    notifyAsync("PurchaseOrder.approved", await getPurchaseOrder(po._id), {
      actor,
      moduleLabel: "Purchase",
    });
  }

  return { purchaseOrder: out.doc, approvalStatus: out.request.status };
}

/** The stamp the printed order carries — set once, on final approval. */
async function stampApproval(po, actor) {
  if (po.approvedAt) return po;
  po.approvedAt = new Date();
  po.approvedBy = actor?._id;
  /* From here the PO's tax rates and GST split are its snapshot — never re-priced from the master. */
  if (!po.taxSnapshotAt) po.taxSnapshotAt = po.approvedAt;
  await po.save();
  return po;
}

export async function getPurchaseOrder(id) {
  const po = await PurchaseOrder.findById(id)
    .populate(
      "supplier",
      "code name email phone gstin billingAddress city state pincode paymentTermDays",
    )
    .populate({path:"lines.item",select:"sku name hsnSac type uom",populate:{path:"uom",select:"code name"}})
    .populate("lines.uom","code name")
    .populate("materialRequest", "number status workOrderNumber")
    .populate(
      "workOrder",
      "number bomVersion designRevisionNo salesOrderNumber",
    )
    .populate("salesOrder", "number customerPoNumber")
    .populate("supplierQuotation", "number date validUntil leadTimeDays")
    /* The reason this supplier won — the whole enquiry, or just these lines (round 68) — for the ERP screen; it is never printed. */
    .populate("rfq", "number selectionReason awardReason")
    .populate("warehouse", "code name")
    .populate("approvedBy", "name email")
    .lean();
  if(!po)throw notFound("Purchase order not found");
  const {unitCode,displayPurchaseUnit}=await import("./purchaseUnitPolicy.js");
  if(po.lines?.some(l=>!unitCode(l.uom))){
    const raw=await PurchaseOrder.findById(id).select("lines._id lines.uom").lean();
    const rawById=new Map((raw?.lines||[]).map(l=>[String(l._id),l]));
    po.lines=po.lines.map(l=>({...l,uomDisplay:displayPurchaseUnit(l,rawById.get(String(l._id)))}));
  }
  return po;
}

export default {
  awardRfqLines,
  groupAwardChoices,
  listRequisitions,
  getRequisition,
  createRequisition,
  updateRequisition,
  cancelRequisition,
  submitRequisition,
  sendRequisitions,
  requisitionCounts,
  listBuyers,
  assignRequisition,
  decideRequisition,
  createRfq,
  listRfqs,
  getRfq,
  updateRfq,
  cancelRfq,
  recordSupplierQuotation,
  buildComparison,
  qualifyQuotation,
  selectQuotation,
  createPurchaseOrder,
  submitPurchaseOrder,
  decidePurchaseOrder,
  getPurchaseOrder,
};
