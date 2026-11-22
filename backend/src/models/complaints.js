import mongoose from "mongoose";
import { makeSchema, model, attachmentRef, docStatusField } from "./base.js";

const { Schema } = mongoose;

/**
 * What a customer told us went wrong.
 *
 * Sales hears it first — on the phone, on a site visit, in an email — and until
 * now there was nowhere to put it. A complaint that lives in somebody's inbox
 * is a complaint the plant never learns from: nobody can ask how many panels
 * came back for the same fault, or which customer is quietly losing patience.
 *
 * Deliberately its own document rather than an NCR. An NCR is a *finding about
 * a part*, raised inside the plant against an inspection, and most of the NCR
 * form is about disposition — rework, scrap, use as is. A complaint is a
 * *claim by a customer*, and plenty of them are nothing to do with the product:
 * a late delivery, a missing test certificate, the wrong GST number on an
 * invoice. Forcing those through a quality form would mislabel them and bury
 * the ones that really are defects. Where a complaint does turn out to be a
 * product fault, `ncr` links the two and the quality investigation happens
 * where it belongs.
 *
 * The lifecycle is short on purpose. Open → Acknowledged → Investigating →
 * Resolved → Closed, and a complaint can be rejected at any point with a
 * reason. Anything longer and people stop moving them along.
 */

export const COMPLAINT_STATUS = [
  "OPEN",
  "ACKNOWLEDGED",
  "INVESTIGATING",
  "RESOLVED",
  "CLOSED",
  "REJECTED",
  "CANCELLED",
];

/**
 * What the customer is unhappy about. Kept short — a long list is a list nobody
 * picks accurately from, and the description carries the detail anyway.
 */
export const COMPLAINT_CATEGORIES = [
  "PRODUCT_DEFECT",
  "PERFORMANCE",
  "DELIVERY",
  "QUANTITY_SHORTAGE",
  "DAMAGE_IN_TRANSIT",
  "DOCUMENTATION",
  "PACKAGING",
  "SERVICE",
  "BILLING",
  "OTHER",
];

/** How it reached us. Useful when deciding whether there is a paper trail. */
export const COMPLAINT_CHANNELS = ["PHONE", "EMAIL", "SITE_VISIT", "LETTER", "WHATSAPP", "OTHER"];

/** What was actually done about it. Recorded at resolution, not promised at intake. */
export const COMPLAINT_RESOLUTIONS = [
  "REPAIRED",
  "REPLACED",
  "CREDIT_NOTE",
  "RETURN_ACCEPTED",
  "SITE_VISIT_DONE",
  "DOCUMENT_REISSUED",
  "ADVICE_GIVEN",
  "NO_FAULT_FOUND",
  "WITHDRAWN_BY_CUSTOMER",
  "OTHER",
];

/**
 * Every move, in order, with who and when.
 *
 * Kept on the document rather than left to the audit log because this is the
 * one people read: "we told them on the 3rd, the engineer went on the 9th".
 * The audit log answers a different question and is not shown to Sales.
 */
const complaintEvent = new Schema(
  {
    at: { type: Date, default: Date.now },
    action: { type: String, required: true },
    by: { type: Schema.Types.ObjectId, ref: "User" },
    byName: String,
    from: String,
    to: String,
    note: String,
  },
  { _id: false },
);

export const Complaint = model(
  "Complaint",
  makeSchema({
    /** The complaint id the customer is given and quotes back at us. */
    number: { type: String, unique: true, required: true, index: true },

    customer: { type: Schema.Types.ObjectId, ref: "Customer", required: true, index: true },
    /** Who actually rang. Often not the person on the purchase order. */
    contactName: String,
    contactPhone: String,
    contactEmail: String,

    /**
     * The product complained about, from the Product Master.
     *
     * Optional, and that is not an oversight: "your invoices never carry our
     * PO number" is a real complaint about no product at all, and a form that
     * insists on one would get a random product picked to get past the field.
     */
    product: { type: Schema.Types.ObjectId, ref: "Item", index: true },
    productSerial: String,
    quantityAffected: Number,

    /** Where it came from, so the complaint can be read against the order. */
    salesOrder: { type: Schema.Types.ObjectId, ref: "SalesOrder", index: true },
    salesOrderNumber: String,
    invoiceNumber: String,
    shipmentNumber: String,

    category: { type: String, enum: COMPLAINT_CATEGORIES, required: true, index: true },
    severity: {
      type: String,
      enum: ["LOW", "MEDIUM", "HIGH", "CRITICAL"],
      default: "MEDIUM",
      index: true,
    },
    channel: { type: String, enum: COMPLAINT_CHANNELS, default: "PHONE" },

    title: { type: String, required: true, trim: true },
    description: { type: String, required: true },

    /** When the customer says it happened, not when we got round to typing it in. */
    complainedOn: { type: Date, default: Date.now, index: true },

    /** The customer's photographs and test reports. */
    attachments: attachmentRef(),

    status: { type: String, enum: COMPLAINT_STATUS, default: "OPEN", index: true },

    /** One owner at a time. Nobody is accountable for a complaint owned by everybody. */
    assignedTo: { type: Schema.Types.ObjectId, ref: "User", index: true },
    assignedBy: { type: Schema.Types.ObjectId, ref: "User" },
    assignedAt: Date,
    /** When we undertook to come back to them. Drives the overdue list. */
    dueOn: { type: Date, index: true },

    acknowledgedAt: Date,
    investigationNote: String,

    resolution: {
      action: { type: String, enum: COMPLAINT_RESOLUTIONS },
      note: String,
      rootCause: String,
      /** Only where money moved. Left empty for a repair or an explanation. */
      creditNoteNumber: String,
      by: { type: Schema.Types.ObjectId, ref: "User" },
      at: Date,
    },

    closedAt: Date,
    closedBy: { type: Schema.Types.ObjectId, ref: "User" },
    closureNote: String,
    /** Did the customer accept the outcome? Asked at closure, not assumed. */
    customerSatisfied: { type: Boolean, default: null },

    rejectedReason: String,

    /** Raised where the complaint turned out to be a genuine product fault. */
    ncr: { type: Schema.Types.ObjectId, ref: "Ncr" },
    /** A returnable gate pass, where something had to go back out to the site. */
    gatePass: { type: Schema.Types.ObjectId, ref: "GatePass" },

    events: { type: [complaintEvent], default: [] },

    plant: { type: Schema.Types.ObjectId, ref: "Plant", index: true },
  }),
);

/* The two lists people actually open: my open complaints, and this customer's history. */
Complaint.schema.index({ status: 1, complainedOn: -1 });
Complaint.schema.index({ customer: 1, complainedOn: -1 });
Complaint.schema.index({ assignedTo: 1, status: 1 });

export default { Complaint, COMPLAINT_STATUS, COMPLAINT_CATEGORIES, COMPLAINT_CHANNELS, COMPLAINT_RESOLUTIONS };
