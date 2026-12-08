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

/**
 * Store issues that are not against a bill of materials.
 *
 * The BOM-driven path already exists: a work order explodes into components, the
 * store nets them against free stock, and `MaterialIssue` hands them over. That
 * covers everything consumed *making* something.
 *
 * It covers nothing else, and a plant moves a great deal of material that no BOM
 * ever asked for. Three cases, deliberately kept as separate documents rather
 * than one flexible one with a type field, because they answer to different
 * people and have genuinely different rules:
 *
 *   MRO issue   Consumables, spares and tooling drawn for upkeep — a bearing for
 *               a breakdown, cutting fluid, gloves. Expensed to a cost centre,
 *               never comes back, no BOM to check against. Charged to a machine
 *               or department instead.
 *
 *   RGP         Returnable gate pass. Material physically leaving the premises
 *               that must return: a fixture out for plating, an instrument out
 *               for calibration, a die out to a job worker. The plant still owns
 *               it, so it is a transfer out of stores and not a consumption —
 *               valuation must not drop, and somebody has to chase it back.
 *
 *   NRGP        Non-returnable gate pass. Material leaving for good: scrap sold,
 *               a free replacement sent to a customer, a sample. This one *is* a
 *               consumption and does reduce stock permanently.
 *
 * Folding RGP and NRGP into one document with a boolean was the obvious
 * simplification and the wrong one. An RGP that is never closed is an open
 * liability someone must chase; an NRGP is closed the moment it is posted. They
 * share a printed form and nothing else.
 */

/* -------------------------------------------------------------------------- *
 * MRO issue
 * -------------------------------------------------------------------------- */

const mroLine = new Schema(
  {
    item: { type: Schema.Types.ObjectId, ref: "Item", required: true },
    description: String,
    uom: { type: Schema.Types.ObjectId, ref: "Uom" },
    quantity: { type: Number, required: true, min: 0 },
    batchNo: String,
    allocations: [{ _id: false, batchNo: String, quantity: Number, unitCost: Number }],
    unitCost: money(0),
    value: money(0),
    remarks: String,
  },
  { _id: true },
);

export const MroIssue = model(
  "MroIssue",
  makeSchema({
    number: { type: String, unique: true, required: true },
    date: { type: Date, default: Date.now, index: true },
    warehouse: {
      type: Schema.Types.ObjectId,
      ref: "Warehouse",
      required: true,
      index: true,
    },

    /**
     * What the material was drawn for.
     *
     * At least one of machine / department / ticket is required by the service.
     * An MRO issue charged to nothing is a hole in the stock account that nobody
     * can explain at year end, and "miscellaneous" is what every line becomes
     * when the field is optional.
     */
    purpose: {
      type: String,
      enum: [
        "BREAKDOWN",
        "PREVENTIVE",
        "CONSUMABLE",
        "TOOLING",
        "SAFETY",
        "HOUSEKEEPING",
        "OTHER",
      ],
      default: "CONSUMABLE",
      index: true,
    },
    machine: { type: Schema.Types.ObjectId, ref: "Machine", index: true },
    department: { type: Schema.Types.ObjectId, ref: "Department", index: true },
    breakdownTicket: {
      type: Schema.Types.ObjectId,
      ref: "BreakdownTicket",
      index: true,
    },
    costCentre: String,
    issuedTo: { type: Schema.Types.ObjectId, ref: "User" },
    issuedToName: String,

    lines: { type: [mroLine], default: [] },
    totalValue: money(0),

    status: docStatusField("DRAFT"),
    approval: approvalStateField(),
    postedAt: Date,
    postedBy: { type: Schema.Types.ObjectId, ref: "User" },
    attachments: attachmentRef(),
    remarks: String,
  }),
);

MroIssue.schema.index({ machine: 1, date: -1 });
MroIssue.schema.index({ status: 1, date: -1 });

/* -------------------------------------------------------------------------- *
 * Gate pass
 * -------------------------------------------------------------------------- */

