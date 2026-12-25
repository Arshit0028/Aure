import mongoose from "mongoose";
import {
  makeSchema,
  model,
  attachmentRef,
  docStatusField,
  money,
} from "./base.js";

const { Schema } = mongoose;

/**
 * Inward gate entry — the security log at the gate.
 *
 * A vehicle arrives with material against a purchase order. Somebody at the gate
 * writes down the vehicle number, the supplier's invoice number and what the
 * paperwork claims, and the material comes inside. The goods receipt happens
 * later, in the store, after somebody has actually counted it.
 *
 * Those are two events and they belong in two documents. Collapsing them is the
 * usual shortcut and it costs you the only question the gate register answers:
 * *what is on the premises that we have not yet taken into stock?* A plant with
 * only GRNs cannot tell a vehicle that arrived an hour ago from one that arrived
 * on Tuesday and is still parked.
 *
 * So this document deliberately does not touch stock. The GRN owns that, and it
 * is raised from here — the gate entry pre-fills it with the invoice quantities,
 * which is what makes a short delivery visible rather than something the
 * storekeeper has to notice.
 *
 * Quantities here are what the *paperwork says*, not what arrived. They are
 * never reconciled against the ledger, because nobody at the gate counted
 * anything — writing them down is how you later prove the supplier's own
 * document disagreed with their delivery.
 */

const gateEntryLine = new Schema(
  {
    item: { type: Schema.Types.ObjectId, ref: "Item" },
    description: String,
    uom: { type: Schema.Types.ObjectId, ref: "Uom" },
    /** The line on the purchase order this arrival is against. */
    purchaseOrderLine: { type: Schema.Types.ObjectId },
    orderedQty: { type: Number, default: 0 },
    /** What the supplier's invoice or delivery note claims. Not a count. */
    documentQty: { type: Number, required: true, min: 0 },
    /** Filled once a GRN is raised, so the register can show what is still open. */
    receivedQty: { type: Number, default: 0 },
    /** Shortfall explicitly settled on this gate entry so pending qty returns to the PO. */
    discrepancyQty: { type: Number, default: 0 },
    excessQty: { type: Number, default: 0 },
    packages: Number,
    remarks: String,
  },
  { _id: true },
);

export const GateEntry = model(
  "GateEntry",
  makeSchema({
    number: { type: String, unique: true, required: true },
    /** Wall-clock arrival, distinct from createdAt — entries are often typed up later. */
    entryDate: { type: Date, default: Date.now, required: true, index: true },
    entryTime: String,

    /**
     * Why the vehicle is here.
     *
     * PURCHASE_ORDER is the common case and the one that matters. The others exist
     * because a gate register with no way to record a returning fixture or a
     * customer's rejected part gets one anyway, in a paper book nobody reads.
     */
    sourceType: {
      type: String,
      enum: [
        "PURCHASE_ORDER",
        "GATE_PASS_RETURN",
        "CUSTOMER_RETURN",
        "JOB_WORK_RETURN",
        "OTHER",
      ],
      default: "PURCHASE_ORDER",
      required: true,
      index: true,
    },
    purchaseOrder: {
      type: Schema.Types.ObjectId,
      ref: "PurchaseOrder",
      index: true,
    },
    purchaseOrderNumber: String,
    gatePass: { type: Schema.Types.ObjectId, ref: "GatePass", index: true },
    salesOrder: { type: Schema.Types.ObjectId, ref: "SalesOrder" },

    supplier: { type: Schema.Types.ObjectId, ref: "Supplier", index: true },
    customer: { type: Schema.Types.ObjectId, ref: "Customer" },
    partyName: String,

    /* ------------------------- What arrived, on paper ----------------------- */

    supplierInvoiceNo: String,
    supplierInvoiceDate: Date,
    supplierDcNumber: String,
    eWayBillNo: String,
    lrNumber: String,
    transporter: String,
    vehicleNumber: { type: String, index: true },
    driverName: String,
    driverPhone: String,
    packageCount: Number,
    grossWeight: Number,
    declaredValue: money(0),

    warehouse: { type: Schema.Types.ObjectId, ref: "Warehouse" },
    securityBy: { type: Schema.Types.ObjectId, ref: "User" },
    securityName: String,

    lines: { type: [gateEntryLine], default: [] },

    /* ------------------------------ Lifecycle ------------------------------- */

    /**
     * OPEN      vehicle in, material not yet handed to the store
     * RECEIVED  material with the store; a GRN may or may not exist yet
     * CLOSED    everything on the entry has been taken into stock
     * TURNED_AWAY  refused at the gate — wrong supplier, no PO, damaged in transit
     *
     * Held separately from `status`, which is the document's own draft/cancel
     * lifecycle. An entry can be a posted document and still be OPEN at the gate.
     */
    gateStatus: {
      type: String,
      enum: ["OPEN", "RECEIVED", "CLOSED", "TURNED_AWAY"],
      default: "OPEN",
      index: true,
    },
    materialInAt: Date,
    turnedAwayReason: String,

    /** Goods receipts raised from this entry. Usually one; occasionally split. */
    grns: [{ type: Schema.Types.ObjectId, ref: "Grn" }],

    vehicleOutAt: Date,
    status: docStatusField("DRAFT"),
    attachments: attachmentRef(),
    remarks: String,
  }),
);

GateEntry.schema.index({ gateStatus: 1, entryDate: -1 });
GateEntry.schema.index({ purchaseOrder: 1, gateStatus: 1 });
