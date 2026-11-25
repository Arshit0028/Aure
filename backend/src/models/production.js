import mongoose from "mongoose";
import {
  makeSchema,
  model,
  attachmentRef,
  docStatusField,
  approvalStateField,
  money,
  DOC_STATUS,
} from "./base.js";

const { Schema } = mongoose;

export const Machine = model(
  "Machine",
  makeSchema({
    code: { type: String, required: true, unique: true, uppercase: true },
    name: { type: String, required: true },
    workCenter: { type: Schema.Types.ObjectId, ref: "WorkCenter" },
    plant: { type: Schema.Types.ObjectId, ref: "Plant" },
    manufacturer: String,
    model: String,
    serialNo: String,
    installedOn: Date,
    status: {
      type: String,
      enum: ["RUNNING", "IDLE", "BREAKDOWN", "MAINTENANCE", "OFFLINE"],
      default: "IDLE",
      index: true,
    },
    capacityPerHour: Number,
    hourlyRate: money(0),
    lastMaintenanceAt: Date,
    nextMaintenanceAt: Date,
    attachments: attachmentRef(),
  }),
);

export const Shift = model(
  "Shift",
  makeSchema({
    code: { type: String, required: true, unique: true, uppercase: true },
    name: String,
    startTime: String,
    endTime: String,
    breakMinutes: { type: Number, default: 30 },
  }),
);

const bomComponent = new Schema(
  {
    item: { type: Schema.Types.ObjectId, ref: "Item", required: true },
    quantity: { type: Number, required: true, min: 0 },
    uom: { type: Schema.Types.ObjectId, ref: "Uom" },
    scrapPct: { type: Number, default: 0 },
    alternatives: [{ type: Schema.Types.ObjectId, ref: "Item" }],
    operationSeq: Number,
    isCritical: { type: Boolean, default: false },
    remarks: String,
    /* The BOM's own price for this line, ₹ per the item's stock unit — read from the BOM sheet
       or typed by Design. The BOM is costed at it; a line without one takes the item's rate
       (services/costing.js). Not part of the recipe: the fingerprint ignores it. */
    rate: { type: Number, min: 0 },
  },
  { _id: false },
);

/* Other charges on a BOM, as Design / costing state them (the work-order cost sheet's heads). */
const bomCostHead = new Schema(
  {
    key: { type: String, required: true },
    label: String,
    basis: { type: String, enum: ["AMOUNT", "PCT_OF_MATERIAL", "PCT_OF_WORKS_COST"], default: "AMOUNT" },
    value: { type: Number, default: 0, min: 0 },
    note: { type: String, maxlength: 300 },
    by: { type: Schema.Types.ObjectId, ref: "User" },
    byName: String,
    at: Date,
  },
  { _id: false },
);

const bomOperation = new Schema(
  {
    seq: { type: Number, required: true },
    name: { type: String, required: true },
    workCenter: { type: Schema.Types.ObjectId, ref: "WorkCenter" },
    machine: { type: Schema.Types.ObjectId, ref: "Machine" },
    setupMinutes: { type: Number, default: 0 },
    runMinutesPerUnit: { type: Number, default: 0 },
    costPerHour: { type: Number, default: 0 },
    inspectionRequired: { type: Boolean, default: false },
    instructions: String,
  },
  { _id: false },
);

