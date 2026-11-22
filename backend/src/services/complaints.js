import mongoose from "mongoose";
import { Complaint, Customer, Item, SalesOrder, User } from "../models/index.js";
import { nextNumber } from "./numberSeries.js";
import { recordAudit } from "./audit.js";
import { announceAsync } from "./notificationCentre.js";
import { badRequest, conflict, notFound } from "../utils/errors.js";

/**
 * Customer complaints, from the phone call to the close.
 *
 * The rules worth stating, because they are what makes this more than a table:
 *
 *   One owner. A complaint with no `assignedTo` is nobody's, and the list of
 *   unassigned complaints is the first thing a sales manager should look at.
 *
 *   No silent jumps. Every status change goes through `assertTransition`, so a
 *   complaint cannot be closed without a resolution on it, and a resolved one
 *   cannot quietly go back to open without being reopened on the record.
 *
 *   Everything that happens is written down on the document, in `events`, with
 *   who and when. Six months later the only question anyone asks is "what did
 *   we tell them, and when", and the audit log is not where Sales will look.
 */

/* -------------------------------------------------------------------------- *
 * The state machine — pure, and tested directly
 * -------------------------------------------------------------------------- */

/** What may follow what. Anything not listed here is refused. */
export const TRANSITIONS = {
  OPEN: ["ACKNOWLEDGED", "INVESTIGATING", "REJECTED", "CANCELLED"],
  ACKNOWLEDGED: ["INVESTIGATING", "RESOLVED", "REJECTED", "CANCELLED"],
  INVESTIGATING: ["RESOLVED", "REJECTED", "CANCELLED"],
  /* Reopened when the customer comes back unhappy — that is a move, not a reset. */
  RESOLVED: ["CLOSED", "INVESTIGATING"],
  CLOSED: ["INVESTIGATING"],
  REJECTED: ["INVESTIGATING"],
  CANCELLED: [],
};

/** Pure. Tested. */
export function canTransition(from, to) {
  return (TRANSITIONS[from] || []).includes(to);
}

function assertTransition(doc, to) {
  if (doc.status === to) return;
  if (!canTransition(doc.status, to)) {
    throw conflict(
      `${doc.number} is ${doc.status.toLowerCase()} and cannot become ${to.toLowerCase()}.`,
    );
  }
}

function addEvent(doc, { action, actor, note, to }) {
  doc.events.push({
    at: new Date(),
    action,
    by: actor?._id,
    byName: actor?.name || actor?.email,
    from: doc.status,
    to: to || doc.status,
    note: note || "",
  });
}

const asId = (v) => (v && typeof v === "object" ? v._id || v.id : v) || undefined;

/* -------------------------------------------------------------------------- *
 * Reading
 * -------------------------------------------------------------------------- */

