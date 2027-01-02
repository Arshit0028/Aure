import mongoose from 'mongoose';

/**
 * The business-document register: files a customer sends us, recorded against
 * the lead or sales order they belong to.
 *
 *   Lead         enquiry / RFQ, tender, specification, drawing, datasheet, correspondence
 *   SalesOrder   customer PO, PO amendment, letter of intent, GTP, drawing, specification, …
 *
 * ── Rules the schema itself enforces ───────────────────────────────────────
 *
 *   Write-once.   What was received, its file, its PO number and date never
 *                 change after upload. A correction is a NEW version that
 *                 supersedes the old one; both stay on record.
 *   Never deleted. A document is VOIDED with a reason, not removed. Deletes
 *                 through Mongoose are refused unless a maintenance script
 *                 passes { allowDelete: true }.
 *   Plant-owned.  `plant` is copied from the parent record, so the tenancy
 *                 plugin (tenancy/plantScope.js) scopes every read and write:
 *                 a Plant 1 user cannot list or download Plant 2's documents.
 *
 * The bytes live in GridFS (services/documents/documentStore.js); `file.id`
 * points there and is never exposed to the browser.
 */

const { Schema } = mongoose;
const oid = (ref) => ({ type: Schema.Types.ObjectId, ref });

export const ENTITY_TYPES = ['Lead', 'SalesOrder', 'CostingRequest', 'Plant', 'Employee', 'OrderInquiry'];

export const DOC_TYPES = Object.freeze({
  CUSTOMER_PO: 'Customer purchase order',
  PO_AMENDMENT: 'PO amendment',
  LOI: 'Letter of intent',
  ABG: 'Advance bank guarantee (ABG)',
  PBG: 'Performance bank guarantee (PBG)',
  BANK_GUARANTEE: 'Bank guarantee (other)',
  CONTRACT_AGREEMENT: 'Contract / agreement',
  INVOICE_COPY: 'Invoice / proforma copy',
  PAYMENT_PROOF: 'Payment receipt / UTR proof',
  FINANCIAL_APPROVAL: 'Financial approval / sanction',
  ENQUIRY: 'Enquiry / RFQ',
  TENDER: 'Tender document',
  SPECIFICATION: 'Technical specification',
  GTP: 'Guaranteed technical particulars',
  DRAWING: 'Drawing',
  DATASHEET: 'Datasheet',
  CORRESPONDENCE: 'Correspondence',
  COST_SHEET: 'Cost sheet / working',
  QUOTE_FROM_SUPPLIER: 'Supplier quotation',
  /* Company documents (per plant) */
  GST_CERTIFICATE: 'GST registration certificate',
  PAN_CARD: 'PAN',
  INCORPORATION: 'Incorporation / CIN certificate',
  UDYAM: 'Udyam / MSME certificate',
  ISO_CERTIFICATE: 'ISO certificate',
  BIS_LICENCE: 'BIS licence',
  TYPE_TEST_REPORT: 'Type test report',
  FACTORY_LICENCE: 'Factory licence',
  POLLUTION_CONSENT: 'Pollution control consent (CTE / CTO)',
  FIRE_NOC: 'Fire NOC',
  INSURANCE: 'Insurance policy',
  BANK_LETTER: 'Bank details letter / cancelled cheque',
  COMPANY_PROFILE: 'Company profile / brochure',
  VENDOR_REGISTRATION: 'Vendor registration (customer)',
  POLICY: 'Policy / certificate (other)',
  /* Employee documents */
  OFFER_LETTER: 'Offer letter',
  APPOINTMENT_LETTER: 'Appointment letter',
  ID_PROOF: 'ID proof',
  ADDRESS_PROOF: 'Address proof',
  EDUCATION: 'Education certificate',
  EXPERIENCE: 'Experience / relieving letter',
  MEDICAL_FITNESS: 'Medical fitness',
  NDA: 'NDA / undertaking',
  EXIT_DOCUMENTS: 'Exit documents (resignation, F&F)',
  OTHER: 'Other',
});

export const STATUSES = ['ACTIVE', 'SUPERSEDED', 'VOIDED'];

/**
 * Technical documents on a sales order that the customer approves (GTP, GA drawing, …). Their
 * approval status is the one thing that changes after upload — the file and its details never do.
 */
