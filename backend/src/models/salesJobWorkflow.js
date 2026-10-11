import mongoose from 'mongoose';
import { makeSchema, model, attachmentRef } from './base.js';

const { Schema } = mongoose;

const jobLineSchema = new Schema({
  salesOrderLine: { type: Schema.Types.ObjectId, required: true },
  item: { type: Schema.Types.ObjectId, ref: 'Item', required: true, index: true },
  description: String,
  quantity: { type: Number, required: true, min: 0 },
  uom: { type: Schema.Types.ObjectId, ref: 'Uom' },
  bom: { type: Schema.Types.ObjectId, ref: 'Bom' },
  bomVersion: Number,
  bomAttachments: attachmentRef(),
  designPackage: { type: Schema.Types.ObjectId, ref: 'DesignPackage' },
  designRevision: { type: Schema.Types.ObjectId, ref: 'DesignRevision' },
  designAttachments: attachmentRef(),
  engineeringStatus: {
    type: String,
    enum: ['PENDING', 'IN_PROGRESS', 'READY_FOR_APPROVAL', 'APPROVED', 'CHANGES_REQUESTED', 'REJECTED'],
    default: 'PENDING'
  }
}, { _id: true });

export const Job = model('Job', makeSchema({
  number: { type: String, unique: true, required: true, index: true },
  salesOrder: { type: Schema.Types.ObjectId, ref: 'SalesOrder', required: true, unique: true, index: true },
  customer: { type: Schema.Types.ObjectId, ref: 'Customer', required: true, index: true },
  owner: { type: Schema.Types.ObjectId, ref: 'User', index: true },
  lead: { type: Schema.Types.ObjectId, ref: 'Lead', index: true },
  status: {
    type: String,
    enum: [
      'ENGINEERING_PENDING', 'ENGINEERING_IN_PROGRESS', 'READY_TO_ISSUE',
      'MATERIAL_PLANNING', 'MATERIAL_SHORTFALL', 'MATERIAL_PARTIAL',
      'MATERIAL_AVAILABLE', 'MATERIAL_READY', 'PRODUCTION_READY', 'IN_PRODUCTION',
      'QC_PENDING', 'QC_FAILED', 'READY_FOR_DISPATCH', 'DISPATCHED',
      'INVOICED', 'COMPLETED', 'CANCELLED'
    ],
    default: 'ENGINEERING_PENDING', index: true
  },
  priority: { type: String, enum: ['LOW', 'NORMAL', 'HIGH', 'URGENT'], default: 'NORMAL' },
  requiredBy: Date,
  warehouse: { type: Schema.Types.ObjectId, ref: 'Warehouse' },
  lines: { type: [jobLineSchema], default: [] },
  engineeringApprovedAt: Date,
  engineeringApprovedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  materialPlanAt: Date,
  productionReleasedAt: Date,
  productionReleasedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  qcReleasedAt: Date,
  qcReleasedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  dispatchCompletedAt: Date,
  invoiceCompletedAt: Date,
  workOrders: [{ type: Schema.Types.ObjectId, ref: 'WorkOrder' }],
  materialRequirements: [{ type: Schema.Types.ObjectId, ref: 'MaterialRequirement' }],
  materialRequests: [{ type: Schema.Types.ObjectId, ref: 'MaterialRequest' }],
  inspections: [{ type: Schema.Types.ObjectId, ref: 'Inspection' }],
  shipments: [{ type: Schema.Types.ObjectId, ref: 'Shipment' }],
  attachments: attachmentRef(),
  notes: String,
  statusHistory: [{
    from: String, to: String, at: { type: Date, default: Date.now },
    by: { type: Schema.Types.ObjectId, ref: 'User' }, reason: String
  }]
}));

