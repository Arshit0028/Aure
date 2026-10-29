import mongoose from 'mongoose';

const { Schema } = mongoose;

/**
 * Document centre — everything that decides how a printed document looks,
 * independent of which module printed it.
 *
 * ── Why these are new models and not new paths on an existing one ─────────
 *
 * Company identity (legal name, GSTIN, address, bank, signatory) already lives
 * on `SalesCompanyProfile`, and the Company Settings screen edits that same
 * record — there is exactly one letterhead in the system. What is new here is
 * presentation (header layout, footer, copies, declarations) and the binary
 * brand assets. Adding those as paths to an already-compiled model is the
 * `schema.add()`-after-`model()` trap: the document class has no accessors,
 * writes are silently discarded. Separate models cannot fall into it.
 *
 * Registration is idempotent so a second import (tests, scripts) reuses the
 * compiled model instead of throwing OverwriteModelError.
 */
const register = (name, schema) => mongoose.models[name] || mongoose.model(name, schema);

/* -------------------------------------------------------------------------- *
 * DocumentSettings — one row, key DEFAULT
 * -------------------------------------------------------------------------- */

export const DOCUMENT_KINDS = [
  'SALES_INVOICE',
  'DELIVERY_CHALLAN',
  'PURCHASE_ORDER',
  /* Service purchase orders keep their own terms (Setup › Terms templates), never the material PO's. */
  'SERVICE_PURCHASE_ORDER',
  'RFQ',
  'REQUISITION',
  'WORK_ORDER',
  'GATE_PASS',
  'GATE_ENTRY',
  'INSPECTION_REPORT',
  'MRO_ISSUE',
];

const documentSettingsSchema = new Schema(
  {
    key: { type: String, default: 'DEFAULT', unique: true, immutable: true },

    /* Header */
    headerLayout: { type: String, enum: ['LOGO_LEFT', 'CENTERED', 'LOGO_RIGHT'], default: 'LOGO_LEFT' },
    showLogo: { type: Boolean, default: true },
    showGstin: { type: Boolean, default: true },
    showPan: { type: Boolean, default: true },
    showCin: { type: Boolean, default: false },
    showContact: { type: Boolean, default: true },
    headerNote: { type: String, trim: true, maxlength: 160 }, // "ISO 9001:2015 certified"
    accentColor: { type: String, match: /^#([0-9a-f]{6})$/i }, // falls back to profile.pdfAccentColor

    /* Footer */
    footerText: { type: String, trim: true, maxlength: 240 },
    jurisdiction: { type: String, trim: true, maxlength: 80 }, // "Subject to Solan jurisdiction"
    showPageNumbers: { type: Boolean, default: true },

    /* Tax invoice */
    invoiceCopies: {
      type: [String],
      default: ['ORIGINAL FOR RECIPIENT', 'DUPLICATE FOR TRANSPORTER', 'TRIPLICATE FOR SUPPLIER'],
    },
    invoiceDeclaration: {
      type: String,
      trim: true,
      maxlength: 600,
      default:
        'We declare that this invoice shows the actual price of the goods described and that all particulars are true and correct.',
    },
    showBankOnInvoice: { type: Boolean, default: true },
    showSignature: { type: Boolean, default: true },
    showHsnSummary: { type: Boolean, default: true },

    /* Per-document title overrides, e.g. { PURCHASE_ORDER: 'Purchase Order' } */
    titles: { type: Map, of: String, default: {} },

    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true, collection: 'document_settings' },
);

export const DocumentSettings = register('DocumentSettings', documentSettingsSchema);

/* -------------------------------------------------------------------------- *
 * BrandAsset — logo, signature, stamp
 *
 * Stored as bytes, not as a URL. A PDF renderer that has to fetch its own logo
 * over the network fails when the storage provider is slow, misconfigured or
 * offline — and the failure is a blank letterhead, not an error. Logos are a
 * few hundred KB at most; the database is the right place for them.
 * -------------------------------------------------------------------------- */

export const BRAND_ASSET_KINDS = ['LOGO', 'SIGNATURE', 'STAMP'];
export const BRAND_ASSET_MAX_BYTES = 1024 * 1024; // 1 MB

const brandAssetSchema = new Schema(
  {
    kind: { type: String, enum: BRAND_ASSET_KINDS, required: true, unique: true },
    mimeType: { type: String, enum: ['image/png', 'image/jpeg'], required: true },
    fileName: String,
    size: Number,
    sha256: { type: String, index: true },
    data: { type: Buffer, required: true },
    uploadedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true, collection: 'brand_assets' },
);

export const BrandAsset = register('BrandAsset', brandAssetSchema);

/* -------------------------------------------------------------------------- *
 * DocumentTermsTemplate — terms and conditions, per module
 *
 * Quotation and proforma terms stay in the sales library (SalesTermsTemplate);
 * this covers every other printed document. Keeping the two apart avoids
 * rewriting a schema the quotation chain depends on. The shape matches the
 * sales library (`clauses`), so both render the same way.
 * -------------------------------------------------------------------------- */

const clauseSchema = new Schema(
  {
    heading: { type: String, trim: true, maxlength: 120 },
    text: { type: String, trim: true, required: true, maxlength: 2000 },
  },
  { _id: false },
);

const termsTemplateSchema = new Schema(
  {
    module: { type: String, enum: DOCUMENT_KINDS, required: true, index: true },
    code: { type: String, trim: true, uppercase: true, required: true },
    title: { type: String, trim: true, required: true, maxlength: 120 },
    clauses: {
      type: [clauseSchema],
      validate: [(v) => Array.isArray(v) && v.length > 0, 'A template needs at least one clause.'],
    },
    isDefault: { type: Boolean, default: false },
    isActive: { type: Boolean, default: true, index: true },
    version: { type: Number, default: 1 },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true, collection: 'document_terms_templates' },
);

termsTemplateSchema.index({ module: 1, code: 1 }, { unique: true });
/* At most one default per module, enforced by the database, not by hope. */
termsTemplateSchema.index(
  { module: 1, isDefault: 1 },
  { unique: true, partialFilterExpression: { isDefault: true } },
);

export const DocumentTermsTemplate = register('DocumentTermsTemplate', termsTemplateSchema);

/* -------------------------------------------------------------------------- *
 * Issued documents — every PDF the ERP hands out (download, e-mail, package).
 *
 * The file leaves the server locked against editing (services/pdf/protect.js) and its SHA-256
 * is kept here with the verify ID printed in its footer. Verify document (/verify) compares a
 * copy someone holds against this register: the same bytes are the original; anything else was
 * changed or re-made after it was issued. Insert-only.
 * -------------------------------------------------------------------------- */
const documentIssueSchema = new Schema(
  {
    issueId: { type: String, required: true, unique: true },
    sha256: { type: String, required: true, index: true },
    kind: String,
    number: { type: String, index: true },
    plant: { type: Schema.Types.ObjectId, ref: 'Plant' },
    channel: { type: String, enum: ['DOWNLOAD', 'EMAIL', 'PACKAGE'], default: 'DOWNLOAD' },
    issuedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    issuedByName: String,
    bytes: Number,
    pages: Number,
  },
  { timestamps: true, collection: 'document_issues' },
);

export const DocumentIssue = register('DocumentIssue', documentIssueSchema);

export default { DocumentSettings, BrandAsset, DocumentTermsTemplate, DocumentIssue, DOCUMENT_KINDS, BRAND_ASSET_KINDS };