export const Bom = model(
  "Bom",
  makeSchema({
    /* Register number of the product's BOM family (BOM/NEMR001/0001); versions keep it. */
    number: { type: String, index: true },
    /* Sorted component · quantity · scrap hash — an identical BOM is reused, not duplicated. */
    fingerprint: { type: String, index: true },

    /* ------------------------- Revision control -------------------------- *
     * An approved BOM is never edited; it is superseded. These fields are the
     * chain that makes the history readable — which revision replaced which,
     * why, and who signed it off. Without `changeReason` a revision list is
     * "v4, v5, v6" and nobody can audit it; without `supersedes` the rows are
     * a set that happens to share an item rather than a sequence.
     * -------------------------------------------------------------------- */
    supersedes: { type: Schema.Types.ObjectId, ref: "Bom" },
    supersedesVersion: Number,
    supersededBy: { type: Schema.Types.ObjectId, ref: "Bom" },
    supersededAt: Date,
    changeReason: String,
    /** The spreadsheet this BOM was extracted from, so "from what" is answerable. */
    sourceFile: { type: Schema.Types.ObjectId, ref: "FileAsset" },
    activatedBy: { type: Schema.Types.ObjectId, ref: "User" },
    activatedAt: Date,
    code: { type: String, required: true },
    item: {
      type: Schema.Types.ObjectId,
      ref: "Item",
      required: true,
      index: true,
    },
    version: { type: Number, default: 1 },
    kind: {
      type: String,
      enum: ["ENGINEERING", "MANUFACTURING"],
      default: "MANUFACTURING",
    },
    quantity: { type: Number, default: 1 },
    uom: { type: Schema.Types.ObjectId, ref: "Uom" },
    components: { type: [bomComponent], default: [] },
    operations: { type: [bomOperation], default: [] },
    isDefault: { type: Boolean, default: false },
    effectiveFrom: Date,
    /* OBSOLETE: superseded by an activated revision (services/bomRevision.js activateRevision).
       Work orders already on it stay on it — their revision is locked. */
    status: { type: String, enum: [...DOC_STATUS, "OBSOLETE"], default: "DRAFT", index: true },
    approval: approvalStateField(),
    estimatedMaterialCost: money(0),
    estimatedOperationCost: money(0),
    /* Per unit made; set from the BOM page by Design or costing, on any version that is not retired. */
    costHeads: { type: [bomCostHead], default: [] },
    /*
     * Where this BOM came from, for recognising it in the list: the customer
     * (name and code) and sales order of the order it was uploaded for, and the
     * work orders waiting for it to be approved.
     */
    customer: { type: Schema.Types.ObjectId, ref: "Customer", index: true },
    customerName: String,
    customerCode: String,
    salesOrder: { type: Schema.Types.ObjectId, ref: "SalesOrder" },
    salesOrderNumber: String,
    /* Set only on a BOM made or revised for one order (its order package). A library BOM that
       several orders use carries none: the packages that use it list it instead. */
    orderPackage: { type: Schema.Types.ObjectId, ref: "OrderPackage", index: true },
    packageRef: { type: String, index: true },
    forWorkOrders: [{ type: Schema.Types.ObjectId, ref: "WorkOrder" }],
    importSource: String,
    attachments: attachmentRef(),
    notes: String,
  }),
);
Bom.schema.index({ item: 1, version: 1 }, { unique: true });

/* -------------------------------------------------------------------------- *
 * Work order
 *
 * The work order is the spine of the order → production → store → purchase
 * chain. Everything the shop floor, the warehouse and the buyer need to agree
 * on hangs off this one document, so the links are declared here rather than
 * bolted on at runtime.
 *
 * Two status fields, deliberately:
 *
 *   status         the approval lifecycle (DRAFT → PENDING_APPROVAL → APPROVED
 *                  → RELEASED → …). Written only by the approval engine and the
 *                  release gate.
 *   productionStage where the paperwork has got to in the cross-department
 *                  handoff. A work order can be APPROVED and still be sitting
 *                  in ENGINEERING because nobody has attached the drawing yet.
 *
 * Collapsing them into one enum was tried and produces a status list nobody can
 * reason about: "is APPROVED before or after MATERIAL_SHORTAGE?" has no answer,
 * because they measure different things.
 * -------------------------------------------------------------------------- */

