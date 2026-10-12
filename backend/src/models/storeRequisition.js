import mongoose from 'mongoose';
import { makeSchema, docStatusField, approvalStateField, money } from './base.js';

const { Schema, model, models } = mongoose;

/**
 * Store Material Requisition (SMR) — production asks the store for material
 * against a work order's approved BOM.
 *
 *   DRAFT → (submit) PENDING_APPROVAL → APPROVED → PARTIAL → COMPLETED
 *                     ↘ REJECTED (revise and resubmit)          ↘ CANCELLED
 *
 * Issuing goes through the normal work-order issue (FIFO stock, ledger,
 * work-order issued quantities); each issue is recorded here, so an SMR shows
 * exactly which issue slips fulfilled it, and an issue slip names its SMR.
 */
const lineSchema = new Schema({
  component: { type: Schema.Types.ObjectId }, // the work order's BOM line (work-order requisitions only)
  item: { type: Schema.Types.ObjectId, ref: 'Item', required: true },
  sku: String,
  description: String,
  uom: String,
  requestedQty: { type: Number, required: true, min: 0 },
  issuedQty: { type: Number, default: 0 },
  /* Ordered on a purchase requisition because the store was short (Raise PR for shortfall). */
  onPrQty: { type: Number, default: 0 },
  /* Snapshot when requested: what the BOM still needed, and the free stock. */
  outstandingAtRequest: Number,
  freeAtRequest: Number,
  rate: Number,
  remarks: String,
}, { _id: true });

const storeRequisitionSchema = makeSchema({
  number: { type: String, unique: true, required: true },
  date: { type: Date, default: Date.now },
  /* WORK_ORDER: lines are the work order's BOM lines. MANUAL: any Item Master items, charged to a department. */
  mode: { type: String, enum: ['WORK_ORDER', 'MANUAL'], default: 'WORK_ORDER', index: true },
  workOrder: { type: Schema.Types.ObjectId, ref: 'WorkOrder', index: true },
  department: { type: Schema.Types.ObjectId, ref: 'Department' },
  departmentName: String,
  chargeTo: { type: String, trim: true, maxlength: 120 },
  purchaseRequisitions: [{ type: Schema.Types.ObjectId, ref: 'MaterialRequest' }],
  purchaseRequisitionNumbers: [String],
  workOrderNumber: String,
  salesOrderNumber: String,
  item: { type: Schema.Types.ObjectId, ref: 'Item' },
  warehouse: { type: Schema.Types.ObjectId, ref: 'Warehouse' },
  plant: { type: Schema.Types.ObjectId, ref: 'Plant', index: true },
  purpose: { type: String, trim: true, maxlength: 300 },
  priority: { type: String, enum: ['LOW', 'NORMAL', 'HIGH', 'URGENT'], default: 'NORMAL' },
  requiredBy: Date,
  lines: { type: [lineSchema], validate: (v) => Array.isArray(v) && v.length > 0 },
  estimatedValue: money(0),
  overrideReason: { type: String, trim: true, maxlength: 500 },
  status: docStatusField('DRAFT'),
  approval: approvalStateField(),
  issues: [{ type: Schema.Types.ObjectId, ref: 'MaterialIssue' }],
  issueNumbers: [String],
  remarks: { type: String, trim: true, maxlength: 1000 },
  cancelReason: String,
});
storeRequisitionSchema.index({ workOrder: 1, status: 1 });
storeRequisitionSchema.pre('validate', function needsWorkOrderOrPurpose(next) {
  if (this.mode !== 'MANUAL' && !this.workOrder) this.invalidate('workOrder', 'A work-order requisition needs its work order.');
  if (this.mode === 'MANUAL' && !this.department && !this.chargeTo) this.invalidate('department', 'Say which department the material is for.');
  next();
});

export const StoreRequisition = models.StoreRequisition || model('StoreRequisition', storeRequisitionSchema);
export default StoreRequisition;
