import mongoose from 'mongoose';
import { makeSchema, model } from './base.js';

const { Schema } = mongoose;

/*
 * One amendment of a purchase order: the order as it stood before and after, line by line, and
 * what changed in money. Records are written once and never edited — the first amendment's
 * "before" is the original order as approved, so the original is always available.
 *
 * The PO itself keeps its number and _id (its GRNs, bills and payments stay linked to it) and
 * carries its revision number; these records are its revision history.
 */
const snapLine = new Schema({
  line: { type: Schema.Types.ObjectId },
  item: { type: Schema.Types.ObjectId, ref: 'Item' },
  sku: String,
  name: String,
  quantity: Number,
  rate: Number,
  discountPct: Number,
  taxRate: Number,
  taxableValue: Number,
  taxAmount: Number,
  cgstAmount: Number,
  sgstAmount: Number,
  igstAmount: Number,
  lineTotal: Number,
  receivedQty: Number,
  cancelledQty: Number,
}, { _id: false });

const snapshot = {
  revision: Number,
  lines: { type: [snapLine], default: [] },
  subTotal: Number,
  discountTotal: Number,
  taxTotal: Number,
  cgstTotal: Number,
  sgstTotal: Number,
  igstTotal: Number,
  freight: Number,
  otherCharges: Number,
  roundOff: Number,
  grandTotal: Number,
  expectedDate: Date,
};

const pair = { from: Schema.Types.Mixed, to: Schema.Types.Mixed };

export const PurchaseOrderAmendment = model('PurchaseOrderAmendment', makeSchema({
  purchaseOrder: { type: Schema.Types.ObjectId, ref: 'PurchaseOrder', required: true, index: true },
  poNumber: { type: String, index: true },
  supplier: { type: Schema.Types.ObjectId, ref: 'Supplier', index: true },
  /** 1 for the first amendment; the PO's revision after this amendment. */
  revision: { type: Number, required: true },
  label: String, // "PO/2026/00012-A1"
  reason: { type: String, required: true },
  /** Retried submissions with the same key return this record instead of amending twice. */
  requestKey: String,
  before: snapshot,
  after: snapshot,
  lineChanges: [{
    _id: false,
    line: Schema.Types.ObjectId,
    newLine: Schema.Types.ObjectId, // set when a price change split the line
    item: { type: Schema.Types.ObjectId, ref: 'Item' },
    sku: String,
    name: String,
    kind: { type: String, enum: ['CHANGED', 'SPLIT', 'ADDED_BY_SPLIT'] },
    quantity: pair,
    rate: pair,
    discountPct: pair,
    taxRate: pair,
    taxAmount: pair,
    lineTotal: pair,
    difference: Number,
    note: String,
  }],
  /** Differences after − before. */
  impact: {
    subTotal: Number,
    taxTotal: Number,
    cgstTotal: Number,
    sgstTotal: Number,
    igstTotal: Number,
    grandTotal: Number,
    percent: Number,
    openValueBefore: Number,
    openValueAfter: Number,
  },
  expectedDate: pair,
  /** Requisition quantity given back when an ordered quantity was reduced. */
  released: [{ _id: false, materialRequest: { type: Schema.Types.ObjectId, ref: 'MaterialRequest' }, materialRequestNumber: String, quantity: Number }],
  /** Where the order stood when it was amended (finance reads the amendment against these). */
  position: {
    receiptStatus: String,
    billingStatus: String,
    accepted: Number,
    inProcess: Number,
    billed: Number,
    billedTotal: Number,
    paid: Number,
    payable: Number,
    grns: [{ _id: false, grn: { type: Schema.Types.ObjectId, ref: 'Grn' }, number: String, status: String }],
    bills: [{ _id: false, bill: { type: Schema.Types.ObjectId, ref: 'VendorBill' }, number: String, status: String }],
  },
  amendedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  amendedByName: String,
  /** The amendment is made under the amender's own authority (Setup › Approval configuration). */
  approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  approvedByName: String,
  authority: String,
  at: { type: Date, default: Date.now, index: true },
}));

PurchaseOrderAmendment.schema.index({ purchaseOrder: 1, revision: 1 }, { unique: true });
PurchaseOrderAmendment.schema.index({ purchaseOrder: 1, requestKey: 1 }, { unique: true, partialFilterExpression: { requestKey: { $type: 'string' } } });
