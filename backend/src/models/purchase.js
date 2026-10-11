import mongoose from "mongoose";
import {
  makeSchema,
  model,
  attachmentRef,
  docStatusField,
  approvalStateField,
  money,
} from "./base.js";

const { Schema } = mongoose;

const purchaseLine = new Schema(
  {
    item: { type: Schema.Types.ObjectId, ref: "Item", required: true },
    description: String,
    quantity: { type: Number, required: true, min: 0 },
    receivedQty: { type: Number, default: 0 },
    billedQty: { type: Number, default: 0 },
    uom: { type: Schema.Types.ObjectId, ref: "Uom" },
    rate: { type: Number, required: true, min: 0 },
    discountPct: { type: Number, default: 0 },
    tax: { type: Schema.Types.ObjectId, ref: "Tax" },
    taxRate: { type: Number, default: 0 },
    taxAmount: { type: Number, default: 0 },
    lineTotal: { type: Number, default: 0 },
    requiredBy: Date,
    warehouse: { type: Schema.Types.ObjectId, ref: "Warehouse" },
    /** Traceability back to the requisition line this quantity came from. */
    materialRequestLine: { type: Schema.Types.ObjectId },
    remarks: String,
  },
  { _id: true },
);

const totals = {
  subTotal: money(0),
  discountTotal: money(0),
  taxTotal: money(0),
  freight: money(0),
  otherCharges: money(0),
  roundOff: money(0),
  grandTotal: money(0),
};

/* -------------------------------------------------------------------------- *
 * Material request — the purchase requisition
 *
 * The store raises one of these when the BOM on a work order asks for more than
 * the warehouse can free up. It carries the work order and the BOM it was
 * derived from, because a buyer holding a requisition for 40 kg of bar stock
 * needs to be able to answer "for what?" without three clicks.
 * -------------------------------------------------------------------------- */

const materialRequestLine = new Schema(
  {
    item: { type: Schema.Types.ObjectId, ref: "Item", required: true },
    description: String,
    uom: { type: Schema.Types.ObjectId, ref: "Uom" },
    /** What is being asked for. Kept as `quantity` so existing callers still work. */
    quantity: { type: Number, required: true, min: 0 },
    /** What the BOM asked for in total, before stock was netted off. */
    bomQty: { type: Number, default: 0 },
    availableQty: { type: Number, default: 0 },
    shortageQty: { type: Number, default: 0 },
    /** Rolled forward as purchase orders are raised against this line. */
    orderedQty: { type: Number, default: 0 },
    receivedQty: { type: Number, default: 0 },
    estimatedRate: { type: Number, default: 0 },
    requiredBy: Date,
    status: {
      type: String,
      enum: ["OPEN", "PARTIAL", "ORDERED", "RECEIVED", "CANCELLED"],
      default: "OPEN",
    },
    remarks: String,
  },
  { _id: true },
);

export const MaterialRequest = model(
  "MaterialRequest",
  makeSchema({
    number: { type: String, unique: true, required: true },
    date: { type: Date, default: Date.now },
    requiredBy: Date,
    source: {
      type: String,
      enum: ["MRP", "MANUAL", "REORDER", "WORK_ORDER", "JOB", "STORE"],
      default: "MANUAL",
      index: true,
    },
    workOrder: { type: Schema.Types.ObjectId, ref: "WorkOrder", index: true },
    workOrderNumber: String,
    salesOrder: { type: Schema.Types.ObjectId, ref: "SalesOrder", index: true },
    job: { type: Schema.Types.ObjectId, ref: "Job", index: true },
    /** The BOM the shortage was computed from — the buyer's specification reference. */
    bom: { type: Schema.Types.ObjectId, ref: "Bom" },
    bomVersion: Number,
    customer: { type: Schema.Types.ObjectId, ref: "Customer" },
    warehouse: { type: Schema.Types.ObjectId, ref: "Warehouse" },
    department: { type: Schema.Types.ObjectId, ref: "Department" },
    priority: {
      type: String,
      enum: ["LOW", "NORMAL", "HIGH", "URGENT"],
      default: "NORMAL",
      index: true,
    },
    lines: { type: [materialRequestLine], default: [] },
    estimatedValue: money(0),
    /** Downstream documents raised from this requisition. */
    rfqs: [{ type: Schema.Types.ObjectId, ref: "Rfq" }],
    purchaseOrders: [{ type: Schema.Types.ObjectId, ref: "PurchaseOrder" }],
    procurementStatus: {
      type: String,
      enum: [
        "NOT_STARTED",
        "RFQ_SENT",
        "QUOTED",
        "ORDERED",
        "PARTIALLY_ORDERED",
        "CLOSED",
      ],
      default: "NOT_STARTED",
      index: true,
    },
    status: docStatusField("DRAFT"),
    approval: approvalStateField(),
    submittedAt: Date,
    submittedBy: { type: Schema.Types.ObjectId, ref: "User" },
    attachments: attachmentRef(),
    remarks: String,
  }),
);

