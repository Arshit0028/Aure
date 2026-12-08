import mongoose from 'mongoose';
import { makeSchema, model } from './base.js';

const { Schema } = mongoose;
const oid = (ref) => ({ type: Schema.Types.ObjectId, ref });

/**
 * Order inquiry (pre-sales) — the customer's requirement taken to Design before there is an order.
 *
 *   DRAFT ─▶ WITH_DESIGN ─▶ IN_DESIGN ─▶ CUSTOMER_REVIEW ─▶ APPROVED ─▶ CONVERTED (a sales order)
 *                │              ▲              │
 *                │              └── REVISION ◀─┘ (customer asked for changes)
 *                └──────────────────────────────────────▶ LOST · CANCELLED
 *
 * Sales writes the requirement, specification and attachments (BusinessDocument, entity
 * OrderInquiry) and sends it to Design. The Design Head assigns an engineer (designWork); the
 * engineer prepares drawings, GTP and the BOM per line, has each line costed (CostingRequest,
 * Design's costing desk — Sales sees the approved price only) and sends the drawings to Sales for
 * the customer's approval, revising until approved. Sales then converts it into one sales order:
 * lines, approved prices and costing references, documents (same stored files, approval kept), the
 * BOM per line and the design history travel; nothing is typed again. One inquiry, one order.
 *
 * Plant-owned and division-owned (tenancy plugins); owned by its salesperson (record visibility).
 */

const lineSchema = new Schema({
  /** A Product Master product once known (Design may set it); a description until then. */
  product: oid('Item'),
  productCode: String,
  description: { type: String, required: true, trim: true, maxlength: 300 },
  quantity: { type: Number, required: true, min: 0.001 },
  uom: { type: String, trim: true, maxlength: 20, default: 'NOS' },
  specification: { type: String, trim: true, maxlength: 4000 },
  /* Design's output per line */
  bom: oid('Bom'),
  bomCode: String,
  bomVersion: Number,
  /** Bought out / no BOM: Design says so, with a reason, instead of leaving it blank. */
  noBomReason: { type: String, trim: true, maxlength: 300 },
  /* Costing (Design's costing desk). Sales sees the approved price and the floor, never the cost. */
  costingRequest: oid('CostingRequest'),
  costingNumber: String,
  /** The costing request's state as last read (services/orderInquiry.js syncCosting). */
  costingStatus: String,
  /** The BOM the sent costing was built on — a line whose BOM changed since is costed again. */
  costingBom: oid('Bom'),
  approvedPrice: { type: Number, min: 0 },
  minimumPrice: { type: Number, min: 0 },
  costingApprovedAt: Date,
  costingVersion: Number,
}, { _id: true });

const docRef = new Schema({
  doc: oid('BusinessDocument'), docType: String, title: String, version: Number,
  status: { type: String, enum: ['REVIEWING', 'APPROVED', 'NOT_APPROVED', 'ON_HOLD'] }, remark: String,
}, { _id: false });

/** One submission of the drawings / GTP to the customer, through Sales. */
export const approvalRoundSchema = new Schema({
  round: { type: Number, required: true },
  sentBy: oid('User'), sentByName: String, sentAt: Date, note: String,
  documents: [docRef],
  decision: { type: String, enum: ['APPROVED', 'CHANGES_REQUESTED'] },
  /** The customer put the round on hold (not decided yet); a decision can follow. */
  holds: [{ _id: false, comments: String, by: oid('User'), byName: String, at: Date }],
  comments: { type: String, maxlength: 2000 },
  decidedBy: oid('User'), decidedByName: String, decidedAt: Date,
}, { _id: false });

/** Who works on it: the Design Head allocates an engineer (with a due date); history kept. */
export const designWorkFields = {
  receivedAt: Date, receivedBy: oid('User'), receivedByName: String,
  engineer: { ...oid('User'), index: true }, engineerName: String,
  assignedBy: oid('User'), assignedByName: String, assignedAt: Date,
  dueDate: Date, assignmentNote: String,
  startedAt: Date,
  assignments: [{ _id: false, engineer: oid('User'), engineerName: String, by: oid('User'), byName: String, at: Date, dueDate: Date, note: String }],
  /** NONE · SENT (with the customer) · ON_HOLD (customer put it on hold) · CHANGES_REQUESTED · APPROVED — the latest round's state. */
  approvalStatus: { type: String, enum: ['NONE', 'SENT', 'ON_HOLD', 'CHANGES_REQUESTED', 'APPROVED'], default: 'NONE', index: true },
  rounds: [approvalRoundSchema],
  /** The Design Head recorded why the customer need not approve drawings (a standard product). */
  waived: { at: Date, by: oid('User'), byName: String, reason: String },
};

