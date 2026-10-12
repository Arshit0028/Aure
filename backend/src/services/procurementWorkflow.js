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
import { computeTotals, round2 } from "../utils/totals.js";
import { badRequest, conflict, notFound } from "../utils/errors.js";
/* Email and an in-app row from one call (notificationCentre); email alone used to leave the bell empty. */
import { announceAsync as notifyAsync } from "./notificationCentre.js";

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
  limit = 50,
} = {}) {
  const filter = {};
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

  return MaterialRequest.find(filter)
    .sort({ createdAt: -1 })
    .limit(Math.min(Number(limit) || 50, 200))
    .populate("workOrder", "number item quantity productionStage")
    .populate("salesOrder", "number")
    .populate("customer", "code name")
    .lean();
}

export async function getRequisition(id) {
  const doc = await MaterialRequest.findById(id)
    .populate("lines.item", "sku name type leadTimeDays preferredSupplier")
    .populate("lines.uom", "code")
    .populate(
      "workOrder",
      "number item quantity productionStage bomVersion designRevisionNo requiredBy",
    )
    .populate("salesOrder", "number customerPoNumber deliveryDate")
    .populate("customer", "code name")
    .populate("bom", "code version status")
    .populate("warehouse", "code name")
    .populate("rfqs", "number date dueDate status suppliers selectedQuotation")
    .populate(
      "purchaseOrders",
      "number date status grandTotal supplier receiptStatus",
    )
    .lean();
  if (!doc) throw notFound("Purchase requisition not found");
  return doc;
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
  await assertItemMasterLines(payload.lines);
  const lines = (payload.lines || [])
    .map((l) => ({
      item: l.item,
      description: l.description,
      uom: l.uom || undefined,
      quantity: round2(Number(l.quantity || 0)),
      estimatedRate: round2(Number(l.estimatedRate || 0)),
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
    // Fall back to a costed estimate so value-banded approval policies still match.
    if (!line.estimatedRate)
      line.estimatedRate = round2(
        item?.movingAverageCost || item?.standardCost || 0,
      );
  }

  const doc = await MaterialRequest.create({
    number: await nextNumber("MaterialRequest"),
    date: new Date(),
    requiredBy: payload.requiredBy,
    source: payload.source || "MANUAL",
    warehouse: payload.warehouse || undefined,
    department: payload.department || undefined,
    priority: payload.priority || "NORMAL",
    lines,
    estimatedValue: round2(
      lines.reduce((s2, l) => s2 + l.quantity * l.estimatedRate, 0),
    ),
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
        estimatedRate: round2(Number(l.estimatedRate || 0)),
        requiredBy: l.requiredBy || doc.requiredBy,
        status: "OPEN",
        remarks: l.remarks,
      }))
      .filter((l) => l.item && l.quantity > 0);
    if (!lines.length)
      throw badRequest("A requisition needs at least one line.");
    doc.lines = lines;
  }

  doc.estimatedValue = round2(
    (doc.lines || []).reduce(
      (s2, l) => s2 + Number(l.quantity || 0) * Number(l.estimatedRate || 0),
      0,
    ),
  );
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

  doc.status = "CANCELLED";
  doc.remarks = `${doc.remarks ? `${doc.remarks}\n` : ""}Cancelled: ${reason}`;
  doc.updatedBy = actor?._id;
  await doc.save();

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

/** Sends the requisition to purchase for approval. */
export async function submitRequisition({ id, actor }) {
  const doc = await MaterialRequest.findById(id);
  if (!doc) throw notFound("Purchase requisition not found");
  if (!doc.lines?.length)
    throw conflict("There is nothing on this requisition to approve.");

  doc.estimatedValue = round2(
    doc.lines.reduce(
      (s, l) => s + Number(l.quantity || 0) * Number(l.estimatedRate || 0),
      0,
    ),
  );
  doc.submittedAt = new Date();
  doc.submittedBy = actor?._id;
  await doc.save();

  // Banded approval policies match on value, so the estimate has to be on the
  // document before it is submitted — not after.
  const out = await submitDocument({
    doc,
    module: "purchase",
    entityType: "MaterialRequest",
    amountField: "estimatedValue",
    user: actor,
  });

  await recordAudit({
    action: "SUBMIT",
    module: "purchase",
    entityType: "MaterialRequest",
    entityId: doc._id,
    entityNumber: doc.number,
    actor,
    message: out.required
      ? "Sent to purchase for approval"
      : "No approval policy matched — approved on submit",
  });

  /* Fired after the audit write, not before: the mail says "this happened", and
     it should only say so once the record of it is safely down. */
  notifyAsync(
    out.required ? "MaterialRequest.submitted" : "MaterialRequest.approved",
    await getRequisition(doc._id),
    { actor, moduleLabel: "Purchase" },
  );

  return { requisition: out.doc, approvalRequired: out.required };
}

export async function decideRequisition({ id, action, comment, actor }) {
  const doc = await MaterialRequest.findById(id);
  if (!doc) throw notFound("Purchase requisition not found");
  const out = await decideDocument({
    doc,
    module: "purchase",
    entityType: "MaterialRequest",
    action,
    comment,
    user: actor,
  });

  await recordAudit({
    action: String(action).toUpperCase(),
    module: "purchase",
    entityType: "MaterialRequest",
    entityId: doc._id,
    entityNumber: doc.number,
    actor,
    message: comment,
  });

  if (out.doc.status === "APPROVED" || out.doc.status === "REJECTED") {
    notifyAsync(
      out.doc.status === "APPROVED"
        ? "MaterialRequest.approved"
        : "MaterialRequest.rejected",
      await getRequisition(doc._id),
      { actor, comment, moduleLabel: "Purchase" },
    );
  }

  return { requisition: out.doc, approvalStatus: out.request.status };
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
    isActive: { $ne: false },
  })
    .select("_id name")
    .lean();
  if (found.length !== suppliers.length)
    throw badRequest(
      "One or more of the selected suppliers no longer exists or is inactive.",
    );

  const source = lineIds?.length
    ? mr.lines.filter((l) => lineIds.map(String).includes(String(l._id)))
    : mr.lines.filter((l) => l.status !== "CANCELLED");
  if (!source.length) throw badRequest("No requisition lines selected.");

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
      quantity: l.quantity,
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
    message: `Raised from ${mr.number} to ${suppliers.length} supplier(s)`,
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
  if (rfq.selectedQuotation)
    throw conflict(
      `${rfq.number} has been awarded and can no longer be changed.`,
    );

  if (payload.dueDate !== undefined) rfq.dueDate = payload.dueDate;
  if (payload.remarks !== undefined) rfq.remarks = payload.remarks;

  if (Array.isArray(payload.supplierIds)) {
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
  if (rfq.selectedQuotation)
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
  if (rfq.selectedQuotation)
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
        taxRate: Number(input.taxRate || 0),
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
  computeTotals(payload);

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

  const rows = rfq.lines.map((line) => {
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
  const cheapestSingle =
    columns
      .filter((c) => c.technicallyQualified)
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
export async function createPurchaseOrder(args) {
  const number = await nextNumber("PurchaseOrder");
  return withTransaction((session) => createPurchaseOrderIn({ ...args, number }, session));
}

async function createPurchaseOrderIn({
  requisitionId,
  supplierQuotationId,
  supplierId,
  lines,
  expectedDate,
  remarks,
  actor,
  number,
}, session) {
  const mr = await MaterialRequest.findById(requisitionId).session(session);
  if (!mr) throw notFound("Purchase requisition not found");
  assertApproved(mr);

  let quote = null;
  if (supplierQuotationId) {
    quote = await SupplierQuotation.findById(supplierQuotationId).lean();
    if (!quote) throw notFound("Supplier quotation not found");
    if (quote.technicallyQualified === false)
      throw conflict("That quotation was disqualified on technical grounds.");
  }

  const supplier = asId(quote?.supplier) || supplierId;
  if (!supplier)
    throw badRequest(
      "Pick a supplier, or select a quotation to order against.",
    );

  const supplierDoc = await Supplier.findById(supplier)
    .select("code name paymentTermDays billingAddress")
    .lean();
  if (!supplierDoc) throw badRequest("Supplier not found.");

  /* Requisition lines, netted against what has already been ordered. Re-running
     this after a partial order gives the remainder, not a duplicate. */
  const outstanding = mr.lines
    .filter((l) => l.status !== "CANCELLED")
    .map((l) => ({
      line: l,
      remaining: round2(Number(l.quantity || 0) - Number(l.orderedQty || 0)),
    }))
    .filter((x) => x.remaining > 0);

  if (!outstanding.length)
    throw conflict(`Everything on ${mr.number} has already been ordered.`);

  const selected = lines?.length
    ? lines.map((input) => {
        const match = outstanding.find(
          (x) =>
            String(x.line._id) === String(input.requisitionLine) ||
            String(asId(x.line.item)) === String(input.item),
        );
        if (!match)
          throw badRequest(
            "One of the order lines is not outstanding on this requisition.",
          );
        const qty = round2(Number(input.quantity ?? match.remaining));
        if (!(qty > 0))
          throw badRequest("Order quantity must be greater than zero.");
        if (qty > match.remaining) {
          throw conflict(
            `${qty} exceeds the ${match.remaining} still outstanding on that requisition line.`,
          );
        }
        return {
          source: match.line,
          quantity: qty,
          rate: input.rate,
          taxRate: input.taxRate,
          discountPct: input.discountPct,
        };
      })
    : outstanding.map((x) => ({ source: x.line, quantity: x.remaining }));

  /*
   * Matching a quote line to a requisition line.
   *
   * By item first, then by the requisition line it was quoted against. The
   * item-only match fails whenever the same item appears twice on a
   * requisition — different sizes of the same channel, say — and it fails
   * silently: the rate comes back 0 and the order is refused with "one or more
   * lines have no rate" while the comparison sheet plainly shows rates.
   */
  const quoteLineFor = (itemId, mrLineId) => {
    const lines = quote?.lines || [];
    return (
      (mrLineId &&
        lines.find((l) => l.materialRequestLine && String(asId(l.materialRequestLine)) === String(mrLineId))) ||
      lines.find((l) => String(asId(l.item)) === String(itemId)) ||
      null
    );
  };

  const payload = {
    number,
    supplier,
    supplierQuotation: quote?._id,
    rfq: quote?.rfq || (mr.rfqs?.length === 1 ? mr.rfqs[0] : undefined),
    materialRequest: mr._id,
    workOrder: mr.workOrder,
    salesOrder: mr.salesOrder,
    job: mr.job,
    date: new Date(),
    expectedDate: expectedDate || mr.requiredBy,
    warehouse: mr.warehouse,
    paymentTermDays:
      quote?.paymentTermDays || supplierDoc.paymentTermDays || 30,
    lines: selected.map(({ source, quantity, rate, taxRate, discountPct }) => {
      const ql = quoteLineFor(asId(source.item), source._id);
      const finalRate = Number(rate ?? ql?.rate ?? source.estimatedRate ?? 0);
      if (!(finalRate >= 0))
        throw badRequest("Every purchase order line needs a rate.");
      return {
        item: asId(source.item),
        description: source.description,
        quantity,
        uom: asId(source.uom),
        rate: finalRate,
        discountPct: Number(discountPct ?? ql?.discountPct ?? 0),
        taxRate: Number(taxRate ?? ql?.taxRate ?? 0),
        requiredBy: source.requiredBy || mr.requiredBy,
        warehouse: mr.warehouse,
        materialRequestLine: source._id,
      };
    }),
    freight: Number(quote?.freight || 0),
    status: "DRAFT",
    remarks:
      remarks ||
      `Against ${mr.number}${mr.workOrderNumber ? ` for ${mr.workOrderNumber}` : ""}`,
    createdBy: actor?._id,
  };

  /*
   * Name the lines. "One or more lines have no rate" sends a buyer to read
   * every row against a comparison sheet that is showing rates; naming them
   * says which two of ninety-three are the problem.
   */
  const rateless = payload.lines.filter((l) => !(l.rate > 0));
  if (rateless.length) {
    const named = rateless.slice(0, 5).map((l) => l.description || String(l.item)).join(", ");
    throw badRequest(
      `${rateless.length} line(s) have no rate: ${named}` +
        (rateless.length > 5 ? ` and ${rateless.length - 5} more` : "") +
        `. ${quote ? `They are not on quotation ${quote.number}` : "No supplier quotation was selected"}` +
        " — record the quoted rate against those lines, or drop them from this order.",
    );
  }

  computeTotals(payload);
  const [po] = await PurchaseOrder.create([payload], session ? { session } : {});

  // Roll the ordered quantity forward onto the requisition.
  for (const { source, quantity } of selected) {
    const line = mr.lines.id(source._id);
    if (!line) continue;
    line.orderedQty = round2(Number(line.orderedQty || 0) + quantity);
    line.status = line.orderedQty >= line.quantity ? "ORDERED" : "PARTIAL";
  }
  mr.purchaseOrders = [
    ...new Set([...(mr.purchaseOrders || []).map(String), String(po._id)]),
  ];
  mr.procurementStatus = mr.lines.every(
    (l) => l.status === "ORDERED" || l.status === "CANCELLED",
  )
    ? "ORDERED"
    : "PARTIALLY_ORDERED";
  await mr.save({ session });

  if (mr.workOrder) {
    await WorkOrder.updateOne(
      { _id: mr.workOrder },
      { $addToSet: { materialRequests: mr._id } },
      { session },
    );
  }

  await recordAudit({
    action: "CREATE",
    module: "purchase",
    entityType: "PurchaseOrder",
    entityId: po._id,
    entityNumber: po.number,
    actor,
    message: `Raised against ${mr.number}${quote ? ` from quotation ${quote.number}` : ""}`,
  }, session);

  return po;
}

/**
 * Gives a cancelled PO's quantities back to its requisition, so they can be
 * ordered again. Without this a cancelled PO left the requisition "ordered"
 * and re-ordering was refused as a duplicate. Lines are matched by the
 * requisition line the PO line was raised from (else by item). Tested live.
 */
export async function releaseRequisitionQty(po, session = null) {
  if (!po?.materialRequest) return null;
  const mr = await MaterialRequest.findById(asId(po.materialRequest)).session(session);
  if (!mr) return null;
  for (const pl of po.lines || []) {
    const line = (pl.materialRequestLine && mr.lines.id(pl.materialRequestLine))
      || mr.lines.find((l) => String(asId(l.item)) === String(asId(pl.item)) && Number(l.orderedQty || 0) > 0);
    if (!line) continue;
    const back = Math.max(0, round2(Number(pl.quantity || 0) - Number(pl.receivedQty || 0)));
    line.orderedQty = Math.max(0, round2(Number(line.orderedQty || 0) - back));
    if (line.status !== "CANCELLED") line.status = line.orderedQty <= 0 ? "OPEN" : line.orderedQty >= line.quantity ? "ORDERED" : "PARTIAL";
  }
  mr.purchaseOrders = (mr.purchaseOrders || []).filter((id) => String(id) !== String(po._id));
  const active = mr.lines.filter((l) => l.status !== "CANCELLED");
  mr.procurementStatus = active.every((l) => l.status === "ORDERED") ? "ORDERED"
    : active.some((l) => Number(l.orderedQty || 0) > 0) ? "PARTIALLY_ORDERED" : (mr.rfqs?.length ? "RFQ_SENT" : "NOT_STARTED");
  await mr.save({ session });
  return mr;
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

export async function decidePurchaseOrder({ id, action, comment, actor }) {
  const po = await PurchaseOrder.findById(id);
  if (!po) throw notFound("Purchase order not found");
  const out = await decideDocument({
    doc: po,
    module: "purchase",
    entityType: "PurchaseOrder",
    action,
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
  await po.save();
  return po;
}

export async function getPurchaseOrder(id) {
  const po = await PurchaseOrder.findById(id)
    .populate(
      "supplier",
      "code name email phone gstin billingAddress city state pincode paymentTermDays",
    )
    .populate("lines.item", "sku name hsnSac type")
    .populate("lines.uom", "code")
    .populate("materialRequest", "number status workOrderNumber")
    .populate(
      "workOrder",
      "number bomVersion designRevisionNo salesOrderNumber",
    )
    .populate("salesOrder", "number customerPoNumber")
    .populate("supplierQuotation", "number date validUntil leadTimeDays")
    .populate("rfq", "number selectionReason")
    .populate("warehouse", "code name")
    .populate("approvedBy", "name email")
    .lean();
  if (!po) throw notFound("Purchase order not found");
  return po;
}

export default {
  listRequisitions,
  getRequisition,
  createRequisition,
  updateRequisition,
  cancelRequisition,
  submitRequisition,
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
