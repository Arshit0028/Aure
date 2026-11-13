import mongoose from 'mongoose';
import { makeSchema, model } from './base.js';

const { Schema } = mongoose;

const stepDef = new Schema({
  order: { type: Number, required: true },
  name: String,
  approverType: { type: String, enum: ['ROLE', 'USER', 'DEPARTMENT_HEAD'], default: 'ROLE' },
  role: { type: Schema.Types.ObjectId, ref: 'Role' },
  user: { type: Schema.Types.ObjectId, ref: 'User' },
  department: { type: Schema.Types.ObjectId, ref: 'Department' },
  slaHours: { type: Number, default: 24 },
  escalationRole: { type: Schema.Types.ObjectId, ref: 'Role' },
  minApprovals: { type: Number, default: 1 }
}, { _id: false });

export const ApprovalPolicy = model('ApprovalPolicy', makeSchema({
  module: { type: String, required: true, index: true },
  documentType: { type: String, required: true, index: true },
  name: String,
  enabled: { type: Boolean, default: true },
  minAmount: { type: Number, default: 0 },
  maxAmount: { type: Number, default: Number.MAX_SAFE_INTEGER },
  department: { type: Schema.Types.ObjectId, ref: 'Department' },
  role: { type: Schema.Types.ObjectId, ref: 'Role' },
  appliesToUsers: [{ type: Schema.Types.ObjectId, ref: 'User' }],
  steps: { type: [stepDef], default: [] },
  allowAdminOverride: { type: Boolean, default: true },
  /** The requester may approve their own document (off: maker ≠ checker, round 68). */
  allowSelfApproval: { type: Boolean, default: false },
  priority: { type: Number, default: 0 }
}));

const requestStep = new Schema({
  order: Number,
  name: String,
  approverType: String,
  role: { type: Schema.Types.ObjectId, ref: 'Role' },
  user: { type: Schema.Types.ObjectId, ref: 'User' },
  department: { type: Schema.Types.ObjectId, ref: 'Department' },
  slaHours: Number,
  dueAt: Date,
  status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED', 'CHANGES_REQUESTED', 'SKIPPED'], default: 'PENDING' },
  actedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  actedAt: Date,
  comment: String
}, { _id: false });

export const ApprovalRequest = model('ApprovalRequest', makeSchema({
  module: { type: String, required: true, index: true },
  entityType: { type: String, required: true, index: true },
  entityId: { type: Schema.Types.ObjectId, required: true, index: true },
  entityNumber: String,
  amount: Number,
  policy: { type: Schema.Types.ObjectId, ref: 'ApprovalPolicy' },
  requestedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  currentStep: { type: Number, default: 1 },
  status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED', 'CHANGES_REQUESTED', 'CANCELLED'], default: 'PENDING', index: true },
  steps: { type: [requestStep], default: [] },
  history: [{
    action: String,
    step: Number,
    by: { type: Schema.Types.ObjectId, ref: 'User' },
    byName: String,
    at: { type: Date, default: Date.now },
    comment: String
  }],
  attachments: [{ type: Schema.Types.ObjectId, ref: 'FileAsset' }],
  closedAt: Date
}));

ApprovalRequest.schema.index({ entityType: 1, entityId: 1, status: 1 });

/*
 * Company-wide control settings kept by key — e.g. "po.amendment.authorisers", the management
 * users explicitly allowed to amend a purchase order after goods are received. Every change
 * keeps who, when, the list it set and why.
 */
export const AppSetting = model('AppSetting', makeSchema({
  key: { type: String, required: true, unique: true, trim: true },
  users: [{ type: Schema.Types.ObjectId, ref: 'User' }],
  value: Schema.Types.Mixed,
  reason: String,
  history: [{
    _id: false,
    at: { type: Date, default: Date.now },
    by: { type: Schema.Types.ObjectId, ref: 'User' },
    byName: String,
    users: [{ type: Schema.Types.ObjectId, ref: 'User' }],
    names: [String],
    reason: String,
  }],
}));
