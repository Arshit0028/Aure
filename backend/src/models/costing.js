import mongoose from 'mongoose';

/**
 * A costing request: Sales asks what a product will cost and sell for; the
 * costing desk answers with a cost sheet and a price.
 *
 *   SUBMITTED ─▶ IN_PROGRESS ─▶ COSTED ─▶ ACCEPTED (used on a quotation)
 *        │            │            │
 *        └▶ REJECTED  └▶ REJECTED  └▶ REVISION_REQUESTED ─▶ IN_PROGRESS …
 *   CANCELLED (by sales, while not on an order)
 *
 * Every costing the desk prepares is a VERSION; versions are never edited once
 * sent, so "what price did costing give us on 3 October" always has an answer.
 * Quotation and sales-order lines carry `costingRequest` / `costingNumber`
 * (models/sales.js), so a sale traces back to the costing behind its price.
 *
 * Plant-owned: the tenancy plugin scopes it like every other document.
 */

const { Schema } = mongoose;
const oid = (ref) => ({ type: Schema.Types.ObjectId, ref });

export const COSTING_STATUSES = ['SUBMITTED', 'IN_PROGRESS', 'COSTED', 'ACCEPTED', 'REVISION_REQUESTED', 'REJECTED', 'CANCELLED'];
export const COST_HEAD_KEYS = ['material', 'labour', 'manufacturing', 'overhead', 'transport', 'packing', 'testing', 'other'];

const headSchema = new Schema({
  key: { type: String, required: true },
  label: String,
  /** Per unit, in the request's currency. */
  amount: { type: Number, default: 0, min: 0 },
  basis: { type: String, enum: ['AMOUNT', 'PCT_OF_MATERIAL', 'PCT_OF_WORKS_COST'], default: 'AMOUNT' },
  value: Number,
}, { _id: false });

const versionSchema = new Schema({
  version: { type: Number, required: true, min: 1 },
  /** BOM: from the approved BOM · MANUAL: heads typed · SHEET: the panel cost sheet (services/costSheet). */
  basis: { type: String, enum: ['BOM', 'MANUAL', 'SHEET'], default: 'MANUAL' },
  bom: oid('Bom'),
  bomCode: String,
  heads: [headSchema],
  unitCost: { type: Number, required: true, min: 0 },
  /** The price is rounded UP to this step (₹100 in the costing workbook); 0 = to the paisa. */
  roundTo: { type: Number, default: 0, enum: [0, 1, 10, 100, 1000] },
  /** basis SHEET: the cost sheet as saved (normalised by services/costSheet/engine.js) and its totals. */
  sheet: Schema.Types.Mixed,
  sheetSummary: Schema.Types.Mixed,
  /** basis SHEET from an imported workbook: which file and sheet it came from. */
  sheetSource: { fileName: String, sheetName: String, importedAt: Date },
  markupPct: { type: Number, default: 0, min: 0, max: 1000 },
  /** Recommended selling price per unit = cost × (1 + markup). */
  unitPrice: { type: Number, required: true, min: 0 },
  /** Lowest price Sales may quote without going back to costing. */
  minimumPrice: { type: Number, required: true, min: 0 },
  validUntil: Date,
  notes: { type: String, maxlength: 2000 },
  confidenceNote: String,
  preparedBy: oid('User'),
  preparedByName: String,
  preparedAt: Date,
  sent: { type: Boolean, default: false },
  approvedBy: oid('User'),
  approvedByName: String,
  sentAt: Date,
  appliedToProduct: { type: Boolean, default: false },
}, { _id: false });

const historySchema = new Schema({
  at: { type: Date, default: Date.now },
  by: oid('User'),
  byName: String,
  action: String,
  text: { type: String, maxlength: 2000 },
}, { _id: false });

const costingRequestSchema = new Schema({
  number: { type: String, required: true, unique: true },
  plant: { ...oid('Plant'), index: true },
  status: { type: String, enum: COSTING_STATUSES, default: 'SUBMITTED', index: true },
  priority: { type: String, enum: ['NORMAL', 'URGENT'], default: 'NORMAL' },

  /* What is to be costed */
  product: { ...oid('Item'), index: true },
  productCode: String,
  productName: { type: String, required: true, maxlength: 200 },
  specifications: { type: String, maxlength: 4000 },
  quantity: { type: Number, required: true, min: 0.001 },
  uom: { type: String, maxlength: 20 },

  /* For whom */
  customer: { ...oid('Customer'), index: true },
  customerName: String,
  lead: oid('Lead'),
  quotation: oid('Quotation'),
  /** Raised by Design for a line of a pre-sales order inquiry (services/orderInquiry.js). */
  inquiry: { ...oid('OrderInquiry'), index: true },
  inquiryLine: Schema.Types.ObjectId,
  targetPrice: { type: Number, min: 0 },
  requiredBy: Date,
  notes: { type: String, maxlength: 2000 },

  requestedBy: oid('User'),
  requestedByName: String,
  assignedTo: oid('User'),
  assignedToName: String,
  assignedAt: Date,

  versions: [versionSchema],
  sentVersion: Number,
  sentAt: Date,
  acceptedAt: Date,
  closedReason: String,
  history: [historySchema],
}, { timestamps: true, collection: 'costing_requests' });

costingRequestSchema.index({ status: 1, createdAt: -1 });
costingRequestSchema.index({ product: 1, status: 1 });

export const CostingRequest = mongoose.models.CostingRequest || mongoose.model('CostingRequest', costingRequestSchema);
export default CostingRequest;
