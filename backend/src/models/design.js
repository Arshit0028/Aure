import mongoose from 'mongoose';
import { makeSchema, model, attachmentRef, approvalStateField } from './base.js';

const { Schema } = mongoose;

/**
 * A design package is the controlled container; revisions are the versioned content.
 * Approved revisions are frozen — superseding creates a new revision.
 */
export const DesignPackage = model('DesignPackage', makeSchema({
  code: { type: String, required: true, unique: true },
  title: { type: String, required: true },
  item: { type: Schema.Types.ObjectId, ref: 'Item', index: true },
  /* Register number per plant (DES/NEMR001/0001); revisions R01, R02 … keep it. */
  number: { type: String, index: true },
  workOrder: { type: Schema.Types.ObjectId, ref: 'WorkOrder', index: true },
  customer: { type: Schema.Types.ObjectId, ref: 'Customer' },
  customerName: String,
  customerCode: String,
  salesOrderNumber: String,
  /*
   * Order-specific design (models/orderPackage.js). Set: this design belongs to that order's
   * package — its revisions move that order's work orders and nobody else's. Unset: a product
   * library design (every package made before order packages existed is one), which any order
   * may start from but whose revisions never move another order's work orders by themselves.
   */
  orderPackage: { type: Schema.Types.ObjectId, ref: 'OrderPackage', index: true },
  packageRef: { type: String, index: true },
  /* The library drawing this order's design was started from. */
  derivedFrom: {
    package: { type: Schema.Types.ObjectId, ref: 'DesignPackage' },
    revision: { type: Schema.Types.ObjectId, ref: 'DesignRevision' },
    revisionNo: String,
  },
  currentRevision: { type: Schema.Types.ObjectId, ref: 'DesignRevision' },
  status: { type: String, enum: ['DRAFT', 'IN_REVIEW', 'APPROVED', 'REJECTED', 'SUPERSEDED', 'FROZEN'], default: 'DRAFT', index: true },
  owner: { type: Schema.Types.ObjectId, ref: 'User' },
  notes: String
}));

const revisionSchema = makeSchema({
  package: { type: Schema.Types.ObjectId, ref: 'DesignPackage', required: true, index: true },
  revisionNo: { type: String, required: true },
  sequence: { type: Number, required: true },
  changeReason: String,
  engineeringNotes: String,
  effectiveDate: Date,
  supersedes: { type: Schema.Types.ObjectId, ref: 'DesignRevision' },
  supersededBy: { type: Schema.Types.ObjectId, ref: 'DesignRevision' },
  drawings: attachmentRef(),
  photos: attachmentRef(),
  cadFiles: attachmentRef(),
  status: { type: String, enum: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'CHANGES_REQUESTED', 'SUPERSEDED'], default: 'DRAFT', index: true },
  approval: approvalStateField(),
  frozenAt: Date,
  comments: [{
    by: { type: Schema.Types.ObjectId, ref: 'User' },
    byName: String,
    at: { type: Date, default: Date.now },
    type: { type: String, enum: ['NOTE', 'APPROVAL', 'REJECTION', 'CHANGE_REQUEST'], default: 'NOTE' },
    text: String
  }]
});
revisionSchema.index({ package: 1, sequence: 1 }, { unique: true });

/*
 * An approved revision is immutable. Guarded at the model layer, not just in
 * the service — but the guard must not refuse the save that does the freezing.
 *
 * It did. The decision handler sets `frozenAt` and then calls save(), so the
 * hook saw a truthy `frozenAt` and inspected the modified paths of the very
 * save that was approving the revision. `approval` and `frozenAt` were not on
 * the editable list, so it threw — after the package had already been written
 * as APPROVED a few lines earlier. The result on screen was a package marked
 * approved whose current revision still read PENDING_APPROVAL, with no error
 * anywhere the user could see.
 *
 * `isModified('frozenAt')` is the distinction the original was missing: a
 * revision being frozen right now is not yet a frozen revision. Once it is
 * saved, every later save is subject to the guard as intended.
 */
revisionSchema.pre('save', function (next) {
  const freezingNow = this.isModified('frozenAt');
  if (!this.isNew && this.frozenAt && !freezingNow) {
    const editable = ['supersededBy', 'status', 'comments', 'approval', 'updatedAt', 'updatedBy'];
    const touched = this.modifiedPaths().filter((p) => !editable.some((e) => p.startsWith(e)));
    if (touched.length) return next(new Error(`Approved revision is frozen. Create a new revision instead of editing: ${touched.join(', ')}`));
  }
  next();
});

export const DesignRevision = model('DesignRevision', revisionSchema);
