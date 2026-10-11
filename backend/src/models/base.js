import mongoose from 'mongoose';

const { Schema } = mongoose;

/** Fields every business document carries: tenancy, ownership, lifecycle. */
export const auditFields = {
  tenant: { type: Schema.Types.ObjectId, ref: 'Plant', index: true },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  isActive: { type: Boolean, default: true }
};

export const DOC_STATUS = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'RELEASED', 'PARTIAL', 'COMPLETED', 'POSTED', 'CANCELLED', 'CLOSED'];

export const docStatusField = (def = 'DRAFT') => ({
  type: String, enum: DOC_STATUS, default: def, index: true
});

export const approvalStateField = () => ({
  status: { type: String, enum: ['NOT_REQUIRED', 'PENDING', 'APPROVED', 'REJECTED', 'CHANGES_REQUESTED'], default: 'NOT_REQUIRED' },
  requestId: { type: Schema.Types.ObjectId, ref: 'ApprovalRequest' },
  approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  approvedAt: Date,
  rejectedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  rejectedAt: Date
});

export const attachmentRef = () => [{ type: Schema.Types.ObjectId, ref: 'FileAsset' }];

export const money = (def = 0) => ({ type: Number, default: def, min: -1e15 });
export const qty = (def = 0) => ({ type: Number, default: def });

export function makeSchema(definition, options = {}) {
  const schema = new Schema({ ...definition, ...auditFields }, {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
    ...options
  });
  return schema;
}

export const model = (name, schema) => mongoose.models[name] || mongoose.model(name, schema);
