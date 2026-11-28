import mongoose from 'mongoose';
import { makeSchema, model } from './base.js';
import { designWorkFields } from './orderInquiry.js';

const { Schema } = mongoose;
const oid = (ref) => ({ type: Schema.Types.ObjectId, ref });

/**
 * Order lifecycle (order-to-cash) — one per sales order.
 *
 * Most steps of the order-to-cash flow already have a document of their own (quotation, sales
 * order, work order, GRN, inspection, shipment, invoice, receipt), and their state is read from
 * those documents (services/o2c/derive.js). This record holds only what had no home: the control
 * points the plant's flow requires between those documents — commercial review of the customer's
 * PO, clarifications through Sales, the design handover and technical review, costing and margin
 * put to management, the freeze, the handover to production, the production plan and closure —
 * plus the stage history.
 *
 * `enforced` is decided once, when the record is created: an order that was still unconfirmed
 * then follows the new gates; one confirmed earlier keeps running as it was (its tracker is
 * derived, nothing blocks it mid-way).
 */

const actor = {
  by: oid('User'),
  byName: String,
  at: Date,
};

const checkItem = new Schema({
  key: { type: String, required: true },
  label: String,
  result: { type: String, enum: ['OK', 'NOT_OK', 'NA'], required: true },
  remark: String,
}, { _id: false });

const reviewRound = new Schema({
  round: Number,
  checklist: [checkItem],
  outcome: { type: String, enum: ['CLEAR', 'NOT_CLEAR'] },
  remarks: String,
  ...actor,
}, { _id: false });

const review = {
  status: { type: String, enum: ['NOT_STARTED', 'CLARIFICATION', 'CLEARED'], default: 'NOT_STARTED' },
  round: { type: Number, default: 0 },
  checklist: [checkItem],
  outcome: { type: String, enum: ['CLEAR', 'NOT_CLEAR'] },
  remarks: String,
  ...actor,
  rounds: [reviewRound],
};

const clarification = new Schema({
  number: { type: String, required: true },
  type: { type: String, enum: ['COMMERCIAL', 'TECHNICAL'], required: true },
  subject: { type: String, required: true },
  question: { type: String, required: true },
  status: { type: String, enum: ['OPEN', 'SENT', 'ANSWERED', 'CLOSED', 'WITHDRAWN'], default: 'OPEN' },
  raisedBy: oid('User'), raisedByName: String, raisedAt: Date,
  sentBy: oid('User'), sentByName: String, sentAt: Date, sentVia: String, sentNote: String,
  response: String, respondedAt: Date, recordedBy: oid('User'), recordedByName: String,
  /** A revised PO or customer letter filed on the order (BusinessDocument) that answers it. */
  responseDocument: oid('BusinessDocument'),
  closedBy: oid('User'), closedByName: String, closedAt: Date, closeNote: String,
}, { _id: true, timestamps: false });

const handover = {
  note: String,
  ...actor,
  acknowledgedBy: oid('User'), acknowledgedByName: String, acknowledgedAt: Date, acknowledgeNote: String,
};

const costWo = new Schema({
  workOrder: oid('WorkOrder'), number: String, quantity: Number,
  cost: Number, basis: { type: String, enum: ['WO_COST_SHEET', 'ITEM_RATES'] },
  bom: oid('Bom'), bomVersion: Number, designRevision: oid('DesignRevision'), designRevisionNo: String,
}, { _id: false });

const costLine = new Schema({
  salesOrderLine: Schema.Types.ObjectId,
  item: oid('Item'), itemName: String, quantity: Number,
  value: Number, cost: Number, margin: Number, marginPct: Number,
  workOrders: [costWo],
  /** Bought-out or otherwise not made on a work order: a cost stated by costing, with the basis. */
  manualCost: Number, manualNote: String,
}, { _id: false });

const costRound = new Schema({
  round: Number,
  status: { type: String, enum: ['SUBMITTED', 'APPROVED', 'REJECTED', 'SUPERSEDED'], default: 'SUBMITTED' },
  note: String,
  orderValue: Number, totalCost: Number, margin: Number, marginPct: Number, minMarginPct: Number, belowMinimum: Boolean,
  lines: [costLine],
  submittedBy: oid('User'), submittedByName: String, submittedAt: Date,
  decision: { type: String, enum: ['APPROVE', 'REJECT'] },
  decidedBy: oid('User'), decidedByName: String, decidedAt: Date, decisionNote: String,
  /** After a rejection: optimise the cost (back to drawings / BOM / costing) or revise with the customer. */
  nextStep: { type: String, enum: ['COST_OPTIMISATION', 'CUSTOMER_REVISION'] },
  supersededReason: String,
}, { _id: false });

const amendment = new Schema({
  number: String,
  reason: String,
  customerReference: String,
  changes: [{ _id: false, line: String, field: String, before: Schema.Types.Mixed, after: Schema.Types.Mixed }],
  orderValueBefore: Number, orderValueAfter: Number,
  ...actor,
}, { _id: false });

const frozenWo = new Schema({
  workOrder: oid('WorkOrder'), number: String,
  bom: oid('Bom'), bomVersion: Number, designRevision: oid('DesignRevision'), designRevisionNo: String,
}, { _id: false });

const plannedWo = new Schema({
  workOrder: oid('WorkOrder'), number: String,
  plannedStart: Date, plannedEnd: Date, sequence: Number,
  workCenter: oid('WorkCenter'), note: String,
}, { _id: false });

const historyEvent = new Schema({
  code: String, event: String, note: String,
  ...actor,
}, { _id: false });