export const PRODUCTION_STAGES = [
  "ORDER_RECEIVED", // raised from a confirmed sales order, nothing attached yet
  "ENGINEERING", // production is attaching the BOM and the approved drawing
  "READY_FOR_PRODUCTION", // BOM + approved design both attached
  "MATERIAL_CHECK", // moved to production; store is checking the BOM against stock
  "MATERIAL_SHORTAGE", // store found a shortfall — a requisition is due or open
  "MATERIAL_READY", // everything the BOM asks for is free in the warehouse
  "IN_PRODUCTION", // released to the floor, material reserved
  "COMPLETED", // the floor has finished building it
  /*
   * COMPLETED used to be terminal, which made the work order disappear from
   * everyone's screen at exactly the point four more departments still had
   * something to do with it. These are where it goes next.
   *
   * INSPECTION and INVOICING are stages of the work order, not of the goods —
   * the goods are in quarantine and then the finished goods store, tracked
   * separately, because "where is the paperwork" and "where is the transformer"
   * are different questions and conflating them is how an ERP ends up claiming
   * stock it has already shipped.
   */
  "INSPECTION", // with quality, awaiting final inspection
  "QC_PASSED", // inspection accepted it; released into finished goods
  "INVOICING", // with accounts, awaiting an invoice against it
  "CLOSED", // invoiced and dispatched — nothing further owed
  "CANCELLED",
];

