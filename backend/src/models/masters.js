import { registerWorkspaceIndexes } from './workspaceIndexes.js';
import mongoose from 'mongoose';
import { makeSchema, model, attachmentRef, money } from './base.js';

const { Schema } = mongoose;

export const ITEM_TYPES = ['RAW', 'WIP', 'FG', 'CONSUMABLE', 'ASSET', 'SERVICE', 'SPARE'];
export const VALUATION_METHODS = ['MOVING_AVERAGE', 'FIFO', 'STANDARD'];

const itemSchema = makeSchema({
  sku: { type: String, required: true, unique: true, uppercase: true, trim: true },
  /** Original contract work code when a National service was explicitly created from a BOQ. */
  catalogueNo: { type: String, trim: true, maxlength: 120 },
  catalogueMake: { type: String, trim: true, maxlength: 100 },
  civilSourceCode: { type: String, trim: true, uppercase: true, immutable: true, maxlength: 100 },
  name: { type: String, required: true },
  description: String,
  category: String,
  subCategory: String,
  /* Raw-material group (Transformer, Panel parts, Fasteners …). Drives the group filters and the auto code RM-<GROUP>-<n>. */
  materialGroup: { type: Schema.Types.ObjectId, ref: 'MaterialGroup', index: true },
  type: { type: String, enum: ITEM_TYPES, default: 'RAW', index: true },
  uom: { type: Schema.Types.ObjectId, ref: 'Uom', required: true },
  purchaseUom: { type: Schema.Types.ObjectId, ref: 'Uom' },
  /*
   * This item in other units: 1 <uom> = factor × the stock unit. For units no
   * unit table can relate — one aluminium spacer (NOS) weighs 0.35 KG — so a
   * BOM written in NOS can be scaled to stock held in KG. Set by a person,
   * logged (services/bomRequirement.js uses it; never guessed).
   */
  uomConversions: [{
    _id: false,
    uom: { type: Schema.Types.ObjectId, ref: 'Uom', required: true },
    factor: { type: Number, required: true, min: 0 },
    note: String,
    setBy: { type: Schema.Types.ObjectId, ref: 'User' },
    setByName: String,
    setAt: Date,
  }],
  hsnSac: String,
  tax: { type: Schema.Types.ObjectId, ref: 'Tax' },
  valuationMethod: { type: String, enum: VALUATION_METHODS, default: 'MOVING_AVERAGE' },
  standardCost: money(0),
  movingAverageCost: money(0),
  sellingPrice: money(0),
  reorderLevel: { type: Number, default: 0 },
  reorderQty: { type: Number, default: 0 },
  minStock: { type: Number, default: 0 },
  maxStock: { type: Number, default: 0 },
  leadTimeDays: { type: Number, default: 0 },
  /* ---------------------------------------------------------------------- *
   * Product Master
   *
   * The catalogue half of an item: what Sales may quote, and what the customer
   * is shown. Kept on Item rather than split into a separate Product model
   * because every BOM component, stock balance, quotation line and work order
   * in this system already points at Item — a parallel Product collection would
   * mean two masters that have to agree, and they never do.
   *
   * `isSaleable` is deliberately NOT derived from `type`. Whether something can
   * be sold is a commercial decision, not a structural one: a transformer is
   * saleable, a spare held for customers is saleable, a copper coil is not, and
   * all three can be the same `type` in a different plant. Deriving it from
   * type would also tangle it with finished goods, which is a place — a
   * warehouse — not a kind of item.
   * ---------------------------------------------------------------------- */

  /*
   * Is this row a catalogue product, or a material?
   *
   * The two masters are one collection — everything in this system points at
   * Item, and a parallel Product collection would be two records that have to
   * agree and never do. But they are two *screens*, because a storekeeper
   * maintaining reorder levels on copper strip and a sales engineer writing a
   * transformer specification are doing unrelated work on unrelated rows.
   *
   * `isProduct` is what tells them apart. It is set at creation — the Product
   * Master's Add form sets it, the Item Master's does not — and it is a
   * deliberate flag rather than a rule derived from `type`, because the edges
   * are real: a bought-in spare you stock and also sell belongs on both
   * screens, and a WIP sub-assembly you never quote belongs on neither.
   *
   * Separate from `isSaleable` and `isManufactured` on purpose. Those say what
   * may be *done* with a row; this says which catalogue it lives in. A product
   * being set up is a product before anyone has decided whether it is saleable
   * yet, and it has to be findable in the meantime.
   */
  isProduct: { type: Boolean, default: false, index: true },

  /** Sales may put this on a quotation. Nothing else may be quoted. */
  isSaleable: { type: Boolean, default: false, index: true },
  /** Production may build this, so it can carry a standard BOM. */
  isManufactured: { type: Boolean, default: false, index: true },
  /** Free text the customer sees: ratings, dimensions, materials, tolerances. */
  specifications: String,
  /** Structured specs where the plant wants them comparable across products. */
  specSheet: [{ label: String, value: String, sortOrder: Number }],
  productStatus: {
    type: String,
    enum: ['DRAFT', 'ACTIVE', 'DISCONTINUED', 'OBSOLETE'],
    default: 'DRAFT',
    index: true
  },
  /*
   * Three attachment slots rather than one array. A quotation needs the product
   * photograph, an engineer needs the datasheet, and a work order needs the
   * drawing — with one undifferentiated `attachments` list, every consumer has
   * to guess from the filename which is which, and eventually one of them
   * guesses wrong on a customer-facing document.
   */
  images: attachmentRef(),
  /** The one shown on quotations and printed documents. */
  primaryImage: { type: Schema.Types.ObjectId, ref: 'FileAsset' },
  datasheets: attachmentRef(),
  drawings: attachmentRef(),
  gtps: attachmentRef(),
  videos: attachmentRef(),
  technicalDocuments: attachmentRef(),

  /* --------------------------- Costing --------------------------------- *
   * Written only when a cost sheet is approved. Cost is derived from the BOM on
   * demand; these are the frozen figures behind a published price, plus the
   * provenance to answer "where did that come from".
   * --------------------------------------------------------------------- */
  targetMarginPct: { type: Number, default: 0 },
  costedFromBom: { type: Schema.Types.ObjectId, ref: 'Bom' },
  costedAt: Date,
  costedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  costingNote: String,

  /* ------------------------- What it costs to buy ----------------------- *
   * `movingAverageCost` values what is in the racks; these say what it costs
   * to buy today. They answer different questions and must not be one field:
   * an average over a year of receipts lags the market by half that year, and
   * a quotation priced off it quietly loses money while prices rise.
   * ---------------------------------------------------------------------- */
  lastPurchaseRate: money(0),
  previousPurchaseRate: money(0),
  lastPurchaseAt: Date,
  lastPurchaseSupplier: { type: Schema.Types.ObjectId, ref: 'Supplier' },
  lastPurchaseReference: String,

  isBatchTracked: { type: Boolean, default: false },
  isSerialTracked: { type: Boolean, default: false },
  shelfLifeDays: Number,
  defaultWarehouse: { type: Schema.Types.ObjectId, ref: 'Warehouse' },
  preferredSupplier: { type: Schema.Types.ObjectId, ref: 'Supplier' },
  /* Suppliers approved to supply this item. Only these are offered on an RFQ for
     it, and only they may quote it (services/supplierItems.js). */
  approvedSuppliers: [{
    supplier: { type: Schema.Types.ObjectId, ref: 'Supplier', required: true },
    supplierItemCode: String,
    leadTimeDays: Number,
    lastRate: Number,
    lastPurchasedAt: Date,
    isPreferred: { type: Boolean, default: false },
    source: { type: String, enum: ['MANUAL', 'PO_HISTORY', 'PREFERRED', 'COMPARISON'], default: 'MANUAL' },
    /** The approved comparison sheet that approved this supplier for the item (source COMPARISON). */
    comparison: { type: Schema.Types.ObjectId, ref: 'PurchaseComparison' },
    comparisonNumber: String,
    /** The rate quoted on that comparison (lastRate stays the last purchase rate). */
    quotedRate: Number,
    quotedAt: Date,
    addedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    addedAt: { type: Date, default: Date.now },
  }],
  attachments: attachmentRef(),
  notes: String
});
itemSchema.index({ sku: 'text', name: 'text', category: 'text' });
registerWorkspaceIndexes(itemSchema, 'items');
export const Item = model('Item', itemSchema);

