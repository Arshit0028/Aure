import mongoose from 'mongoose';

/**
 * Procure-to-pay control records.
 *
 *   PoLineClosure            a PO line short-closed (or re-opened) — "the supplier
 *                            will not send the rest", with reason and approver
 *   IncomingInspection       the quality decision on received material (IQC):
 *                            accepted / rejected per GRN line, and the return
 *   SupplierInvoiceMatch     a supplier's invoice matched against PO and GRN
 *                            (three-way match), its variances and approval
 *
 * They live in their own collections instead of new fields on PurchaseOrder
 * and Grn: those models are compiled elsewhere (and the sales/purchase upgrade
 * recompiles models), and a field Mongoose does not know is silently dropped
 * when the document is saved. Records here are append-style and plant-owned,
 * so the tenancy plugin scopes them like the documents they belong to.
 */

const { Schema } = mongoose;
const oid = (ref) => ({ type: Schema.Types.ObjectId, ref });
const register = (name, schema) => mongoose.models[name] || mongoose.model(name, schema);

/* ------------------------------------------------------------------------ */

const poLineClosureSchema = new Schema({
  purchaseOrder: { ...oid('PurchaseOrder'), required: true, index: true },
  poNumber: String,
  purchaseOrderLine: { type: Schema.Types.ObjectId, required: true },
  item: oid('Item'),
  supplier: oid('Supplier'),
  plant: { ...oid('Plant'), index: true },
  type: { type: String, enum: ['SHORT_CLOSE', 'REOPEN'], required: true },
  /** Quantity closed (or re-opened). Positive. */
  qty: { type: Number, required: true, min: 0.0001 },
  rate: Number,
  reason: { type: String, required: true, trim: true, minlength: 5, maxlength: 500 },
  /** The supplier's letter / e-mail / phone note that they will not supply. */
  supplierReference: { type: String, trim: true, maxlength: 120 },
  by: oid('User'),
  byName: String,
  at: { type: Date, default: Date.now },
}, { timestamps: true, collection: 'po_line_closures' });
poLineClosureSchema.index({ purchaseOrder: 1, purchaseOrderLine: 1, at: 1 });

/* ------------------------------------------------------------------------ */

/* A buyer's request to cancel undelivered PO quantity, decided by a purchase approver. */
const poCancelRequestSchema = new Schema({
  number: { type: String, required: true, unique: true },
  purchaseOrder: { ...oid('PurchaseOrder'), required: true, index: true },
  poNumber: String,
  supplier: oid('Supplier'),
  plant: { ...oid('Plant'), index: true },
  lines: [{ purchaseOrderLine: Schema.Types.ObjectId, item: oid('Item'), sku: String, qty: Number, rate: Number }],
  reason: { type: String, required: true, trim: true, minlength: 5, maxlength: 500 },
  supplierReference: { type: String, trim: true, maxlength: 120 },
  status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'], default: 'PENDING', index: true },
  requestedBy: oid('User'), requestedByName: String, requestedAt: { type: Date, default: Date.now },
  decidedBy: oid('User'), decidedByName: String, decidedAt: Date, decisionComment: String,
}, { timestamps: true, collection: 'po_cancel_requests' });
export const PoCancelRequest = register('PoCancelRequest', poCancelRequestSchema);

const inspectionLineSchema = new Schema({
  grnLine: { type: Schema.Types.ObjectId, required: true },
  purchaseOrderLine: Schema.Types.ObjectId,
  item: oid('Item'),
  receivedQty: { type: Number, required: true, min: 0 },
  acceptedQty: { type: Number, required: true, min: 0 },
  rejectedQty: { type: Number, required: true, min: 0 },
  rejectionReason: { type: String, trim: true, maxlength: 300 },
  remarks: { type: String, trim: true, maxlength: 300 },
}, { _id: false });