export async function listComplaints(query = {}) {
  const filter = {};
  if (query.status) filter.status = query.status;
  if (query.customer) filter.customer = query.customer;
  if (query.product) filter.product = query.product;
  if (query.category) filter.category = query.category;
  if (query.severity) filter.severity = query.severity;
  if (query.assignedTo) filter.assignedTo = query.assignedTo;
  if (query.plant) filter.plant = query.plant;
  /* "open" means anything still needing someone, not literally status OPEN. */
  if (query.view === "open") filter.status = { $in: ["OPEN", "ACKNOWLEDGED", "INVESTIGATING"] };
  if (query.view === "unassigned") {
    filter.assignedTo = null;
    filter.status = { $in: ["OPEN", "ACKNOWLEDGED"] };
  }
  if (query.view === "overdue") {
    filter.dueOn = { $lt: new Date() };
    filter.status = { $in: ["OPEN", "ACKNOWLEDGED", "INVESTIGATING"] };
  }
  if (query.q) {
    const rx = new RegExp(String(query.q).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    filter.$or = [{ number: rx }, { title: rx }, { contactName: rx }, { salesOrderNumber: rx }];
  }

  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(200, Math.max(1, Number(query.limit) || 25));

  const [rows, total] = await Promise.all([
    Complaint.find(filter)
      .sort({ complainedOn: -1, createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate("customer", "name code")
      .populate("product", "sku name")
      .populate("assignedTo", "name email")
      .lean(),
    Complaint.countDocuments(filter),
  ]);

  return { data: rows, meta: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) } };
}

export async function getComplaint(id) {
  const doc = await Complaint.findById(id)
    .populate("customer", "name code gstin billingAddress")
    .populate("product", "sku name hsnSac uom")
    .populate("assignedTo", "name email")
    .populate("assignedBy", "name")
    .populate("closedBy", "name")
    .populate("attachments")
    .lean();
  if (!doc) throw notFound("Complaint not found");
  return doc;
}

/** What the raise form needs to offer, in one call. */
export async function complaintSummary() {
  const rows = await Complaint.aggregate([
    { $group: { _id: "$status", n: { $sum: 1 } } },
  ]);
  const byStatus = Object.fromEntries(rows.map((r) => [r._id, r.n]));
  const open = (byStatus.OPEN || 0) + (byStatus.ACKNOWLEDGED || 0) + (byStatus.INVESTIGATING || 0);
  const [unassigned, overdue] = await Promise.all([
    Complaint.countDocuments({ assignedTo: null, status: { $in: ["OPEN", "ACKNOWLEDGED"] } }),
    Complaint.countDocuments({
      dueOn: { $lt: new Date() },
      status: { $in: ["OPEN", "ACKNOWLEDGED", "INVESTIGATING"] },
    }),
  ]);
  return { byStatus, open, unassigned, overdue };
}

/* -------------------------------------------------------------------------- *
 * Writing
 * -------------------------------------------------------------------------- */

export async function createComplaint({ payload = {}, actor }) {
  const customerId = asId(payload.customer);
  if (!customerId) throw badRequest("Say which customer is complaining.");
  if (!String(payload.title || "").trim()) throw badRequest("Give the complaint a one-line title.");
  if (!String(payload.description || "").trim()) {
    throw badRequest("Describe what the customer told you.");
  }
  if (!payload.category) throw badRequest("Pick a category so the complaint can be counted.");

  const customer = await Customer.findById(customerId).select("name").lean();
  if (!customer) throw badRequest("That customer does not exist.");

  /*
   * The product comes from the Product Master, which is the `items` collection
   * with isProduct set — the same list Sales quotes from. Letting a raw material
   * through here would put a bearing on a customer complaint about a panel.
   */
  let product = null;
  const productId = asId(payload.product);
  if (productId) {
    product = await Item.findById(productId).select("sku name isProduct").lean();
    if (!product) throw badRequest("That product does not exist.");
    if (!product.isProduct) {
      throw badRequest(`${product.sku} is not on the Product Master — pick a product Sales can quote.`);
    }
  }

  let salesOrderNumber = payload.salesOrderNumber || "";
  const salesOrderId = asId(payload.salesOrder);
  if (salesOrderId) {
    const so = await SalesOrder.findById(salesOrderId).select("number customer").lean();
    if (!so) throw badRequest("That sales order does not exist.");
    salesOrderNumber = so.number;
  }

  const number = await nextNumber("Complaint");
  const doc = new Complaint({
    number,
    customer: customerId,
    contactName: payload.contactName,
    contactPhone: payload.contactPhone,
    contactEmail: payload.contactEmail,
    product: productId || undefined,
    productSerial: payload.productSerial,
    quantityAffected: payload.quantityAffected,
    salesOrder: salesOrderId || undefined,
    salesOrderNumber,
    invoiceNumber: payload.invoiceNumber,
    shipmentNumber: payload.shipmentNumber,
    category: payload.category,
    severity: payload.severity || "MEDIUM",
    channel: payload.channel || "PHONE",
    title: String(payload.title).trim(),
    description: String(payload.description).trim(),
    complainedOn: payload.complainedOn || new Date(),
    attachments: Array.isArray(payload.attachments) ? payload.attachments : [],
    dueOn: payload.dueOn || undefined,
    plant: asId(payload.plant) || asId(actor?.plant),
    status: "OPEN",
    createdBy: actor?._id,
    updatedBy: actor?._id,
  });
  addEvent(doc, { action: "RAISED", actor, to: "OPEN", note: payload.title });
  await doc.save();

  await recordAudit({
    action: "CREATE",
    module: "sales",
    entityType: "Complaint",
    entityId: doc._id,
    entityNumber: doc.number,
    actor,
  });
  announceAsync("Complaint.raised", doc.toObject(), { actor });

  return doc;
}

export async function assignComplaint({ id, payload = {}, actor }) {
  const doc = await Complaint.findById(id);
  if (!doc) throw notFound("Complaint not found");
  const userId = asId(payload.assignedTo);
  if (!userId) throw badRequest("Say who is going to own this complaint.");
  const owner = await User.findById(userId).select("name email").lean();
  if (!owner) throw badRequest("That person does not exist.");

  /* Assigning an OPEN complaint acknowledges it; a reassignment leaves the
     status where it is, because handing it to someone else is not progress. */
  if (doc.status === "OPEN") {
    assertTransition(doc, "ACKNOWLEDGED");
    doc.status = "ACKNOWLEDGED";
    doc.acknowledgedAt = new Date();
  }
  doc.assignedTo = userId;
  doc.assignedBy = actor?._id;
  doc.assignedAt = new Date();
  if (payload.dueOn) doc.dueOn = payload.dueOn;
  doc.updatedBy = actor?._id;
  addEvent(doc, { action: "ASSIGNED", actor, to: doc.status, note: `To ${owner.name}. ${payload.note || ""}`.trim() });
  await doc.save();

  await recordAudit({
    action: "ASSIGN", module: "sales", entityType: "Complaint",
    entityId: doc._id, entityNumber: doc.number, actor, message: owner.name,
  });
  announceAsync("Complaint.assigned", doc.toObject(), { actor });
  return doc;
}

export async function investigateComplaint({ id, payload = {}, actor }) {
  const doc = await Complaint.findById(id);
  if (!doc) throw notFound("Complaint not found");
  assertTransition(doc, "INVESTIGATING");
  const reopening = ["RESOLVED", "CLOSED", "REJECTED"].includes(doc.status);
  doc.status = "INVESTIGATING";
  if (payload.note) {
    doc.investigationNote = [doc.investigationNote, payload.note].filter(Boolean).join("\n");
  }
  doc.updatedBy = actor?._id;
  addEvent(doc, {
    action: reopening ? "REOPENED" : "INVESTIGATION_STARTED",
    actor, to: "INVESTIGATING", note: payload.note,
  });
  await doc.save();

  await recordAudit({
    action: reopening ? "REOPEN" : "UPDATE", module: "sales", entityType: "Complaint",
    entityId: doc._id, entityNumber: doc.number, actor, message: payload.note,
  });
  if (reopening) announceAsync("Complaint.reopened", doc.toObject(), { actor });
  return doc;
}

export async function resolveComplaint({ id, payload = {}, actor }) {
  const doc = await Complaint.findById(id);
  if (!doc) throw notFound("Complaint not found");
  if (!payload.action) throw badRequest("Say what was done about it.");
  if (!String(payload.note || "").trim()) {
    throw badRequest("Write what you told the customer — this is what gets read later.");
  }
  assertTransition(doc, "RESOLVED");

  doc.status = "RESOLVED";
  doc.resolution = {
    action: payload.action,
    note: String(payload.note).trim(),
    rootCause: payload.rootCause,
    creditNoteNumber: payload.creditNoteNumber,
    by: actor?._id,
    at: new Date(),
  };
  doc.updatedBy = actor?._id;
  addEvent(doc, { action: "RESOLVED", actor, to: "RESOLVED", note: payload.action });
  await doc.save();

  await recordAudit({
    action: "UPDATE", module: "sales", entityType: "Complaint",
    entityId: doc._id, entityNumber: doc.number, actor, message: `Resolved: ${payload.action}`,
  });
  announceAsync("Complaint.resolved", doc.toObject(), { actor });
  return doc;
}

export async function closeComplaint({ id, payload = {}, actor }) {
  const doc = await Complaint.findById(id);
  if (!doc) throw notFound("Complaint not found");
  /*
   * A complaint is closed because it was settled, not because time passed.
   * Without this, "closed" stops meaning anything and the numbers a customer
   * review runs on are worthless.
   */
  if (!doc.resolution?.action) {
    throw conflict(`${doc.number} has no resolution on it — record what was done before closing it.`);
  }
  assertTransition(doc, "CLOSED");

  doc.status = "CLOSED";
  doc.closedAt = new Date();
  doc.closedBy = actor?._id;
  doc.closureNote = payload.note;
  if (typeof payload.customerSatisfied === "boolean") {
    doc.customerSatisfied = payload.customerSatisfied;
  }
  doc.updatedBy = actor?._id;
  addEvent(doc, { action: "CLOSED", actor, to: "CLOSED", note: payload.note });
  await doc.save();

  await recordAudit({
    action: "CLOSE", module: "sales", entityType: "Complaint",
    entityId: doc._id, entityNumber: doc.number, actor, message: payload.note,
  });
  announceAsync("Complaint.closed", doc.toObject(), { actor });
  return doc;
}

export async function rejectComplaint({ id, payload = {}, actor }) {
  const doc = await Complaint.findById(id);
  if (!doc) throw notFound("Complaint not found");
  if (!String(payload.reason || "").trim()) {
    throw badRequest("Say why the complaint is not accepted.");
  }
  assertTransition(doc, "REJECTED");
  doc.status = "REJECTED";
  doc.rejectedReason = String(payload.reason).trim();
  doc.updatedBy = actor?._id;
  addEvent(doc, { action: "REJECTED", actor, to: "REJECTED", note: payload.reason });
  await doc.save();

  await recordAudit({
    action: "REJECT", module: "sales", entityType: "Complaint",
    entityId: doc._id, entityNumber: doc.number, actor, message: payload.reason,
  });
  announceAsync("Complaint.rejected", doc.toObject(), { actor });
  return doc;
}

/** Photographs and reports arriving after the complaint was raised. */
export async function attachToComplaint({ id, fileIds = [], actor }) {
  const doc = await Complaint.findById(id);
  if (!doc) throw notFound("Complaint not found");
  const ids = (Array.isArray(fileIds) ? fileIds : [fileIds])
    .map((f) => asId(f))
    .filter((f) => f && mongoose.isValidObjectId(f));
  if (!ids.length) throw badRequest("No files to attach.");
  const have = new Set(doc.attachments.map(String));
  const added = ids.filter((f) => !have.has(String(f)));
  if (!added.length) return doc;
  doc.attachments.push(...added);
  doc.updatedBy = actor?._id;
  addEvent(doc, { action: "ATTACHED", actor, note: `${added.length} file(s)` });
  await doc.save();
  return doc;
}

export default {
  listComplaints, getComplaint, complaintSummary,
  createComplaint, assignComplaint, investigateComplaint,
  resolveComplaint, closeComplaint, rejectComplaint, attachToComplaint,
  canTransition, TRANSITIONS,
};