export const APPROVABLE_TYPES = ['GTP', 'DRAWING', 'SPECIFICATION', 'DATASHEET'];
/* ON_HOLD: the customer has neither approved nor turned it down yet (a round put on hold). */
export const APPROVAL_STATUSES = ['REVIEWING', 'APPROVED', 'NOT_APPROVED', 'ON_HOLD'];

/** Paths fixed at upload. Changing any of them is a new version, not an edit. */
export const IMMUTABLE_PATHS = [
  'entityType', 'entityId', 'entityNumber', 'customer', 'plant', 'docType', 'reference', 'referenceKey',
  'documentDate', 'validUntil', 'amount', 'currency', 'version', 'supersedes', 'file', 'uploadedBy', 'uploadedByName', 'legacyAttachmentId', 'docNumber',
];

const fileSchema = new Schema({
  storage: { type: String, enum: ['gridfs', 'cloudinary'], default: 'gridfs', required: true },
  id: { type: Schema.Types.ObjectId, required: true },
  name: { type: String, required: true, maxlength: 160 },
  originalName: { type: String, maxlength: 255 },
  mimeType: { type: String, required: true, maxlength: 100 },
  ext: { type: String, required: true, maxlength: 8 },
  size: { type: Number, required: true, min: 1 },
  sha256: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
  /* Observations from inspection, e.g. pdf-javascript, embedded-objects. */
  flags: { type: [String], default: [] },
  scan: {
    engine: String,
    at: Date,
    clean: Boolean,
  },
}, { _id: false });

const businessDocumentSchema = new Schema({
  entityType: { type: String, enum: ENTITY_TYPES, required: true },
  entityId: { type: Schema.Types.ObjectId, required: true },
  /** The parent's number when the file arrived (SO/2026/00012) — for lists and audit. */
  entityNumber: { type: String, maxlength: 60 },
  customer: oid('Customer'),
  plant: { ...oid('Plant'), index: true },

  docType: { type: String, enum: Object.keys(DOC_TYPES), required: true },
  title: { type: String, trim: true, maxlength: 120 },
  /** The customer's own number on the document — PO number, tender no., drawing no. */
  reference: { type: String, trim: true, maxlength: 60 },
  /** reference, upper-cased with spaces and punctuation removed: "PO-4500/123" → "PO4500123". */
  referenceKey: { type: String, maxlength: 60 },
  documentDate: Date,
  /** Expiry of a certificate / licence; the screens flag it 30 days ahead. */
  validUntil: Date,
  amount: { type: Number, min: 0 },
  currency: { type: String, uppercase: true, match: /^[A-Z]{3}$/, default: 'INR' },
  notes: { type: String, trim: true, maxlength: 1000 },

  status: { type: String, enum: STATUSES, default: 'ACTIVE', required: true },
  version: { type: Number, default: 1, min: 1 },
  supersedes: oid('BusinessDocument'),
  supersededBy: oid('BusinessDocument'),
  supersededAt: Date,

  file: { type: fileSchema, required: true },

  uploadedBy: oid('User'),
  uploadedByName: { type: String, maxlength: 120 },

  voidedAt: Date,
  voidedBy: oid('User'),
  voidedByName: { type: String, maxlength: 120 },
  voidReason: { type: String, trim: true, maxlength: 500 },

  /** Set when the same customer PO number is knowingly recorded on more than one order. */
  duplicateAck: {
    at: Date,
    by: oid('User'),
    byName: String,
    reason: { type: String, maxlength: 500 },
    orders: [String],
  },

  /** What uploading this PO did to the order header's PO number/date. */
  headerSync: {
    action: { type: String, enum: ['FILLED', 'MATCHED', 'REPLACED', 'NONE'] },
    previousNumber: String,
    previousDate: Date,
  },

  /** Imported from a legacy `attachments[]` entry — makes the import repeatable. */
  legacyAttachmentId: Schema.Types.ObjectId,

  /** Register number, per plant for company documents (NEMR001/DOC/0001). A new version keeps it. */
  docNumber: { type: String, maxlength: 40 },

  /** Customer approval of a technical document on a sales order (APPROVABLE_TYPES); history kept. */
  /** Carried from another record (an order inquiry's document on its sales order): same stored file. */
  carriedFrom: {
    entityType: String, entityId: Schema.Types.ObjectId, entityNumber: String, doc: Schema.Types.ObjectId, version: Number,
  },

  approval: {
    status: { type: String, enum: APPROVAL_STATUSES },
    remark: { type: String, trim: true, maxlength: 500 },
    at: Date,
    by: oid('User'),
    byName: { type: String, maxlength: 120 },
    history: [{
      _id: false,
      status: { type: String, enum: APPROVAL_STATUSES },
      remark: { type: String, maxlength: 500 },
      at: Date,
      by: oid('User'),
      byName: { type: String, maxlength: 120 },
    }],
  },
}, { timestamps: true, collection: 'business_documents' });