export const INQUIRY_STATUSES = ['DRAFT', 'WITH_DESIGN', 'IN_DESIGN', 'CUSTOMER_REVIEW', 'REVISION', 'APPROVED', 'CONVERTED', 'LOST', 'CANCELLED'];

const inquirySchema = makeSchema({
  number: { type: String, required: true, unique: true, index: true },
  status: { type: String, enum: INQUIRY_STATUSES, default: 'DRAFT', index: true },
  title: { type: String, required: true, trim: true, maxlength: 200 },
  customer: { ...oid('Customer'), index: true },
  customerName: { type: String, trim: true, maxlength: 200 },
  lead: { ...oid('Lead'), index: true },
  contactName: { type: String, trim: true, maxlength: 120 },
  contactPhone: { type: String, trim: true, maxlength: 40 },
  requirements: { type: String, trim: true, maxlength: 6000 },
  specifications: { type: String, trim: true, maxlength: 6000 },
  requiredBy: Date,
  technicalHeader: { rating:String, voltageRatio:String, vectorGroup:String, cooling:String, tapChanger:String, standard:String, losses:String, impedance:String },
  designRequestNumber:String,
  priority: { type: String, enum: ['NORMAL', 'HIGH', 'URGENT'], default: 'NORMAL' },
  /** Product line (shop floor key, services/shopfloors.js): from the lines' products, else chosen by Sales. */
  productLine: { type: String, trim: true, maxlength: 30, index: true },
  owner: { ...oid('User'), index: true },
  ownerName: String,
  lines: { type: [lineSchema], default: [] },

  // Commercial acceptance is independent of technical document approval.
  costingDecisions: [{ _id: false, at: Date, by: oid('User'), byName: String,
    decision: { type: String, enum: ['ACCEPTED', 'REJECTED'] }, note: String, fingerprint: String }],
  documentRequests: [{
    number:String,
    docType: { type: String, enum: ['GTP', 'DRAWING', 'SPECIFICATION', 'DATASHEET', 'OTHER'], required: true },
    description: { type: String, required: true, maxlength: 500 },
    dueDate: { type: Date, required: true },
    status: { type: String, enum: ['REQUESTED', 'SUBMITTED', 'ACCEPTED', 'REVISION_REQUIRED'], default: 'REQUESTED' },
    requestedAt: Date, requestedBy: oid('User'), requestedByName: String,
    reminder: { count: Number, nextAt: Date, lastAt: Date },
    document: oid('BusinessDocument'), documentVersion: Number,
    events: [{ _id: false, at: Date, by: oid('User'), byName: String, action: String, note: String, document: oid('BusinessDocument'), version: Number }],
  }],
  sentToDesignAt: Date, sentToDesignBy: oid('User'), sentToDesignByName: String,
  design: designWorkFields,
  coordinationReminder: { key: String, count: Number, nextAt: Date, lastAt: Date },

  /* Conversion — set once, atomically (services/orderInquiry.js convertToOrder). */
  salesOrder: { ...oid('SalesOrder'), index: true },
  salesOrderNumber: String,
  convertedAt: Date, convertedBy: oid('User'), convertedByName: String,
  converting: Date,

  /* Management / administrator sent it straight to Production (Design unavailable). */
  directForward: {
    at: Date, by: oid('User'), byName: String, reason: String,
  },

  closedReason: String,
  history: [{ _id: false, at: { type: Date, default: Date.now }, by: oid('User'), byName: String, action: String, note: String }],
});
inquirySchema.index({ status: 1, createdAt: -1 });
inquirySchema.index({ 'design.engineer': 1, status: 1 });
inquirySchema.index({ 'documentRequests.status': 1, 'documentRequests.dueDate': 1 });
inquirySchema.index({ status: 1, 'design.dueDate': 1 });

export const OrderInquiry = model('OrderInquiry', inquirySchema);
