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
    catalogueNo: { type: String, trim: true, maxlength: 120 },
    lotHeading: { type: String, trim: true, maxlength: 160 },
    quantity: { type: Number, required: true, min: 0 },
    receivedQty: { type: Number, default: 0 },
    billedQty: { type: Number, default: 0 },
    uom: { type: Schema.Types.ObjectId, ref: "Uom" },
    rate: { type: Number, required: true, min: 0 },
    poRate: Number,
    rateVariance: { type: Number, default: 0 },
    discountPct: { type: Number, default: 0 },
    tax: { type: Schema.Types.ObjectId, ref: "Tax" },
    taxRate: { type: Number, default: 0 },
    taxAmount: { type: Number, default: 0 },
    lineTotal: { type: Number, default: 0 },
    requiredBy: Date,
    warehouse: { type: Schema.Types.ObjectId, ref: "Warehouse" },
    /** Traceability back to the requisition line this quantity came from. */
    materialRequestLine: { type: Schema.Types.ObjectId },
    /* A consolidated PO line carries every requisition line it buys for, and how
       much of the line's quantity is for each (services/purchaseOrders.js). */
    allocations: [{
      materialRequest: { type: Schema.Types.ObjectId, ref: "MaterialRequest" },
      materialRequestNumber: String,
      materialRequestLine: Schema.Types.ObjectId,
      projectPoint: Schema.Types.ObjectId,
      projectPointCode: String,
      quantity: Number,
      releasedQty: { type: Number, default: 0 },
    }],
    /* Tax, resolved from the Item Master's tax (never typed on the PO) and split
       by supply type. A finalised PO keeps these as its snapshot. */
    hsnSac: String,
    taxSource: { type: String, enum: ["ITEM", "OVERRIDE", "QUOTATION", "LEGACY"] },
    taxOverrideReason: String,
    taxOverrideBy: { type: Schema.Types.ObjectId, ref: "User" },
    itemTaxRate: Number,
    taxableValue: Number,
    cgstAmount: Number,
    sgstAmount: Number,
    igstAmount: Number,
    /** Undelivered quantity cancelled (supplier refused) — approved closures only. */
    cancelledQty: { type: Number, default: 0 },
    remarks: String,
  },
  { _id: true },
);

/* GST position of a purchase document: who supplies, to which state, and the split. */
const gstHeader = {
  supplyType: { type: String, enum: ["INTRA", "INTER"] },
  supplierStateCode: String,
  deliveryStateCode: String,
  cgstTotal: money(0),
  sgstTotal: money(0),
  igstTotal: money(0),
  taxSnapshotAt: Date,
};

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
    projectPoint: { type: Schema.Types.ObjectId, immutable: true },
    projectPointCode: { type: String, immutable: true },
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

const materialRequestSchema = makeSchema({
    nationalProject: { type: Schema.Types.ObjectId, ref: "NationalProject", immutable: true },
    projectNumber: { type: String, immutable: true },
    projectRevision: { type: Number, immutable: true },
    boqRequestKey: { type: String, immutable: true, select: false },
    boqFingerprint: { type: String, immutable: true, select: false },
    number: { type: String, unique: true, required: true },
    /** The purchase desk's review when no approval policy decides: accepted, rejected or returned to the store. */
    review: {
      desk: String,
      state: { type: String, enum: ["PENDING", "ACCEPTED", "REJECTED", "RETURNED"] },
      by: { type: Schema.Types.ObjectId, ref: "User" },
      byName: String,
      at: Date,
      comment: String,
    },
    date: { type: Date, default: Date.now },
    requiredBy: Date,
    source: {
      type: String,
      enum: ["MRP", "MANUAL", "REORDER", "WORK_ORDER", "JOB", "STORE", "PROJECT_BOQ"],
      default: "MANUAL",
      index: true,
    },
    workOrder: { type: Schema.Types.ObjectId, ref: "WorkOrder", index: true },
    workOrderNumber: String,
    // Procurement reporting detail; the existing division remains the security boundary.
    procurementDivision: {type:String,enum:['TRANSFORMER','CSS','HT_PANEL','LT_PANEL','BUS_DUCT','MEDICAL','POWDER_COATING'],index:true},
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
    /**
     * The purchase employee who works this requisition. The store picks them when it submits; the
     * purchase manager may reassign. Visibility follows: the assignee is added to `sharedWith`, so a
     * buyer whose record visibility is "own" still sees what is assigned to them.
     */
    assignment: {
      to: { type: Schema.Types.ObjectId, ref: "User", index: true },
      toName: String,
      by: { type: Schema.Types.ObjectId, ref: "User" },
      byName: String,
      at: Date,
      note: String,
    },
    assignmentHistory: {
      type: [{ _id: false, to: { type: Schema.Types.ObjectId, ref: "User" }, toName: String, by: { type: Schema.Types.ObjectId, ref: "User" }, byName: String, at: Date, note: String }],
      default: undefined,
    },
    attachments: attachmentRef(),
    remarks: String,
  });