export const OrderLifecycle = model('OrderLifecycle', makeSchema({
  salesOrder: { ...oid('SalesOrder'), required: true, unique: true, index: true },
  soNumber: String,
  customer: oid('Customer'),
  enforced: { type: Boolean, default: true, index: true },
  enrolment: { type: String, enum: ['NEW_ORDER', 'CONFIRMED_BEFORE_GO_LIVE'], default: 'NEW_ORDER' },

  commercialReview: review,
  technicalReview: review,
  clarifications: [clarification],
  /* The order goes to Design with its documents: what was on file (and its customer approval) at the handover. */
  designHandover: {
    ...handover,
    documents: [{
      _id: false,
      doc: oid('BusinessDocument'), docType: String, title: String, version: Number, reference: String,
      approvalStatus: { type: String, enum: ['REVIEWING', 'APPROVED', 'NOT_APPROVED'] },
    }],
  },

  costing: {
    status: { type: String, enum: ['NOT_SUBMITTED', 'SUBMITTED', 'APPROVED', 'REJECTED'], default: 'NOT_SUBMITTED', index: true },
    rounds: [costRound],
  },
  amendments: [amendment],

  freeze: {
    ...actor,
    workOrders: [frozenWo],
    reopened: [{ _id: false, reason: String, ...actor }],
  },
  productionHandover: handover,
  planning: {
    status: { type: String, enum: ['NOT_PLANNED', 'PLANNED'], default: 'NOT_PLANNED' },
    ...actor,
    workOrders: [plannedWo],
  },
  closure: {
    status: { type: String, enum: ['OPEN', 'CLOSED', 'SHORT_CLOSED'], default: 'OPEN', index: true },
    reason: String,
    checks: Schema.Types.Mixed,
    ...actor,
  },

  /*
   * Who in Design works the order (the Design Head allocates an engineer, with a due date) and the
   * drawings / GTP put to the customer through Sales, round by round, until approved. Decided once,
   * when the record is created: `customerApprovalRequired` (O2C policy) holds the freeze until the
   * customer approved — or the Design Head recorded why no approval is needed. Orders enrolled
   * earlier carry no requirement and run as before.
   */
  designWork: {
    ...designWorkFields,
    customerApprovalRequired: { type: Boolean, default: false },
    fromInquiry: { inquiry: oid('OrderInquiry'), number: String, approvedRound: Number },
    /** Customer-approved drawings released to a work order's drawing revision (no second upload). */
    drawingReleases: [{ _id: false, workOrder: oid('WorkOrder'), workOrderNumber: String, revision: oid('DesignRevision'), revisionNo: String, docs: [oid('BusinessDocument')], by: oid('User'), byName: String, at: Date }],
  },
  /* Management / administrator sent the order straight to Production (Design unavailable). */
  directForward: { at: Date, by: oid('User'), byName: String, reason: String, documents: Number },

  /** The stage the order is at, kept for the board (refreshed whenever the tracker is derived). */
  current: { code: String, name: String, department: String, since: Date, refreshedAt: Date },
  history: [historyEvent],

  /* ---- Automation (services/orderAutomation.js, round 110) ----
     The step the order waits on and the reminders sent for it — claimed with one conditional
     update so two servers never send the same one. */
  stepReminder: { code: String, key: String, count: Number, lastAt: Date, nextAt: Date },
  /* Whose the current step is (step and desk) and since when: one step can change hands — final
     inspection done, the same step waits on Sales' release — and the new desk's clock starts then. */
  stepOwner: { key: String, since: Date },
  /* The last "ready for dispatch" hand-off sent: to whom (RELEASE = Sales, SHIP = Dispatch) and
     how much had been released to FG then — a new notice only when that changes. */
  readyNotice: { kind: String, released: Number, qty: Number, at: Date },
  /* Everything done automatically for the order: reminders, hand-overs, hand-off notices. */
  automationLog: [{
    _id: false, at: Date, kind: { type: String, enum: ['REMINDER', 'HANDOVER', 'NOTICE'] }, code: String, text: String,
    desk: String, recipients: Number, escalated: Boolean, manual: Boolean, byName: String,
  }],
}));

/**
 * Company switches for the order-to-cash gates (Setup › Order workflow). Each defaults to the
 * flow as drawn; switching one off is logged with a reason.
 */
export const O2cPolicy = model('O2cPolicy', makeSchema({
  key: { type: String, default: 'DEFAULT', unique: true },
  commercialReviewToConfirm: { type: Boolean, default: true },
  designHandoverOnConfirm: { type: Boolean, default: true },
  technicalReviewBeforeCosting: { type: Boolean, default: true },
  /** Each work order's cost sheet finalised by costing; off = the BOM at item rates is accepted as the estimate. */
  finalCostSheetRequired: { type: Boolean, default: true },
  managementApprovalBeforeRelease: { type: Boolean, default: true },
  planBeforeProduction: { type: Boolean, default: true },
  stageInspectionRequired: { type: Boolean, default: true },
  dispatchControlsRequired: { type: Boolean, default: true },
  /** Drawings / GTP approved by the customer (through Sales) before the order's engineering is frozen. */
  customerApprovalBeforeFreeze: { type: Boolean, default: true },
  /** A design engineer's desk shows the work the Design Head assigned to them (heads see everything). */
  engineersSeeAssignedOnly: { type: Boolean, default: true },
  /** Shown on the costing round and to management; the approval itself is always a person's decision. */
  minMarginPct: { type: Number, default: 10 },
  note: String,
  updatedByName: String,
}));

export default OrderLifecycle;
