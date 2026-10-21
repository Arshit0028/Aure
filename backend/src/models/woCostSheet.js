import mongoose from 'mongoose';

/**
 * What one work order costs, as the costing and purchase desks state it.
 *
 * Production decides the material (the work order's own BOM). Purchase gives
 * the rate for each material; costing gives every other cost — labour,
 * machine, overhead, transport, packing, testing, other — and finalises it.
 * Quantities are never stored here: they are read live from the work order, so
 * the sheet always prices what production actually plans to use. Finalising
 * freezes a snapshot; a BOM change afterwards marks the sheet stale rather
 * than silently changing a figure somebody signed off.
 *
 * This is the planned (estimated) cost. WorkOrder.materialCost / totalCost stay
 * what they were — actual cost accumulated from material issued and output
 * booked — and are not touched.
 */
const { Schema } = mongoose;
const oid = (ref) => ({ type: Schema.Types.ObjectId, ref });

const rateSchema = new Schema({
  item: { ...oid('Item'), required: true },
  rate: { type: Number, required: true, min: 0 },
  note: { type: String, maxlength: 300 },
  by: oid('User'),
  byName: String,
  at: Date,
}, { _id: false });

const headSchema = new Schema({
  key: { type: String, required: true },
  label: String,
  basis: { type: String, enum: ['AMOUNT', 'PCT_OF_MATERIAL', 'PCT_OF_WORKS_COST'], default: 'AMOUNT' },
  value: { type: Number, default: 0, min: 0 },
  note: { type: String, maxlength: 300 },
  by: oid('User'),
  byName: String,
  at: Date,
}, { _id: false });

const woCostSheetSchema = new Schema({
  workOrder: { ...oid('WorkOrder'), required: true, unique: true },
  woNumber: String,
  plant: { ...oid('Plant'), index: true },
  status: { type: String, enum: ['OPEN', 'FINAL'], default: 'OPEN', index: true },
  materialRates: { type: [rateSchema], default: [] },
  heads: { type: [headSchema], default: [] },
  finalisedBy: oid('User'),
  finalisedByName: String,
  finalisedAt: Date,
  /** Frozen on finalise: lines, heads and totals exactly as signed off. */
  snapshot: Schema.Types.Mixed,
  history: [{ action: String, by: oid('User'), byName: String, at: Date, note: String, _id: false }],
}, { timestamps: true, collection: 'wo_cost_sheets' });

export const WoCostSheet = mongoose.models.WoCostSheet || mongoose.model('WoCostSheet', woCostSheetSchema);
export default WoCostSheet;

/**
 * A work order's cost close: actual against estimate when production is finished, every
 * variance beyond tolerance explained, and a second person's approval (services/woCostClose.js).
 * One live close (submitted or approved) per work order; a rejected or reopened one stays as
 * history and the next is a new version. The snapshot is the figures as submitted.
 */
const varianceSchema = new Schema({
  key: { type: String, required: true },
  kind: { type: String, enum: ['BUCKET', 'PRICE', 'USAGE', 'UNPRICED', 'WASTAGE', 'ABSORPTION', 'TOTAL'], required: true },
  label: String,
  estimated: Number,
  actual: Number,
  variance: Number,
  variancePct: Number,
  needsReason: { type: Boolean, default: false },
  reason: { type: String, maxlength: 500 },
}, { _id: false });

const woCostCloseSchema = new Schema({
  workOrder: { ...oid('WorkOrder'), required: true, index: true },
  woNumber: String,
  plant: { ...oid('Plant'), index: true },
  version: { type: Number, required: true },
  status: { type: String, enum: ['SUBMITTED', 'APPROVED', 'REJECTED', 'REOPENED'], default: 'SUBMITTED', index: true },
  tolerance: { pct: Number, amount: Number },
  snapshot: Schema.Types.Mixed,
  variances: { type: [varianceSchema], default: [] },
  note: { type: String, maxlength: 1000 },
  submittedBy: oid('User'),
  submittedByName: String,
  submittedAt: Date,
  decidedBy: oid('User'),
  decidedByName: String,
  decidedAt: Date,
  decisionNote: { type: String, maxlength: 1000 },
  history: [{ action: String, by: oid('User'), byName: String, at: Date, note: String, _id: false }],
}, { timestamps: true, collection: 'wo_cost_closes' });
woCostCloseSchema.index({ workOrder: 1, version: 1 }, { unique: true });
/* At most one live close per work order, enforced by the database as well as the service. */
woCostCloseSchema.index({ workOrder: 1 }, { unique: true, name: 'one_live_close', partialFilterExpression: { status: { $in: ['SUBMITTED', 'APPROVED'] } } });

export const WoCostClose = mongoose.models.WoCostClose || mongoose.model('WoCostClose', woCostCloseSchema);