const workOrderSchema = makeSchema({
    number: { type: String, unique: true, required: true },
    item: {
      type: Schema.Types.ObjectId,
      ref: "Item",
      required: true,
      index: true,
    },
    bom: { type: Schema.Types.ObjectId, ref: "Bom" },
    bomVersion: Number,
    /* A BOM / drawing uploaded for this work order and sent for approval; attached automatically once approved. */
    pendingBom: { type: Schema.Types.ObjectId, ref: "Bom" },
    pendingDesignRevision: { type: Schema.Types.ObjectId, ref: "DesignRevision" },
    salesOrder: { type: Schema.Types.ObjectId, ref: "SalesOrder", index: true },
    /** The specific order line this work order was opened against. */
    salesOrderLine: { type: Schema.Types.ObjectId, index: true },
    salesOrderNumber: String,
    /* The order package (models/orderPackage.js) — the BOM & Design package and WO package of the
       sales-order line this work order builds, under one reference (PKG/2026/00031-1). */
    orderPackage: { type: Schema.Types.ObjectId, ref: "OrderPackage", index: true },
    packageRef: { type: String, index: true },
    customer: { type: Schema.Types.ObjectId, ref: "Customer", index: true },
    customerPoNumber: String,
    /** The production handoff that made this order visible to the shop floor. */
    handoff: { type: Schema.Types.ObjectId, ref: "Handoff", index: true },
    job: { type: Schema.Types.ObjectId, ref: "Job", index: true },
    quantity: { type: Number, required: true, min: 0 },
    producedQty: { type: Number, default: 0 },
    scrapQty: { type: Number, default: 0 },
    reworkQty: { type: Number, default: 0 },
    priority: {
      type: String,
      enum: ["LOW", "NORMAL", "HIGH", "URGENT"],
      default: "NORMAL",
      index: true,
    },
    requiredBy: Date,
    plannedStart: Date,
    plannedEnd: Date,
    /* Set by the order's production plan (services/o2c/lifecycle.js — planning & scheduling). */
    planSequence: Number,
    planWorkCenter: { type: Schema.Types.ObjectId, ref: "WorkCenter" },
    plannedAt: Date,
    plannedBy: { type: Schema.Types.ObjectId, ref: "User" },
    actualStart: Date,
    actualEnd: Date,
    warehouseSource: { type: Schema.Types.ObjectId, ref: "Warehouse" },
    warehouseTarget: { type: Schema.Types.ObjectId, ref: "Warehouse" },
    wipWarehouse: { type: Schema.Types.ObjectId, ref: "Warehouse" },
    components: [
      {
        item: { type: Schema.Types.ObjectId, ref: "Item" },
        uom: { type: Schema.Types.ObjectId, ref: "Uom" },
        requiredQty: Number,
        /* issued: everything that ever went out (the audit figure, never reduced) · returned: came back to the store ·
           wasted: lost on the floor, recorded with a reason (services/woMaterialCost.js) · consumed = issued − returned − wasted. */
        issuedQty: { type: Number, default: 0 },
        consumedQty: { type: Number, default: 0 },
        returnedQty: { type: Number, default: 0 },
        wastedQty: { type: Number, default: 0 },
        /** Filled by the store's material check — a snapshot, not a live figure. */
        availableQty: { type: Number, default: 0 },
        shortageQty: { type: Number, default: 0 },
        orderedQty: { type: Number, default: 0 },
        scrapPct: Number,
        isCritical: { type: Boolean, default: false },
        /*
         * How requiredQty was worked out (services/bomRequirement.js), kept with
         * the line so it can be shown and re-checked without the BOM having to
         * stay the same: the BOM line it came from, its quantity and unit, the
         * per-unit figure, scrap, the unit conversion and the rounding up.
         * Absent on lines exploded before the exact engine (basis unset).
         */
        bomLine: Number,
        bomQty: Number,
        bomOutputQty: Number,
        bomUom: { type: Schema.Types.ObjectId, ref: "Uom" },
        perUnitQty: Number,
        netQty: Number,
        scrapQty: Number,
        grossQty: Number,
        uomFactor: Number,
        /** SAME / UNIT (related units) / ITEM (the item's own conversion). */
        uomVia: String,
        roundingQty: Number,
        basis: String,
      },
    ],
    operations: [
      {
        seq: Number,
        name: String,
        workCenter: { type: Schema.Types.ObjectId, ref: "WorkCenter" },
        machine: { type: Schema.Types.ObjectId, ref: "Machine" },
        plannedMinutes: Number,
        actualMinutes: { type: Number, default: 0 },
        status: {
          type: String,
          enum: ["PENDING", "IN_PROGRESS", "DONE", "SKIPPED"],
          default: "PENDING",
        },
        completedQty: { type: Number, default: 0 },
        operator: { type: Schema.Types.ObjectId, ref: "User" },
        startedAt: Date,
        completedAt: Date,
        inspectionRequired: Boolean,
        remarks: String,
      },
    ],

    /* ------------------------------ Engineering ----------------------------- */

    designPackage: { type: Schema.Types.ObjectId, ref: "DesignPackage" },
    designRevision: { type: Schema.Types.ObjectId, ref: "DesignRevision" },
    designRevisionNo: String,
    designApprovalRequired: { type: Boolean, default: true },
    /** Drawings and specifications carried onto the work order itself. */
    drawings: attachmentRef(),
    engineeringStatus: {
      type: String,
      enum: ["PENDING", "IN_PROGRESS", "READY"],
      default: "PENDING",
      index: true,
    },
    bomAttachedAt: Date,
    bomAttachedBy: { type: Schema.Types.ObjectId, ref: "User" },
    /* Written by an approved per-order BOM change (services/bomEngineering.js decideWoBom). */
    bomCustomised: Boolean,
    bomChangedAt: Date,
    bomChangeCount: Number,
    designAttachedAt: Date,
    designAttachedBy: { type: Schema.Types.ObjectId, ref: "User" },

    /* --------------------- Approval, per work order ---------------------- *
     * A design revision is approved once, globally. Whether *this* work order
     * is cleared to start is a different question: WO-1 may legitimately be
     * running on rev B while WO-2 waits for rev C, and a package-level flag
     * cannot express that.
     *
     * `designApprovedRevisionNo` is what makes the difference visible. If the
     * work order later points at a newer revision than the one it was cleared
     * against, that is not an error — it is a drawing that moved on, and
     * somebody should re-approve before the floor builds to it.
     * -------------------------------------------------------------------- */
    bomApprovedAt: Date,
    bomApprovedBy: { type: Schema.Types.ObjectId, ref: "User" },
    bomApprovalComments: String,
    designApprovedAt: Date,
    designApprovedBy: { type: Schema.Types.ObjectId, ref: "User" },
    designApprovedRevisionNo: String,
    releasedToProductionAt: Date,
    releasedToProductionBy: { type: Schema.Types.ObjectId, ref: "User" },
    /* The last reconciliation of the material requirement against the locked BOM revision
       (services/woMaterialPlan.js). Move to production refuses while it has blockers. */
    requirementCheck: {
      ok: Boolean,
      at: Date,
      by: { type: Schema.Types.ObjectId, ref: "User" },
      basis: String,
      bomVersion: Number,
      lines: Number,
      blockers: [String],
      notes: [String],
    },
    releaseNotes: String,

    /* ------------------- Downstream handoffs ----------------------------- *
     * Completed is not the end of the work order's life — it is the point at
     * which it becomes somebody else's problem. These record where it went.
     * -------------------------------------------------------------------- */
    completionNotes: String,
    sentToInspectionAt: Date,
    qcApprovedAt: Date,
    qcApprovedBy: { type: Schema.Types.ObjectId, ref: "User" },
    sentToAccountsAt: Date,
    invoice: { type: Schema.Types.ObjectId, ref: "SalesInvoice" },
    invoiceNumber: String,
    invoicedAt: Date,
    /** Quantity of this work order's output on posted shipments (services/soDispatch.js). */
    dispatchedQty: { type: Number, default: 0 },

    /* -------------------------- Cross-desk workflow ------------------------- */

    productionStage: {
      type: String,
      enum: PRODUCTION_STAGES,
      default: "ORDER_RECEIVED",
      index: true,
    },
    movedToProductionAt: Date,
    movedToProductionBy: { type: Schema.Types.ObjectId, ref: "User" },
    materialStatus: {
      type: String,
      enum: ["NOT_CHECKED", "SHORTAGE", "PARTIAL", "AVAILABLE", "ISSUED"],
      default: "NOT_CHECKED",
      index: true,
    },
    materialCheckedAt: Date,
    materialCheckedBy: { type: Schema.Types.ObjectId, ref: "User" },
    /** Purchase requisitions raised by the store against this work order. */
    materialRequests: [{ type: Schema.Types.ObjectId, ref: "MaterialRequest" }],

    /* ------------------------- Finished goods release ---------------------- *
     * Output posts into quarantine, not into the finished goods store. Final
     * inspection is what releases it. These three record how much of this work
     * order's output has actually made that crossing, so a partial release —
     * forty accepted, thirty released, ten still being decided — is expressible
     * rather than being a flag that is either on or off.
     * ---------------------------------------------------------------------- */
    releasedToFgQty: { type: Number, default: 0 },
    lastFgReleaseAt: Date,
    lastFgReleaseBy: { type: Schema.Types.ObjectId, ref: "User" },
    stageHistory: [
      {
        from: String,
        to: String,
        at: { type: Date, default: Date.now },
        by: { type: Schema.Types.ObjectId, ref: "User" },
        note: String,
      },
    ],

    /*
     * Widened for the work order only.
     *
     * DOC_STATUS is shared by every document in the system and has no
     * IN_PROGRESS — nothing else needs one. A work order does: it spends most
     * of its life on the floor, and before this the badge had to choose
     * between RELEASED, which is where it was before it started, and
     * COMPLETED, which is where it goes after. It showed RELEASED, so a work
     * order being built looked identical to one waiting to be.
     */
    status: {
      type: String,
      enum: [...DOC_STATUS, "IN_PROGRESS"],
      default: "DRAFT",
      index: true,
    },
    approval: approvalStateField(),
    releasedAt: Date,
    releasedBy: { type: Schema.Types.ObjectId, ref: "User" },
    materialCost: money(0),
    operationCost: money(0),
    totalCost: money(0),
    /*
     * What production postings have put into finished-goods stock so far. Output is valued at the cost not yet
     * absorbed, shared over the units still to come, so the order's cost goes into stock once and only once.
     * Unset on work orders posted before it was kept — worked out from their ledger at the next posting.
     */
    fgValueAbsorbed: Number,
    /* Material lost on the floor: a reason each, valued at what the work order was charged for it. */
    wastage: [{
      component: { type: Schema.Types.ObjectId },
      item: { type: Schema.Types.ObjectId, ref: "Item" },
      quantity: Number,
      unitCost: Number,
      value: Number,
      reason: String,
      by: { type: Schema.Types.ObjectId, ref: "User" },
      byName: String,
      at: Date,
    }],
    attachments: attachmentRef(),
    remarks: String,
    /*
     * The BOM versions and drawing revisions this work order has been on, in order — written
     * by the save hook below and by services/engineeringApproval.js. A work order that moved
     * from v1 to v2 is still found under v1 ("where used"), with when and why it moved.
     */
    engineeringHistory: [{
      _id: false,
      kind: { type: String, enum: ["BOM", "DESIGN"] },
      ref: { type: Schema.Types.ObjectId },
      label: String,
      at: Date,
      by: { type: Schema.Types.ObjectId, ref: "User" },
      reason: String,
    }],
    /*
     * Drawings and BOM frozen for the sales order once management approved its costing and margin
     * (services/o2c). While set, the BOM and drawing of this work order do not change — not by
     * hand and not by a newer approval — until the order's engineering is reopened with a reason.
     */
    engineeringFrozen: {
      at: Date,
      by: { type: Schema.Types.ObjectId, ref: "User" },
      byName: String,
      bomVersion: Number,
      designRevisionNo: String,
    },
    /* A newer drawing was approved while this order was already in production: it stays on its
       own revision until someone moves it on purpose (services/engineeringApproval.js). */
    designUpdateAvailable: {
      revision: { type: Schema.Types.ObjectId, ref: "DesignRevision" },
      revisionNo: String,
      at: Date,
    },
  });

