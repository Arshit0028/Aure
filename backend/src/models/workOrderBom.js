import mongoose from 'mongoose';

/**
 * A change to one work order's bill of material.
 *
 * The product's standard BOM is the template; a work order gets its own copy of
 * the components when it is raised. When a customer's order needs something
 * different, the WORK ORDER's copy changes — through a proposal that an
 * approver applies — and the standard BOM is left alone. If the change should
 * become standard, "promote" turns it into a new draft BOM version that goes
 * through the normal BOM approval.
 */
const { Schema } = mongoose;
const oid = (ref) => ({ type: Schema.Types.ObjectId, ref });
const line = new Schema({ item: oid('Item'), sku: String, name: String, requiredQty: Number }, { _id: false });

const woBomChangeSchema = new Schema({
  workOrder: { ...oid('WorkOrder'), required: true, index: true },
  woNumber: String,
  plant: { ...oid('Plant'), index: true },
  status: { type: String, enum: ['PROPOSED', 'APPLIED', 'REJECTED'], default: 'PROPOSED', index: true },
  source: { type: String, enum: ['MANUAL', 'UPLOAD'], default: 'MANUAL' },
  reason: { type: String, required: true, minlength: 5, maxlength: 1000 },
  before: [line],
  after: [line],
  diff: [{ sku: String, name: String, change: String, from: Number, to: Number, _id: false }],
  proposedBy: oid('User'),
  proposedByName: String,
  decidedBy: oid('User'),
  decidedByName: String,
  decidedAt: Date,
  decisionNote: String,
}, { timestamps: true, collection: 'wo_bom_changes' });

export const WoBomChange = mongoose.models.WoBomChange || mongoose.model('WoBomChange', woBomChangeSchema);
export default WoBomChange;