const incomingInspectionSchema = new Schema({
  number: { type: String, required: true, unique: true },
  grn: { ...oid('Grn'), required: true, unique: true },
  grnNumber: String,
  purchaseOrder: { ...oid('PurchaseOrder'), index: true },
  poNumber: String,
  supplier: { ...oid('Supplier'), index: true },
  plant: { ...oid('Plant'), index: true },
  lines: { type: [inspectionLineSchema], validate: (v) => v.length > 0 },
  result: { type: String, enum: ['PASSED', 'FAILED', 'PARTIAL'], required: true },
  remarks: { type: String, trim: true, maxlength: 1000 },
  inspectedBy: oid('User'),
  inspectedByName: String,
  inspectedAt: { type: Date, default: Date.now },
  /** Rejected material goes back to the supplier (or is scrapped with their consent). */
  returnStatus: { type: String, enum: ['NONE', 'TO_RETURN', 'RETURNED'], default: 'NONE', index: true },
  returnReference: { type: String, trim: true, maxlength: 120 },
  returnedAt: Date,
  returnedBy: oid('User'),
}, { timestamps: true, collection: 'incoming_inspections' });

/* ------------------------------------------------------------------------ */

const allocationSchema = new Schema({
  grn: oid('Grn'),
  grnNumber: String,
  grnLine: Schema.Types.ObjectId,
  qty: Number,
}, { _id: false });

const matchLineSchema = new Schema({
  purchaseOrderLine: { type: Schema.Types.ObjectId, required: true },
  item: oid('Item'),
  description: String,
  qty: { type: Number, required: true, min: 0.0001 },
  rate: { type: Number, required: true, min: 0 },
  poRate: Number,
  taxRate: { type: Number, default: 0, min: 0, max: 100 },
  poTaxRate: Number,
  value: Number,            // qty × invoice rate
  poValue: Number,          // qty × PO rate (what the GRN accrued)
  taxAmount: Number,
  priceVariance: Number,    // value − poValue
  exceptions: [String],
  allocations: [allocationSchema],
}, { _id: true });

const supplierInvoiceMatchSchema = new Schema({
  number: { type: String, required: true, unique: true },
  supplier: { ...oid('Supplier'), required: true, index: true },
  purchaseOrder: { ...oid('PurchaseOrder'), required: true, index: true },
  poNumber: String,
  plant: { ...oid('Plant'), index: true },
  invoiceNo: { type: String, required: true, trim: true, maxlength: 40 },
  /** invoiceNo upper-cased, letters and digits only — the duplicate key. */
  invoiceKey: { type: String, required: true },
  invoiceDate: { type: Date, required: true },
  financialYear: { type: String, required: true }, // "2026-27"
  lines: { type: [matchLineSchema], validate: (v) => v.length > 0 },
  freight: { type: Number, default: 0, min: 0 },
  otherCharges: { type: Number, default: 0 },
  roundOff: { type: Number, default: 0 },
  subTotal: Number,
  taxTotal: Number,
  computedTotal: Number,
  invoiceTotal: { type: Number, required: true, min: 0 },
  totalDifference: Number,
  priceVarianceTotal: Number,
  exceptions: [{ code: String, message: String, line: Schema.Types.ObjectId, _id: false }],
  status: { type: String, enum: ['MATCHED', 'ON_HOLD', 'APPROVED', 'BOOKED', 'CANCELLED'], required: true, index: true },
  /** true until cancelled — carries the duplicate-invoice unique index. */
  active: { type: Boolean, default: true },
  approval: { by: oid('User'), byName: String, at: Date, reason: String },
  vendorBill: oid('VendorBill'),
  vendorBillNumber: String,
  bookedAt: Date,
  bookedBy: oid('User'),
  cancelledAt: Date,
  cancelledBy: oid('User'),
  cancelReason: String,
  createdBy: oid('User'),
  createdByName: String,
  remarks: { type: String, trim: true, maxlength: 1000 },
}, { timestamps: true, collection: 'supplier_invoice_matches' });

supplierInvoiceMatchSchema.index(
  { supplier: 1, invoiceKey: 1, financialYear: 1 },
  { unique: true, partialFilterExpression: { active: true } },
);
supplierInvoiceMatchSchema.index({ purchaseOrder: 1, status: 1 });

export const PoLineClosure = register('PoLineClosure', poLineClosureSchema);
export const IncomingInspection = register('IncomingInspection', incomingInspectionSchema);
export const SupplierInvoiceMatch = register('SupplierInvoiceMatch', supplierInvoiceMatchSchema);

export default { PoLineClosure, IncomingInspection, SupplierInvoiceMatch };