/*
 * Every change of BOM or drawing is kept on the work order, whichever path made it. Appended
 * with $push after the save (in the same session), never by rewriting the array — many paths
 * load a work order with a few fields selected, and setting the array there would replace the
 * history with one entry.
 */
workOrderSchema.pre("save", function noteEngineering() {
  const by = this.updatedBy || this.createdBy;
  const entries = [];
  if (this.bom && (this.isNew || this.isModified("bom") || this.isModified("bomVersion"))) {
    entries.push({ kind: "BOM", ref: this.bom, label: this.bomVersion != null ? `v${this.bomVersion}` : undefined, at: new Date(), by });
  }
  if (this.designRevision && (this.isNew || this.isModified("designRevision"))) {
    entries.push({ kind: "DESIGN", ref: this.designRevision, label: this.designRevisionNo || undefined, at: new Date(), by });
  }
  this.$locals.engineering = entries;
});
workOrderSchema.post("save", async function recordEngineering(doc) {
  const entries = doc.$locals?.engineering || [];
  if (!entries.length) return;
  doc.$locals.engineering = [];
  const session = doc.$session?.() || null;
  await doc.constructor.updateOne({ _id: doc._id }, { $push: { engineeringHistory: { $each: entries } } }, { session, skipPlantScope: true });
});

