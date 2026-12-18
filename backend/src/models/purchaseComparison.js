import mongoose from 'mongoose';
import { makeSchema, model } from './base.js';

const { Schema } = mongoose;
const oid = (ref) => ({ type: Schema.Types.ObjectId, ref });

/**
 * A purchase comparison sheet — the "Comparative Sheet" Purchase prepares from suppliers' offers:
 * the items, each supplier's list price, quoted rate and total, and their terms (GST, freight,
 * delivery, warranty, payment).
 *
 *   DRAFT ─▶ SUBMITTED (award put to the purchase manager) ─▶ AWARDED (locked)
 *     ▲            │
 *     └── returned ┘ (rejected: back to draft, with the reason)       CANCELLED (with a reason)
 *
 * Imported from the plant's Excel sheets (services/comparisonSheet.js): each line points at an Item
 * Master item (found, or created at import) and each supplier column at a Supplier (found, or created
 * at import). Editable until the award is approved; then the awarded supplier is approved for every
 * item at its quoted rate (Item.approvedSuppliers) and a purchase order can be raised from it.
 */

export const COMPARISON_STATUSES = ['DRAFT', 'SUBMITTED', 'AWARDED', 'CANCELLED'];

const quoteSchema = new Schema({
  vendor: { type: String, required: true },
  offer: { type: String, maxlength: 260 },
  included: Boolean,
  listPrice: { type: Number, min: 0 },
  rate: { type: Number, min: 0 },
  total: { type: Number, min: 0 },
}, { _id: false });

const lineSchema = new Schema({
  sno: String,
  sourceRow: { type: Number, min: 1 },
  catalogueNo: { type: String, trim: true, maxlength: 120 },
  catalogueMake: { type: String, trim: true, maxlength: 100 },
  lotHeading: { type: String, trim: true, maxlength: 160 },
  description: { type: String, required: true, trim: true, maxlength: 500 },
  quantity: { type: Number, required: true, min: 0 },
  uom: { type: String, trim: true, maxlength: 20, default: 'NOS' },
  item: oid('Item'),
  itemSku: String,
  itemName: String,
  /** Created in the Item Master by the import (its details completed there). */
  itemCreated: { type: Boolean, default: false },
  quotes: { type: [quoteSchema], default: [] },
}, { _id: true });

const vendorSchema = new Schema({
  /** Stable key within the sheet (V1, V2 …): quotes point at it. */
  key: { type: String, required: true },
  /** The supplier as named on the sheet. */
  name: { type: String, trim: true, maxlength: 200 },
  supplier: oid('Supplier'),
  supplierCode: String,
  supplierName: String,
  supplierCreated: { type: Boolean, default: false },
  location: String,
  contactPerson: String,
  capacity: String,
  gstPct: { type: Number, min: 0, max: 100 },
  freight: String,
  delivery: String,
  warranty: String,
  paymentTerms: String,
  remarks: String,
  /** As printed on the sheet — kept to reconcile against the computed totals. */
  sheetBasicTotal: Number,
  sheetGst: Number,
  sheetGrandTotal: Number,
}, { _id: false });

const comparisonSchema = makeSchema({
  number: { type: String, required: true, unique: true },
  title: { type: String, required: true, trim: true, maxlength: 200 },
  sheetDate: Date,
  status: { type: String, enum: COMPARISON_STATUSES, default: 'DRAFT', index: true },
  gstPct: { type: Number, min: 0, max: 100 },
  vendors: { type: [vendorSchema], default: [] },
  lines: { type: [lineSchema], default: [] },
  notes: { type: String, maxlength: 2000 },
  preparedByName: String,
  approvedByName: String,
  // Names printed on the imported sheet, NOT authenticated award approvals.
  approvedByNames: { type: [String], default: undefined },
  source: {
    fileName: String,
    sheetName: String,
    file: oid('FileAsset'),
    /** sha256 of the file + the sheet: the same sheet is not imported twice while live. */
    importKey: { type: String, index: true },
    /* The sheet's content (suppliers, lines, quantities, rates): a re-saved copy of the same workbook has another file hash but the same content. */
    contentKey: { type: String, index: true },
    importedAt: Date,
    importedBy: oid('User'),
    importedByName: String,
  },
  award: {
    vendor: String,
    supplier: oid('Supplier'),
    supplierName: String,
    basic: Number,
    gst: Number,
    total: Number,
    l1Vendor: String,
    l1Basic: Number,
    reason: String,
    // Frozen on submission and retained through approval/PO creation.
    termsSelection: new Schema({
      template: oid('DocumentTermsTemplate'), code: String, title: String,
      version: { type: Number, required: true, min: 0 },
      clauses: [{ _id: false, heading: String, text: String }],
    }, { _id: false }),
    submittedBy: oid('User'), submittedByName: String, submittedAt: Date,
    decision: { type: String, enum: ['APPROVED', 'REJECTED'] },
    decisionNote: String,
    decidedBy: oid('User'), decidedByName: String, decidedAt: Date,
  },
  purchaseOrder: oid('PurchaseOrder'),
  purchaseOrderNumber: String,
  cancelReason: String,
  history: [{ _id: false, at: { type: Date, default: Date.now }, by: oid('User'), byName: String, action: String, note: String }],
});
comparisonSchema.index({ status: 1, createdAt: -1 });

export const PurchaseComparison = model('PurchaseComparison', comparisonSchema);
export default PurchaseComparison;


