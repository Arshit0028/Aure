import mongoose from 'mongoose';
import { DOCUMENT_KINDS } from './documentCentre.js';

const { Schema } = mongoose;

/**
 * Per-plant document identity.
 *
 * ── The rule this enforces ────────────────────────────────────────────────
 *
 * Every printed document belongs to exactly one plant, and its header, GSTIN,
 * address, bank, signatory, logo, signature and stamp come from that plant's
 * profile and nowhere else. Plant 1's invoice can never carry Plant 2's GSTIN
 * or signature, because the renderer is handed one plant's profile and has no
 * other source to fall back on.
 *
 * Why a profile per plant rather than fields on Plant: the Plant master is
 * operational (warehouses, cost centres) and edited by the plant setup screen;
 * this is statutory and presentational, edited by whoever owns documents, and
 * versioned so a reprint can say which revision of the header it used.
 *
 * Registration is idempotent — a second import reuses the compiled model.
 */
const register = (name, schema) => mongoose.models[name] || mongoose.model(name, schema);

const addressSchema = new Schema(
  {
    line1: { type: String, trim: true, maxlength: 160 },
    line2: { type: String, trim: true, maxlength: 160 },
    city: { type: String, trim: true, maxlength: 80 },
    state: { type: String, trim: true, maxlength: 80 },
    stateCode: { type: String, trim: true, match: /^\d{2}$/ },
    pincode: { type: String, trim: true, match: /^\d{6}$/ },
    country: { type: String, trim: true, default: 'India', maxlength: 60 },
  },
  { _id: false },
);

const bankSchema = new Schema(
  {
    label: { type: String, trim: true, maxlength: 60 },
    accountName: { type: String, trim: true, maxlength: 120 },
    bankName: { type: String, trim: true, maxlength: 120 },
    branch: { type: String, trim: true, maxlength: 120 },
    accountNumber: { type: String, trim: true, maxlength: 34 },
    ifsc: { type: String, trim: true, uppercase: true, match: /^[A-Z]{4}0[A-Z0-9]{6}$/ },
    swift: { type: String, trim: true, uppercase: true, maxlength: 11 },
    isDefault: { type: Boolean, default: false },
  },
  { _id: false },
);

