import mongoose from 'mongoose';
import { makeSchema, model } from './base.js';

const { Schema } = mongoose;

/*
 * DENY is new. A refused request is a security event, not a user error, and it
 * is the one an administrator actually wants in front of them: either somebody
 * is probing, or a role is wrong and a person cannot do their job. The
 * application log rotates; this collection is what gets reviewed.
 */
export const AUDIT_ACTIONS = ['CREATE', 'UPDATE', 'DELETE', 'SUBMIT', 'APPROVE', 'REJECT', 'REQUEST_CHANGES', 'CANCEL', 'POST', 'REVERSE', 'RELEASE', 'LOGIN', 'LOGOUT', 'OVERRIDE', 'IMPORT', 'UPLOAD', 'DENY', 'EXPORT', 'AMEND', 'RETURN', 'SEND'];

const schema = makeSchema({
  action: { type: String, enum: AUDIT_ACTIONS, required: true, index: true },
  module: { type: String, index: true },
  entityType: { type: String, index: true },
  entityId: { type: Schema.Types.ObjectId, index: true },
  entityNumber: String,
  actor: { type: Schema.Types.ObjectId, ref: 'User', index: true },
  actorName: String,
  before: Schema.Types.Mixed,
  after: Schema.Types.Mixed,
  changes: [{ field: String, from: Schema.Types.Mixed, to: Schema.Types.Mixed }],
  message: String,
  ip: String,
  requestId: String
});

// Audit rows are append-only: block updates/deletes at the model layer too.
schema.pre('findOneAndUpdate', function (next) { next(new Error('Audit events are immutable')); });
schema.pre('updateOne', function (next) { next(new Error('Audit events are immutable')); });
schema.pre('deleteOne', function (next) { next(new Error('Audit events are immutable')); });
for (const op of ['updateMany', 'replaceOne', 'deleteMany', 'findOneAndDelete', 'findOneAndReplace']) {
  schema.pre(op, function (next) { next(new Error('Audit events are immutable')); });
}

export const AuditEvent = model('AuditEvent', schema);