export const WorkOrder = model("WorkOrder", workOrderSchema);

WorkOrder.schema.index({ productionStage: 1, priority: -1, requiredBy: 1 });
WorkOrder.schema.index({ salesOrder: 1, salesOrderLine: 1 });
/* "Where used": work orders by the BOM / drawing they are on. */
WorkOrder.schema.index({ bom: 1 });
WorkOrder.schema.index({ designRevision: 1 });

/* A posting records the BOM version and drawing its work order was on at that moment. */
async function stampRevision() {
  if (!this.isNew || !this.workOrder || this.bomVersion != null) return;
  const wo = await mongoose.model("WorkOrder").findById(this.workOrder)
    .select("bom bomVersion designRevision designRevisionNo").setOptions({ skipPlantScope: true }).lean();
  if (!wo) return;
  this.bom = wo.bom;
  this.bomVersion = wo.bomVersion;
  this.designRevision = wo.designRevision;
  this.designRevisionNo = wo.designRevisionNo;
}
const revisionStamp = {
  bom: { type: Schema.Types.ObjectId, ref: "Bom", index: true },
  bomVersion: Number,
  designRevision: { type: Schema.Types.ObjectId, ref: "DesignRevision", index: true },
  designRevisionNo: String,
};

const materialIssueSchema = makeSchema({
    ...revisionStamp,
    number: { type: String, unique: true, required: true },
    workOrder: {
      type: Schema.Types.ObjectId,
      ref: "WorkOrder",
      required: true,
      index: true,
    },
    direction: { type: String, enum: ["ISSUE", "RETURN"], default: "ISSUE" },
    date: { type: Date, default: Date.now },
    warehouse: {
      type: Schema.Types.ObjectId,
      ref: "Warehouse",
      required: true,
    },
    lines: [
      {
        item: { type: Schema.Types.ObjectId, ref: "Item" },
        /** The work order's component line this moved against (an item can be on a BOM twice). */
        component: { type: Schema.Types.ObjectId },
        uom: { type: Schema.Types.ObjectId, ref: "Uom" },
        quantity: Number,
        /* The batch issued (or returned to). When FIFO drew from several, all of them, oldest first. */
        batchNo: String,
        batchesUsed: [{ _id: false, batchNo: String, quantity: Number, unitCost: Number }],
        unitCost: Number,
        remarks: String,
      },
    ],
    overrideReason: String,
    status: docStatusField("DRAFT"),
    postedAt: Date,
    postedBy: { type: Schema.Types.ObjectId, ref: "User" },
    attachments: attachmentRef(),
  });