const presentationSchema = new Schema(
  {
    headerLayout: { type: String, enum: ['LOGO_LEFT', 'CENTERED', 'LOGO_RIGHT'], default: 'LOGO_LEFT' },
    showLogo: { type: Boolean, default: true },
    showGstin: { type: Boolean, default: true },
    showPan: { type: Boolean, default: true },
    showCin: { type: Boolean, default: false },
    showContact: { type: Boolean, default: true },
    headerNote: { type: String, trim: true, maxlength: 160 },
    accentColor: { type: String, match: /^#[0-9a-f]{6}$/i, default: '#4338CA' },
    footerText: { type: String, trim: true, maxlength: 240 },
    jurisdiction: { type: String, trim: true, maxlength: 80 },
    showPageNumbers: { type: Boolean, default: true },
  },
  { _id: false },
);

const invoiceSchema = new Schema(
  {
    copies: {
      type: [String],
      default: ['ORIGINAL FOR RECIPIENT', 'DUPLICATE FOR TRANSPORTER', 'TRIPLICATE FOR SUPPLIER'],
    },
    declaration: {
      type: String,
      trim: true,
      maxlength: 600,
      default:
        'We declare that this invoice shows the actual price of the goods described and that all particulars are true and correct.',
    },
    showBank: { type: Boolean, default: true },
    showSignature: { type: Boolean, default: true },
    showHsnSummary: { type: Boolean, default: true },
  },
  { _id: false },
);

/* Document kinds that carry a plant-scoped number series. */
export const NUMBERED_KINDS = ['SALES_INVOICE', 'DELIVERY_CHALLAN', 'PURCHASE_ORDER'];

/*
 * The plant's own narrative text (Setup › Plant documents › Document text):
 * an opening letter, an "about the company" block and a closing. Each block
 * says which documents print it. Nothing chosen yet means the quotation only —
 * what it always printed — so a profile saved before the choice existed prints
 * as it did.
 *
 * `default: undefined` on the arrays keeps "never chosen" (absent) apart from
 * "chosen: none" (an empty list).
 */
export const NARRATIVE_DOCUMENTS = ['QUOTATION', 'PROFORMA_INVOICE', 'SALES_INVOICE', 'DELIVERY_CHALLAN', 'PURCHASE_ORDER'];
export const NARRATIVE_SECTIONS = ['opening', 'about', 'closing'];
const paragraphs = (max) => ({
  type: [{ type: String, trim: true, maxlength: 3000 }],
  default: undefined,
  validate: [(v) => !v || v.length <= max, `At most ${max} paragraphs.`],
});
const printOnList = { type: [{ type: String, enum: NARRATIVE_DOCUMENTS }], default: undefined };
const narrativeSchema = new Schema(
  {
    greetingTitle: { type: String, trim: true, maxlength: 160 },
    greeting: paragraphs(12),
    summary: { type: String, trim: true, maxlength: 3000 },
    aboutTitle: { type: String, trim: true, maxlength: 160 },
    about: paragraphs(12),
    capabilitiesTitle: { type: String, trim: true, maxlength: 160 },
    capabilities: paragraphs(30),
    closing: paragraphs(12),
    printOn: {
      type: new Schema({ opening: printOnList, about: printOnList, closing: printOnList }, { _id: false }),
      default: undefined,
    },
  },
  { _id: false },
);

/*
 * One series definition. The printed number is
 *     <prefix><FY>/<sequence padded>      e.g.  NLG/2627/00001
 * FY is the Indian financial year (April–March) as four digits.
 * CGST Rule 46(b): a tax invoice number is at most 16 characters, unique per
 * financial year per registration, consecutive. The prefix makes it unique
 * per plant (= per GSTIN); the counter makes it consecutive; FY resets it.
 */
const seriesSchema = new Schema(
  {
    prefix: { type: String, trim: true, uppercase: true, match: /^[A-Z0-9][A-Z0-9/-]{0,7}$/ },
    padding: { type: Number, min: 3, max: 6, default: 5 },
    startAt: { type: Number, min: 1, default: 1 },
  },
  { _id: false },
);

/* Fields a profile must have before any document may be printed from it. */
export const REQUIRED_PROFILE_FIELDS = [
  ['legalName', 'Legal name'],
  ['address.line1', 'Address line 1'],
  ['address.city', 'City'],
  ['address.stateCode', 'State'],
  ['address.pincode', 'PIN code'],
  ['gstin', 'GSTIN'],
  ['signatoryName', 'Authorised signatory'],
];

const plantDocumentProfileSchema = new Schema(
  {
    plant: { type: Schema.Types.ObjectId, ref: 'Plant', required: true, unique: true, immutable: true },

    /* Identity printed in the header */
    legalName: { type: String, trim: true, maxlength: 160 },
    tradeName: { type: String, trim: true, maxlength: 160 },
    tagline: { type: String, trim: true, maxlength: 160 },
    address: { type: addressSchema, default: () => ({}) },
    gstin: { type: String, trim: true, uppercase: true, match: /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/ },
    pan: { type: String, trim: true, uppercase: true, match: /^[A-Z]{5}[0-9]{4}[A-Z]$/ },
    cin: { type: String, trim: true, uppercase: true, maxlength: 21 },
    /* Tax deduction account number, printed where terms say {{plant.tan}} (e.g. the purchase-order clause). */
    tan: { type: String, trim: true, uppercase: true, match: [/^[A-Z]{4}[0-9]{5}[A-Z]$/, 'TAN is 4 letters, 5 digits and a letter, e.g. PTLN13386C.'] },
    phone: { type: String, trim: true, maxlength: 40 },
    email: { type: String, trim: true, lowercase: true, maxlength: 120 },
    website: { type: String, trim: true, maxlength: 120 },

    /* Signing */
    signatoryName: { type: String, trim: true, maxlength: 120 },
    signatoryDesignation: { type: String, trim: true, maxlength: 120 },

    bankAccounts: {
      type: [bankSchema],
      validate: [(v) => v.filter((b) => b.isDefault).length <= 1, 'Only one bank account can be the default.'],
    },

    presentation: { type: presentationSchema, default: () => ({}) },
    invoice: { type: invoiceSchema, default: () => ({}) },
    /* Kept under its first name: quotations read it as their narrative pages. */
    quotationContent: { type: narrativeSchema, default: undefined },
    titles: { type: Map, of: String, default: {} }, // per DOCUMENT_KINDS title override

    /* Plant-scoped document numbering, keyed by NUMBERED_KINDS. */
    numbering: { type: Map, of: seriesSchema, default: {} },

    isActive: { type: Boolean, default: true, index: true },
    version: { type: Number, default: 1 },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true, collection: 'plant_document_profiles' },
);

/* GSTIN carries the state; the two must agree or tax splits go wrong. */
plantDocumentProfileSchema.pre('validate', function gstinMatchesState(next) {
  if (this.gstin && this.address?.stateCode && this.gstin.slice(0, 2) !== this.address.stateCode) {
    this.invalidate('gstin', `GSTIN begins ${this.gstin.slice(0, 2)} but the plant's state code is ${this.address.stateCode}.`);
  }
  if (this.numbering) {
    for (const [k, v] of this.numbering.entries()) {
      if (!NUMBERED_KINDS.includes(k)) this.invalidate('numbering', `Numbering is not supported for "${k}".`);
      /* longest number this series can print: prefix + 4 (FY) + 1 ("/") + padding */
      if (v?.prefix && v.prefix.length + 5 + (v.padding || 5) > 16) {
        this.invalidate('numbering', `${k}: "${v.prefix}" with ${v.padding || 5}-digit numbers exceeds the 16-character GST limit.`);
      }
    }
  }
  if (this.titles) {
    for (const k of this.titles.keys()) {
      if (!DOCUMENT_KINDS.includes(k)) this.invalidate('titles', `Unknown document type "${k}".`);
    }
  }
  next();
});

export const PlantDocumentProfile = register('PlantDocumentProfile', plantDocumentProfileSchema);

/* -------------------------------------------------------------------------- */

export const PLANT_ASSET_KINDS = ['LOGO', 'SIGNATURE', 'STAMP'];
export const PLANT_ASSET_MAX_BYTES = 1024 * 1024;

const plantBrandAssetSchema = new Schema(
  {
    plant: { type: Schema.Types.ObjectId, ref: 'Plant', required: true },
    kind: { type: String, enum: PLANT_ASSET_KINDS, required: true },
    mimeType: { type: String, enum: ['image/png', 'image/jpeg'], required: true },
    fileName: String,
    size: Number,
    sha256: String,
    data: { type: Buffer, required: function () { return !this.cloudinaryBlob?.publicId; } },
    cloudinaryBlob: { publicId: String, size: Number, sha256: String },
    uploadedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true, collection: 'plant_brand_assets' },
);
plantBrandAssetSchema.index({ plant: 1, kind: 1 }, { unique: true });

export const PlantBrandAsset = register('PlantBrandAsset', plantBrandAssetSchema);

/* -------------------------------------------------------------------------- */

/*
 * One counter per plant, document kind and financial year. Incremented with a
 * single atomic $inc, so two invoices raised at the same instant can never
 * share a number. `offset` is fixed when the year's counter is created, from
 * the series' startAt — so a plant migrating mid-year can continue from its
 * old system's last number without the sequence ever moving backwards.
 */
const plantNumberCounterSchema = new Schema(
  {
    plant: { type: Schema.Types.ObjectId, ref: 'Plant', required: true },
    kind: { type: String, enum: NUMBERED_KINDS, required: true },
    fy: { type: String, match: /^\d{4}$/, required: true },
    prefix: { type: String, required: true }, // prefix in force when the year started — locked for the year
    seq: { type: Number, default: 0 },
    offset: { type: Number, default: 0 },
  },
  { timestamps: true, collection: 'plant_number_counters' },
);
plantNumberCounterSchema.index({ plant: 1, kind: 1, fy: 1 }, { unique: true });

export const PlantNumberCounter = register('PlantNumberCounter', plantNumberCounterSchema);

export default { PlantDocumentProfile, PlantBrandAsset, PlantNumberCounter, REQUIRED_PROFILE_FIELDS, PLANT_ASSET_KINDS, NUMBERED_KINDS, NARRATIVE_DOCUMENTS, NARRATIVE_SECTIONS };
