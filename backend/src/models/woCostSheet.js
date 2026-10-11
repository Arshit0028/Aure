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