const gatePassLine = new Schema(
  {
    item: { type: Schema.Types.ObjectId, ref: "Item", required: true },
    description: String,
    uom: { type: Schema.Types.ObjectId, ref: "Uom" },
    quantity: { type: Number, required: true, min: 0 },
    /** Only meaningful on an RGP. Rolled forward as material comes back. */
    returnedQty: { type: Number, default: 0 },
    batchNo: String,
    serialNos: [String],
    unitCost: money(0),
    value: money(0),
    /** Declared value for the transporter's paperwork, which is not the book value. */
    declaredValue: money(0),
    condition: String,
    remarks: String,
    /**
     * What actually left, batch by batch (FIFO, or the batch named on the line), written when
     * the pass posts. A return goes back into these batches at these costs, and a cancelled
     * pass reverses exactly these — never a re-priced or re-picked quantity.
     */
    allocations: [
      {
        _id: false,
        batchNo: { type: String, default: "" },
        quantity: Number,
        unitCost: Number,
        returnedQty: { type: Number, default: 0 },
      },
    ],
  },
  { _id: true },
);

export const GATE_PASS_TYPES = ["RGP", "NRGP"];

export const GatePass = model(
  "GatePass",
  makeSchema({
    number: { type: String, unique: true, required: true },
    type: { type: String, enum: GATE_PASS_TYPES, required: true, index: true },
    date: { type: Date, default: Date.now, index: true },
    warehouse: {
      type: Schema.Types.ObjectId,
      ref: "Warehouse",
      required: true,
      index: true,
    },

    /** Who it is going to. A supplier where possible; free text where not. */
    party: {
      supplier: { type: Schema.Types.ObjectId, ref: "Supplier" },
      customer: { type: Schema.Types.ObjectId, ref: "Customer" },
      name: String,
      address: String,
      gstin: String,
      contact: String,
    },

    reason: {
      type: String,
      enum: [
        /* RGP */ "JOB_WORK",
        "REPAIR",
        "CALIBRATION",
        "PLATING",
        "TRIAL",
        "EXHIBITION",
        "LOAN",
        /* NRGP */ "SCRAP_SALE",
        "SAMPLE",
        "FREE_REPLACEMENT",
        "WARRANTY",
        "GIFT",
        "DISPOSAL",
        "OTHER",
      ],
      required: true,
      index: true,
    },
    purposeNote: String,

    /** Traceability, where the pass exists because of something else. */
    workOrder: { type: Schema.Types.ObjectId, ref: "WorkOrder" },
    salesOrder: { type: Schema.Types.ObjectId, ref: "SalesOrder" },
    purchaseOrder: { type: Schema.Types.ObjectId, ref: "PurchaseOrder" },
    ncr: { type: Schema.Types.ObjectId, ref: "Ncr" },

    vehicleNumber: String,
    driverName: String,
    transporter: String,
    gateEntryNo: String,

    lines: { type: [gatePassLine], default: [] },
    totalValue: money(0),
    totalDeclaredValue: money(0),

    /**
     * Return tracking. RGP only — an NRGP is closed the moment it is posted.
     *
     * `expectedReturnDate` is required on an RGP by the service. A returnable pass
     * with no date to chase is how a fixture ends up living at a job worker's
     * premises for two years and turning up in a stock count as missing.
     */
    expectedReturnDate: { type: Date, index: true },
    /** ENTERED by the store, or DEFAULT — worked out from the reason's return days in settings. */
    returnDueSource: { type: String, enum: ["ENTERED", "DEFAULT"] },
    returnDays: Number,
    returnStatus: {
      type: String,
      enum: ["NOT_APPLICABLE", "PENDING", "PARTIAL", "RETURNED", "WRITTEN_OFF"],
      default: "PENDING",
      index: true,
    },
    returns: [
      {
        date: { type: Date, default: Date.now },
        lines: [
          {
            gatePassLine: { type: Schema.Types.ObjectId },
            item: { type: Schema.Types.ObjectId, ref: "Item" },
            quantity: Number,
            condition: {
              type: String,
              enum: ["GOOD", "DAMAGED", "SCRAPPED"],
              default: "GOOD",
            },
            remarks: String,
          },
        ],
        receivedBy: { type: Schema.Types.ObjectId, ref: "User" },
        documentNo: String,
        remarks: String,
        /** The screen's key for this one return: a retried or double-sent return is applied once. */
        requestKey: String,
      },
    ],
    closedAt: Date,
    closedBy: { type: Schema.Types.ObjectId, ref: "User" },
    writeOffReason: String,

    /**
     * Cancelled: before posting, nothing moved; after posting but before the gate let it out,
     * the outward movement is reversed batch for batch (`reversedAt`). Once it has left the gate
     * it is received back or written off instead.
     */
    cancelledAt: Date,
    cancelledBy: { type: Schema.Types.ObjectId, ref: "User" },
    cancelReason: String,
    reversedAt: Date,

    /** The delivery challan issued for this pass (Finance), linked rather than re-keyed. */
    deliveryChallan: { type: Schema.Types.ObjectId, ref: "DeliveryChallan" },
    deliveryChallanNumber: String,

    /**
     * Overdue-return reminders (services/gatePassReminders.js). `nextAt` is claimed with one
     * atomic update per reminder, so two server processes never send the same one; `stoppedAt`
     * is set the moment the pass is returned, written off or cancelled.
     */
    reminder: {
      count: { type: Number, default: 0 },
      level: { type: Number, default: 0 },
      lastAt: Date,
      nextAt: { type: Date, index: true },
      stoppedAt: Date,
      stopReason: String,
    },
    reminderLog: [
      {
        _id: false,
        at: { type: Date, default: Date.now },
        kind: { type: String, enum: ["AUTO", "MANUAL"], default: "AUTO" },
        level: Number,
        escalated: Boolean,
        daysOverdue: Number,
        pendingQty: Number,
        pendingValue: Number,
        recipients: Number,
        by: { type: Schema.Types.ObjectId, ref: "User" },
        byName: String,
        note: String,
      },
    ],

    /** The screen's key for this pass: the same form sent twice creates one pass, not two. */
    requestKey: String,

    status: docStatusField("DRAFT"),
    approval: approvalStateField(),

    /**
     * The store's release, which now sits between submission and approval.
     *
     * Sales can raise a pass for material it does not hold and cannot see, so
     * approving one before the store has looked in the racks would authorise
     * material nobody has confirmed is there. The store releases first — picks
     * it, stages it, says what is actually available — and only then does the
     * approver have something real to sign.
     *
     * Deliberately a field rather than a document status. `status` carries the
     * approval lifecycle that documentFlow.js writes for every module, and
     * threading a new state through that shared machine to serve one document
     * would make every other module's flow harder to read. This records a fact
     * about the material; the status records where the paperwork is. Stock
     * still moves at POST and nowhere else — releasing stages material, it does
     * not issue it.
     */
    release: {
      status: {
        type: String,
        enum: ["NOT_RELEASED", "RELEASED"],
        default: "NOT_RELEASED",
        index: true,
      },
      by: { type: Schema.Types.ObjectId, ref: "User" },
      at: Date,
      note: String,
    },

    postedAt: Date,
    postedBy: { type: Schema.Types.ObjectId, ref: "User" },
    attachments: attachmentRef(),
    remarks: String,
  }),
);

GatePass.schema.index({ type: 1, returnStatus: 1, expectedReturnDate: 1 });
GatePass.schema.index(
  { createdBy: 1, requestKey: 1 },
  { unique: true, partialFilterExpression: { requestKey: { $type: "string" } }, name: "uniq_gatepass_request" },
);
GatePass.schema.index({ status: 1, date: -1 });

/** Reasons offered per type, so the form never presents SCRAP_SALE on an RGP. */
export const GATE_PASS_REASONS = {
  RGP: [
    "JOB_WORK",
    "REPAIR",
    "CALIBRATION",
    "PLATING",
    "TRIAL",
    "EXHIBITION",
    "LOAN",
    "OTHER",
  ],
  NRGP: [
    "SCRAP_SALE",
    "SAMPLE",
    "FREE_REPLACEMENT",
    "WARRANTY",
    "GIFT",
    "DISPOSAL",
    "OTHER",
  ],
};