/*
 * A purchase requisition is a request: what, how much, by when (round 65). It carries no price —
 * the purchase team prices the order. New requisitions are no longer valued from the Item Master;
 * one raised before keeps the figures it was saved with (re-summed here, never re-priced).
 */
materialRequestSchema.pre("save", function keepRecordedValue() {
  this.estimatedValue = Math.round((this.lines || []).filter((l) => l.status !== "CANCELLED")
    .reduce((t, l) => t + Number(l.quantity || 0) * Number(l.estimatedRate || 0), 0) * 100) / 100;
});

materialRequestSchema.index({ plant: 1, nationalProject: 1, boqRequestKey: 1 }, {
  unique: true, partialFilterExpression: { source: "PROJECT_BOQ" },
});
export const MaterialRequest = model("MaterialRequest", materialRequestSchema);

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
    /*
     * Line-by-line award (round 68): each enquiry line goes to the quotation that
     * won it — two lines to one supplier, the third to another — and the award
     * raises one purchase order per supplier. A line is awarded once.
     */
    awards: [{
      line: { type: Schema.Types.ObjectId },
      item: { type: Schema.Types.ObjectId, ref: "Item" },
      quotation: { type: Schema.Types.ObjectId, ref: "SupplierQuotation" },
      supplier: { type: Schema.Types.ObjectId, ref: "Supplier" },
      quantity: Number,
      rate: Number,
      purchaseOrder: { type: Schema.Types.ObjectId, ref: "PurchaseOrder" },
      purchaseOrderNumber: String,
      awardedAt: Date,
      awardedBy: { type: Schema.Types.ObjectId, ref: "User" },
    }],
    awardReason: String,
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
    /* Only what the supplier quoted (round 111): no 30-day default, which used to stand in for an
       unentered value and win over the supplier's own terms on the order. */
    paymentTermDays: Number,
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
    /** Every requisition a consolidated PO buys for (materialRequest stays the first, for older screens). */
    materialRequests: [{ type: Schema.Types.ObjectId, ref: "MaterialRequest", index: true }],
    /** A PO raised without any requisition, and why. */
    manual: { type: Boolean, default: false },
    /*
     * MATERIAL (goods, received at the gate into stock) or SERVICE (job work, installation, testing,
     * transport … — Service Item Master lines, completed rather than received, never stocked). A
     * service PO carries the Service PO terms from Setup, copied onto it when it is raised, and may
     * name the sales order / work order the service is for, so its cost lands on that order.
     */
    poType: { type: String, enum: ["MATERIAL", "SERVICE"], default: "MATERIAL", index: true },
    includedScope: [String],
    termsTitle: String,
    termsTemplate: { type: Schema.Types.ObjectId, ref: "DocumentTermsTemplate" },
    termsVersion: Number,
    termsChangedAt: Date,
    // Proposed T&C revisions are isolated from the issued terms until management approves.
    termsRevisionProposal: { type: Schema.Types.Mixed, select: false },
    termsRevisionHistory: { type: [Schema.Types.Mixed], default: undefined, select: false },
    termsRevisionNo: Number,
    termsRevisionApprovedAt: Date,
    termsRevisionApprovedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    termsRevisionApprovedByName: String,
    manualReason: String,
    workOrder: { type: Schema.Types.ObjectId, ref: "WorkOrder", index: true },
    salesOrder: { type: Schema.Types.ObjectId, ref: "SalesOrder", index: true },
    job: { type: Schema.Types.ObjectId, ref: "Job", index: true },
    // National-only verified project identity. Vendor PO is distinct from the client's contract PO.
    nationalProject: { type: Schema.Types.ObjectId, ref: "NationalProject", index: true, immutable: true },
    projectPoint: { type: Schema.Types.ObjectId, immutable: true },
    projectNumber: { type: String, immutable: true },
    projectPointCode: { type: String, immutable: true },
    date: { type: Date, default: Date.now },
    expectedDate: Date,
    lines: { type: [purchaseLine], default: [] },
    ...totals,
    ...gstHeader,
    requestKey: String,
    paymentTermDays: Number,
    /* The payment terms as agreed, in words ("100% advance", "45 days from invoice") — taken from the
       supplier when the order is raised and editable on the review before it is created (round 111). */
    paymentTerms: String,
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
    /** Amendments after approval (services/procurement/poAmendment.js): 0 = as approved. */
    revision: { type: Number, default: 0 },
    amendedAt: Date,
    amendedBy: { type: Schema.Types.ObjectId, ref: "User" },
    /** Bookkeeping for the printed order, so re-prints are traceable. */
    pdfGeneratedAt: Date,
    pdfGeneratedBy: { type: Schema.Types.ObjectId, ref: "User" },
    pdfDownloadCount: { type: Number, default: 0 },
    attachments: attachmentRef(),
    remarks: String,
  }),
);