MaterialRequest.schema.index({ workOrder: 1, status: 1 });

export const Rfq = model(
  "Rfq",
  makeSchema({
    number: { type: String, unique: true, required: true },
    date: { type: Date, default: Date.now },
    dueDate: Date,
    suppliers: [{ type: Schema.Types.ObjectId, ref: "Supplier" }],
    materialRequest: {
      type: Schema.Types.ObjectId,
      ref: "MaterialRequest",
      index: true,
    },
    workOrder: { type: Schema.Types.ObjectId, ref: "WorkOrder", index: true },
    salesOrder: { type: Schema.Types.ObjectId, ref: "SalesOrder" },
    lines: [
      {
        item: { type: Schema.Types.ObjectId, ref: "Item" },
        description: String,
        quantity: Number,
        uom: { type: Schema.Types.ObjectId, ref: "Uom" },
        requiredBy: Date,
        specification: String,
        materialRequestLine: { type: Schema.Types.ObjectId },
      },
    ],
    /** Set once a buyer picks a winner off the comparison sheet. */
    selectedQuotation: {
      type: Schema.Types.ObjectId,
      ref: "SupplierQuotation",
    },
    selectionReason: String,
    selectedAt: Date,
    selectedBy: { type: Schema.Types.ObjectId, ref: "User" },
    status: docStatusField("DRAFT"),
    attachments: attachmentRef(),
    remarks: String,
  }),
);

export const SupplierQuotation = model(
  "SupplierQuotation",
  makeSchema({
    number: { type: String, unique: true, required: true },
    rfq: { type: Schema.Types.ObjectId, ref: "Rfq", index: true },
    materialRequest: {
      type: Schema.Types.ObjectId,
      ref: "MaterialRequest",
      index: true,
    },
    workOrder: { type: Schema.Types.ObjectId, ref: "WorkOrder" },
    supplier: {
      type: Schema.Types.ObjectId,
      ref: "Supplier",
      required: true,
      index: true,
    },
    supplierRefNo: String,
    date: { type: Date, default: Date.now },
    validUntil: Date,
    leadTimeDays: Number,
    paymentTermDays: { type: Number, default: 30 },
    warrantyMonths: Number,
    lines: { type: [purchaseLine], default: [] },
    ...totals,
    status: docStatusField("DRAFT"),
    /** Set by a buyer before comparison: a cheap quote for the wrong grade is not a quote. */
    technicallyQualified: { type: Boolean, default: true },
    disqualifiedReason: String,
    selected: { type: Boolean, default: false },
    selectedAt: Date,
    selectedBy: { type: Schema.Types.ObjectId, ref: "User" },
    attachments: attachmentRef(),
    remarks: String,
  }),
);

export const PurchaseOrder = model(
  "PurchaseOrder",
  makeSchema({
    number: { type: String, unique: true, required: true },
    supplier: {
      type: Schema.Types.ObjectId,
      ref: "Supplier",
      required: true,
      index: true,
    },
    supplierQuotation: {
      type: Schema.Types.ObjectId,
      ref: "SupplierQuotation",
    },
    rfq: { type: Schema.Types.ObjectId, ref: "Rfq", index: true },
    materialRequest: {
      type: Schema.Types.ObjectId,
      ref: "MaterialRequest",
      index: true,
    },
    workOrder: { type: Schema.Types.ObjectId, ref: "WorkOrder", index: true },
    salesOrder: { type: Schema.Types.ObjectId, ref: "SalesOrder", index: true },
    job: { type: Schema.Types.ObjectId, ref: "Job", index: true },
    date: { type: Date, default: Date.now },
    expectedDate: Date,
    lines: { type: [purchaseLine], default: [] },
    ...totals,
    paymentTermDays: { type: Number, default: 30 },
    deliveryAddress: String,
    deliveryTerms: String,
    warehouse: { type: Schema.Types.ObjectId, ref: "Warehouse" },
    terms: [{ heading: String, body: String, sortOrder: Number }],
    status: docStatusField("DRAFT"),
    approval: approvalStateField(),
    /** Stamped when the final (admin) approval lands, which is what unlocks the PDF. */
    approvedAt: Date,
    approvedBy: { type: Schema.Types.ObjectId, ref: "User" },
    receiptStatus: {
      type: String,
      enum: ["NOT_RECEIVED", "PARTIAL", "RECEIVED"],
      default: "NOT_RECEIVED",
    },
    billingStatus: {
      type: String,
      enum: ["NOT_BILLED", "PARTIAL", "BILLED"],
      default: "NOT_BILLED",
    },
    /** Bookkeeping for the printed order, so re-prints are traceable. */
    pdfGeneratedAt: Date,
    pdfGeneratedBy: { type: Schema.Types.ObjectId, ref: "User" },
    pdfDownloadCount: { type: Number, default: 0 },
    attachments: attachmentRef(),
    remarks: String,
  }),
);