const partyBase = {
  code: { type: String, required: true, uppercase: true, trim: true },
  name: { type: String, required: true },
  contactPerson: String,
  email: String,
  phone: String,
  gstin: String,
  pan: String,
  billingAddress: String,
  shippingAddress: String,
  city: String, state: String, country: { type: String, default: 'IN' }, pincode: String,
  paymentTermDays: { type: Number, default: 30 },
  currency: { type: String, default: 'INR' },
  attachments: attachmentRef(),
  notes: String
};

const customerSchema = makeSchema({
  ...partyBase,
  /* GST state code (two digits): from the GSTIN when there is one, else set here for an
     unregistered customer. The customer form always offered it; without the path it was dropped. */
  stateCode: String,
  creditLimit: money(0),
  creditHold: { type: Boolean, default: false },
  outstanding: money(0),
  receivableAccount: { type: Schema.Types.ObjectId, ref: 'Account' },
  salesOwner: { type: Schema.Types.ObjectId, ref: 'User' }
});
customerSchema.index({ code: 1 }, { unique: true });
customerSchema.index({ name: 'text', code: 'text' });
export const Customer = model('Customer', customerSchema);

const supplierSchema = makeSchema({
  ...partyBase,
  registrationStatus: { type: String, enum: ['DRAFT','SUBMITTED','APPROVED','BLOCKED'], index: true },
  registrationCategories: { type: String, trim: true, maxlength: 1000 },
  registrationHistory: [{ _id: false, from: String, to: String, note: String, at: Date, by: { type: Schema.Types.ObjectId, ref: 'User' }, byName: String }],
  /* GST state code (two digits). Read from the GSTIN when there is one; kept for
     unregistered suppliers. Decides CGST+SGST vs IGST on purchases. */
  stateCode: String,
  alternatePhone: String,
  /* MSME category as registered (Non-MSME, MSME-Manufacturing (Small) …) and the Udyam number:
     payments to micro and small enterprises are due within 45 days (MSMED Act). */
  msmeCategory: String,
  udyamNumber: String,
  /* TDS section the supplier falls under (206AA, 194C, No deduction …) — for Accounts. */
  tdsSection: String,
  /* The terms as agreed ("100% Advance", "45 Days from the Date of Invoice", "As Per PO").
     paymentTermDays stays the number bills are due on; blank means "as on the PO". */
  paymentTerms: String,
  advancePercent: { type: Number, min: 0, max: 100 },
  deliveryLeadTime: String,
  /* The buyer who looks after this supplier. */
  buyerName: String,
  /* Where payments go. Changes are audited like every other field (crudRouter). */
  bankAccountNumber: String,
  bankIfsc: String,
  bankName: String,
  payableAccount: { type: Schema.Types.ObjectId, ref: 'Account' },
  outstanding: money(0),
  rating: { type: Number, min: 0, max: 5, default: 0 },
  onTimeDeliveryPct: { type: Number, default: 0 },
  qualityRejectPct: { type: Number, default: 0 }
});
supplierSchema.pre('validate',function(){if(this.isNew&&!this.registrationStatus)this.registrationStatus='DRAFT';});
supplierSchema.index({ code: 1 }, { unique: true });
supplierSchema.index({ name: 'text', code: 'text' });
export const Supplier = model('Supplier', supplierSchema);


/*
 * Raw-material groups — the Item Master's counterpart of the Product Master's
 * groups. `code` is the middle part of the item code: group TRF gives
 * RM-TRF-0001, RM-TRF-0002 … (services/itemCodes.js continues an existing
 * series from its highest number, so it matches codes already in use).
 */
export const MaterialGroup = model('MaterialGroup', makeSchema({
  code: { type: String, required: true, unique: true, uppercase: true, trim: true, match: [/^[A-Z0-9]{2,8}$/, 'Group code: 2–8 letters or digits, e.g. TRF'] },
  name: { type: String, required: true, trim: true, maxlength: 80 },
  description: { type: String, trim: true, maxlength: 300 },
  /* Code prefix, normally RM. Codes are <prefix>-<code>-<number>. */
  codePrefix: { type: String, default: 'RM', uppercase: true, trim: true, match: [/^[A-Z0-9]{1,6}$/, 'Prefix: 1–6 letters or digits'] },
  digits: { type: Number, default: 4, min: 3, max: 8 },
  sortOrder: { type: Number, default: 0 },
}));