const grnSchema = makeSchema({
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
    /** The gate entry this receipt was made from (Purchase creates the GRN from its number). */
    gateEntry: { type: Schema.Types.ObjectId, ref: "GateEntry", index: true },
    gateEntryNumber: String,
    /** SERVICE: a service completion against a service PO — accepted work, billable, no stock movement. */
    kind: { type: String, enum: ["MATERIAL", "SERVICE"], default: "MATERIAL", index: true },
    serviceReference: String,
    completedOn: Date,
    requestKey: String,
    lines: [
      {
        item: { type: Schema.Types.ObjectId, ref: "Item", required: true },
        purchaseOrderLine: Schema.Types.ObjectId,
        rejectionReason: String,
        billedQty: { type: Number, default: 0 },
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
  });

/*
 * Every receipt line carries a batch, so FIFO and traceability work without
 * anyone typing one: a line with none takes the GRN number (GRN/2026/00008);
 * the same item twice on one GRN gets GRN/2026/00008-2, -3 … A batch given
 * explicitly (e.g. through the API) is kept.
 */
grnSchema.pre("validate", function assignReceiptBatches() {
  if (!this.number || !Array.isArray(this.lines)) return;
  const seen = new Map();
  for (const l of this.lines) {
    const k = String(l.item);
    const n = (seen.get(k) || 0) + 1;
    seen.set(k, n);
    if (!l.batchNo) l.batchNo = n > 1 ? `${this.number}-${n}` : this.number;
  }
});

export const Grn = model("Grn", grnSchema);

export const VendorBill = model(
  "VendorBill",
  makeSchema({
    number: { type: String, unique: true, required: true },
    sourceMatch: {type:Schema.Types.ObjectId,ref:'SupplierInvoiceMatch',immutable:true},
    accountsSentAt: Date,
    accountsSentBy: {type:Schema.Types.ObjectId,ref:'User'},
    accountsMailedAt: Date,
    accountsMailPending: Date,
    supplierBillNo: String,
    supplierBillDate: Date,
    supplier: {
      type: Schema.Types.ObjectId,
      ref: "Supplier",
      required: true,
      index: true,
    },
    purchaseOrder: { type: Schema.Types.ObjectId, ref: "PurchaseOrder" },
    billingMode: { type: String, enum: ["GRN_MATCH", "PO_PAYMENT_TERM"], default: "GRN_MATCH", index: true },
    paymentTerm: {
      milestoneIndex: Number,
      label: String,
      percentage: Number,
      trigger: { type: String, enum: ["ADVANCE", "ON_RECEIPT", "CREDIT", "RETENTION", "CUSTOM"] },
      termText: String,
      termDays: Number,
      poGrandTotal: Number,
    },
    grn: { type: Schema.Types.ObjectId, ref: "Grn" },
    /** A bill can cover several receipts of one PO. */
    grns: [{ type: Schema.Types.ObjectId, ref: "Grn" }],
    date: { type: Date, default: Date.now },
    dueDate: Date,
    lines: { type: [purchaseLine], default: [] },
    ...totals,
    ...gstHeader,
    /* PO–GRN–invoice match result, re-checked when the bill is posted. */
    cancelledAt: Date,
    cancelReason: String,
    match: {
      status: { type: String, enum: ["NOT_CHECKED", "MATCHED", "EXCEPTION", "OVERRIDDEN"], default: "NOT_CHECKED" },
      checkedAt: Date,
      issues: [{ code: String, line: Schema.Types.ObjectId, message: String }],
      overrideReason: String,
      overrideBy: { type: Schema.Types.ObjectId, ref: "User" },
      overrideAt: Date,
      /* What accounts accepted on a total mismatch: the supplier's invoice total
         or the computed total. The difference (adjustment) is part of the bill
         total, posts as landed cost, and shows on the purchase order. */
      acceptedValue: { type: String, enum: ["COMPUTED", "INVOICE"] },
      computedTotal: Number,
      acceptedTotal: Number,
      adjustment: Number,
      priceVariance: { type: Number, default: 0 },
      varianceReason: String,
    },
    /** The total printed on the supplier's invoice, as entered. */
    invoiceTotal: Number,
    amountPaid: money(0),
    paidAt: Date,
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