businessDocumentSchema.index({ entityType: 1, entityId: 1, status: 1, createdAt: -1 });
businessDocumentSchema.index({ customer: 1, docType: 1, referenceKey: 1, status: 1 });
businessDocumentSchema.index({ entityType: 1, entityId: 1, 'file.sha256': 1 });
businessDocumentSchema.index({ entityType: 1, entityId: 1, 'carriedFrom.doc': 1 }, { unique: true, partialFilterExpression: { 'carriedFrom.doc': { $type: 'objectId' }, 'carriedFrom.version': { $type: 'number' } } });
businessDocumentSchema.index({ entityType: 1, entityId: 1, docNumber: 1 });
businessDocumentSchema.index(
  { legacyAttachmentId: 1 },
  { unique: true, partialFilterExpression: { legacyAttachmentId: { $type: 'objectId' } } },
);

export function normaliseReference(ref) {
  return String(ref || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 60);
}

businessDocumentSchema.pre('validate', function setReferenceKey() {
  if (this.isNew) this.referenceKey = this.reference ? normaliseReference(this.reference) : undefined;
});

/* ------------------------------------------------------------------------ *
 * Write-once and never-delete, enforced below the service
 * ------------------------------------------------------------------------ */

const immutableError = (paths) => Object.assign(
  new Error(`A recorded document cannot be altered (${paths.join(', ')}). Upload a corrected version instead.`),
  { status: 409, statusCode: 409, code: 'DOCUMENT_IMMUTABLE', expose: true },
);

/** Top-level paths an update would touch. Exported for tests. */
export function touchedPaths(update = {}) {
  const keys = new Set();
  for (const [k, v] of Object.entries(update || {})) {
    if (k.startsWith('$')) {
      if (v && typeof v === 'object') for (const p of Object.keys(v)) keys.add(p.split('.')[0]);
    } else {
      keys.add(k.split('.')[0]);
    }
  }
  return [...keys];
}

export function assertMutable(update) {
  const bad = touchedPaths(update).filter((p) => IMMUTABLE_PATHS.includes(p));
  if (bad.length) throw immutableError(bad);
}

businessDocumentSchema.pre('save', function guardImmutable() {
  if (this.isNew) return;
  const bad = IMMUTABLE_PATHS.filter((p) => this.isModified(p));
  if (bad.length) throw immutableError(bad);
});

for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace']) {
  businessDocumentSchema.pre(op, { document: false, query: true }, function guardUpdate() {
    if (this.getOptions?.().allowImmutable) return;
    if (op === 'replaceOne' || op === 'findOneAndReplace') throw immutableError(['(whole document)']);
    assertMutable(this.getUpdate());
  });
}

const deleteRefused = () => Object.assign(
  new Error('Business documents are never deleted. Void the document instead; it stays on record.'),
  { status: 409, statusCode: 409, code: 'DOCUMENT_RETAINED', expose: true },
);
for (const op of ['deleteOne', 'deleteMany', 'findOneAndDelete']) {
  businessDocumentSchema.pre(op, { document: false, query: true }, function guardDelete() {
    if (!this.getOptions?.().allowDelete) throw deleteRefused();
  });
}
businessDocumentSchema.pre('deleteOne', { document: true, query: false }, () => { throw deleteRefused(); });

/* Registered once; a re-import (tests, scripts) reuses the compiled model. */
export const BusinessDocument = mongoose.models.BusinessDocument
  || mongoose.model('BusinessDocument', businessDocumentSchema);

export default BusinessDocument;