materialIssueSchema.pre("save", stampRevision);
export const MaterialIssue = model("MaterialIssue", materialIssueSchema);

const productionEntrySchema = makeSchema({
    ...revisionStamp,
    number: { type: String, unique: true, required: true },
    workOrder: {
      type: Schema.Types.ObjectId,
      ref: "WorkOrder",
      required: true,
      index: true,
    },
    operationSeq: Number,
    date: { type: Date, default: Date.now },
    shift: { type: Schema.Types.ObjectId, ref: "Shift" },
    machine: { type: Schema.Types.ObjectId, ref: "Machine" },
    operator: { type: Schema.Types.ObjectId, ref: "User" },
    okQty: { type: Number, default: 0 },
    scrapQty: { type: Number, default: 0 },
    reworkQty: { type: Number, default: 0 },
    /* Set at posting, from the masters — never sent by the caller: run time × the machine's (else work centre's) hourly rate,
       and the value this entry put into finished goods. */
    runRate: Number,
    runRateSource: String,
    runCost: Number,
    outputValue: Number,
    downtimeMinutes: { type: Number, default: 0 },
    downtimeReason: String,
    runMinutes: { type: Number, default: 0 },
    batchNo: String,
    targetWarehouse: { type: Schema.Types.ObjectId, ref: "Warehouse" },
    isFinalOperation: { type: Boolean, default: false },
    status: docStatusField("DRAFT"),
    postedAt: Date,
    operatorComments: String,
    attachments: attachmentRef(),
  });
productionEntrySchema.pre("save", stampRevision);
export const ProductionEntry = model("ProductionEntry", productionEntrySchema);

export const JobCard = model(
  "JobCard",
  makeSchema({
    number: { type: String, unique: true, required: true },
    workOrder: {
      type: Schema.Types.ObjectId,
      ref: "WorkOrder",
      required: true,
      index: true,
    },
    operationSeq: Number,
    operator: { type: Schema.Types.ObjectId, ref: "User" },
    machine: { type: Schema.Types.ObjectId, ref: "Machine" },
    shift: { type: Schema.Types.ObjectId, ref: "Shift" },
    plannedQty: Number,
    completedQty: { type: Number, default: 0 },
    startedAt: Date,
    endedAt: Date,
    status: {
      type: String,
      enum: ["OPEN", "IN_PROGRESS", "COMPLETED", "CANCELLED"],
      default: "OPEN",
    },
    comments: [
      {
        by: { type: Schema.Types.ObjectId, ref: "User" },
        at: Date,
        text: String,
      },
    ],
  }),
);

export const DowntimeReason = model(
  "DowntimeReason",
  makeSchema({
    code: { type: String, required: true, unique: true, uppercase: true },
    label: String,
    category: {
      type: String,
      enum: ["MACHINE", "MATERIAL", "MANPOWER", "METHOD", "QUALITY", "OTHER"],
      default: "OTHER",
    },
  }),
);