const materialRequirementLine = new Schema({
  item: { type: Schema.Types.ObjectId, ref: 'Item', required: true },
  uom: { type: Schema.Types.ObjectId, ref: 'Uom' },
  requiredQty: { type: Number, required: true, min: 0 },
  availableQty: { type: Number, default: 0, min: 0 },
  reservedQty: { type: Number, default: 0, min: 0 },
  issueQty: { type: Number, default: 0, min: 0 },
  shortfallQty: { type: Number, default: 0, min: 0 },
  materialRequest: { type: Schema.Types.ObjectId, ref: 'MaterialRequest' },
  status: { type: String, enum: ['PENDING', 'PARTIAL', 'ISSUED', 'SHORTFALL', 'READY'], default: 'PENDING' },
  remarks: String
}, { _id: true });

export const MaterialRequirement = model('MaterialRequirement', makeSchema({
  number: { type: String, unique: true, required: true, index: true },
  job: { type: Schema.Types.ObjectId, ref: 'Job', required: true, index: true },
  salesOrder: { type: Schema.Types.ObjectId, ref: 'SalesOrder', index: true },
  bom: { type: Schema.Types.ObjectId, ref: 'Bom', required: true },
  bomVersion: Number,
  warehouse: { type: Schema.Types.ObjectId, ref: 'Warehouse' },
  requiredBy: Date,
  lines: { type: [materialRequirementLine], default: [] },
  status: { type: String, enum: ['PLANNED', 'PARTIAL', 'SHORTFALL', 'READY', 'CLOSED'], default: 'PLANNED', index: true },
  plannedAt: Date,
  plannedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  attachments: attachmentRef(),
  notes: String
}));

// Add workflow traceability to existing cross-module documents without replacing their models.
function addIfMissing(Model, paths) {
  if (!Model) return;
  for (const [name, definition] of Object.entries(paths)) {
    if (!Model.schema.path(name)) Model.schema.add({ [name]: definition });
  }
}

export function applyJobWorkflowModelExtensions() {
  const { SalesOrder, MaterialRequest, PurchaseOrder, Grn, WorkOrder, Inspection, Shipment } = mongoose.models;
  addIfMissing(SalesOrder, {
    job: { type: Schema.Types.ObjectId, ref: 'Job', index: true },
    workflowStatus: { type: String, index: true },
    jobCreatedAt: Date
  });
  addIfMissing(MaterialRequest, {
    job: { type: Schema.Types.ObjectId, ref: 'Job', index: true },
    salesOrder: { type: Schema.Types.ObjectId, ref: 'SalesOrder', index: true },
    materialRequirement: { type: Schema.Types.ObjectId, ref: 'MaterialRequirement', index: true }
  });
  if (MaterialRequest?.schema.path('source') && !MaterialRequest.schema.path('source').enumValues.includes('JOB')) {
    MaterialRequest.schema.path('source').enumValues.push('JOB');
  }
  addIfMissing(PurchaseOrder, {
    materialRequest: { type: Schema.Types.ObjectId, ref: 'MaterialRequest', index: true },
    job: { type: Schema.Types.ObjectId, ref: 'Job', index: true },
    salesOrder: { type: Schema.Types.ObjectId, ref: 'SalesOrder', index: true }
  });
  addIfMissing(Grn, {
    job: { type: Schema.Types.ObjectId, ref: 'Job', index: true },
    salesOrder: { type: Schema.Types.ObjectId, ref: 'SalesOrder', index: true },
    materialRequest: { type: Schema.Types.ObjectId, ref: 'MaterialRequest' }
  });
  addIfMissing(WorkOrder, {
    job: { type: Schema.Types.ObjectId, ref: 'Job', index: true },
    salesOrderLine: { type: Schema.Types.ObjectId, index: true },
    designRevision: { type: Schema.Types.ObjectId, ref: 'DesignRevision' },
    bomVersion: Number
  });
  addIfMissing(Inspection, { job: { type: Schema.Types.ObjectId, ref: 'Job', index: true } });
  addIfMissing(Shipment, { job: { type: Schema.Types.ObjectId, ref: 'Job', index: true }, salesOrder: { type: Schema.Types.ObjectId, ref: 'SalesOrder', index: true } });
}

export default Job;