export const Grn = model(
  "Grn",
  makeSchema({
    number: { type: String, unique: true, required: true },
    purchaseOrder: {
      type: Schema.Types.ObjectId,
      ref: "PurchaseOrder",
      index: true,
    },
    supplier: {
      type: Schema.Types.ObjectId,
      ref: "Supplier",
      required: true,
      index: true,
    },
    materialRequest: { type: Schema.Types.ObjectId, ref: "MaterialRequest" },
    workOrder: { type: Schema.Types.ObjectId, ref: "WorkOrder", index: true },
    salesOrder: { type: Schema.Types.ObjectId, ref: "SalesOrder", index: true },
    job: { type: Schema.Types.ObjectId, ref: "Job", index: true },
    date: { type: Date, default: Date.now },
    warehouse: {
      type: Schema.Types.ObjectId,
      ref: "Warehouse",
      required: true,
    },
    supplierDcNumber: String,
    vehicleNumber: String,
    lines: [
      {
        item: { type: Schema.Types.ObjectId, ref: "Item", required: true },
        purchaseOrderLine: Schema.Types.ObjectId,
        orderedQty: Number,
        receivedQty: { type: Number, required: true },
        acceptedQty: { type: Number, default: 0 },
        rejectedQty: { type: Number, default: 0 },
        rate: { type: Number, default: 0 },
        batchNo: String,
        serialNos: [String],
        bin: { type: Schema.Types.ObjectId, ref: "Bin" },
        inspectionRequired: { type: Boolean, default: false },
        remarks: String,
      },
    ],
    qcStatus: {
      type: String,
      enum: ["NOT_REQUIRED", "PENDING", "PASSED", "FAILED", "PARTIAL"],
      default: "NOT_REQUIRED",
    },
    status: docStatusField("DRAFT"),
    postedAt: Date,
    postedBy: { type: Schema.Types.ObjectId, ref: "User" },
    attachments: attachmentRef(),
    remarks: String,
  }),
);

export const VendorBill = model(
  "VendorBill",
  makeSchema({
    number: { type: String, unique: true, required: true },
    supplierBillNo: String,
    supplierBillDate: Date,
    supplier: {
      type: Schema.Types.ObjectId,
      ref: "Supplier",
      required: true,
      index: true,
    },
    purchaseOrder: { type: Schema.Types.ObjectId, ref: "PurchaseOrder" },
    grn: { type: Schema.Types.ObjectId, ref: "Grn" },
    date: { type: Date, default: Date.now },
    dueDate: Date,
    lines: { type: [purchaseLine], default: [] },
    ...totals,
    amountPaid: money(0),
    outstanding: money(0),
    status: docStatusField("DRAFT"),
    approval: approvalStateField(),
    journalEntry: { type: Schema.Types.ObjectId, ref: "JournalEntry" },
    extraction: {
      source: { type: String, enum: ["MANUAL", "AI"], default: "MANUAL" },
      confirmedBy: { type: Schema.Types.ObjectId, ref: "User" },
      confirmedAt: Date,
      raw: Schema.Types.Mixed,
    },
    attachments: attachmentRef(),
    remarks: String,
  }),
);

export const SupplierPayment = model(
  "SupplierPayment",
  makeSchema({
    number: { type: String, unique: true, required: true },
    supplier: {
      type: Schema.Types.ObjectId,
      ref: "Supplier",
      required: true,
      index: true,
    },
    date: { type: Date, default: Date.now },
    mode: {
      type: String,
      enum: ["CASH", "BANK", "UPI", "CHEQUE", "NEFT", "RTGS"],
      default: "BANK",
    },
    referenceNo: String,
    amount: money(0),
    allocations: [
      {
        bill: { type: Schema.Types.ObjectId, ref: "VendorBill" },
        amount: Number,
      },
    ],
    bankAccount: { type: Schema.Types.ObjectId, ref: "Account" },
    status: docStatusField("DRAFT"),
    approval: approvalStateField(),
    journalEntry: { type: Schema.Types.ObjectId, ref: "JournalEntry" },
    attachments: attachmentRef(),
  }),
);

export const PurchaseReturn = model(
  "PurchaseReturn",
  makeSchema({
    number: { type: String, unique: true, required: true },
    supplier: { type: Schema.Types.ObjectId, ref: "Supplier", required: true },
    grn: { type: Schema.Types.ObjectId, ref: "Grn" },
    date: { type: Date, default: Date.now },
    warehouse: {
      type: Schema.Types.ObjectId,
      ref: "Warehouse",
      required: true,
    },
    lines: [
      {
        item: { type: Schema.Types.ObjectId, ref: "Item" },
        quantity: Number,
        rate: Number,
        batchNo: String,
        reason: String,
      },
    ],
    status: docStatusField("DRAFT"),
    attachments: attachmentRef(),
  }),
);
