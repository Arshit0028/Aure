import mongoose from 'mongoose';

const { Schema, model, models } = mongoose;
const oid = (ref, opts = {}) => ({ type: Schema.Types.ObjectId, ref, ...opts });

/* ------------------------------------------------------------------ *
 * Shared sub-schemas
 * ------------------------------------------------------------------ */

/** One row in a document's status history. Append-only — never edited, never removed. */
export const statusEventSchema = new Schema({
  from: String,
  to: { type: String, required: true },
  at: { type: Date, default: Date.now },
  by: oid('User'),
  byName: String,
  reason: String,
  meta: Schema.Types.Mixed
}, { _id: false });

/** A file living in the existing Files/Cloudinary service, attached to any sales document. */
export const attachmentRefSchema = new Schema({
  file: oid('FileAsset', { required: true }),
  name: String,
  mimeType: String,
  size: Number,
  /** ANNEXURE files are merged into the outgoing quotation PDF; others ride along as attachments. */
  kind: { type: String, enum: ['ANNEXURE', 'DRAWING', 'CERTIFICATE', 'PO_COPY', 'DATASHEET', 'BOM', 'COSTING', 'OTHER'], default: 'OTHER' },
  /**
   * What this file is, commercially. Separate from `kind`, which says what it
   * is structurally: a spreadsheet can be a BOM the customer should see or a
   * costing sheet they must never see, and the file extension says nothing
   * about which.
   */
  category: {
    type: String,
    enum: ['TECHNICAL', 'COMMERCIAL', 'BOM', 'DRAWING', 'OTHER'],
    default: 'OTHER'
  },
  /*
   * Who may see it.
   *
   * INTERNAL is the default, deliberately. A file whose audience nobody has
   * decided yet must not leave the building — defaulting the other way means
   * one forgotten toggle puts a costing sheet in a customer's inbox, and that
   * is not a mistake you get to take back.
   */
  visibility: { type: String, enum: ['INTERNAL', 'CLIENT'], default: 'INTERNAL', index: true },
  includeInPdf: { type: Boolean, default: false },
  sortOrder: { type: Number, default: 0 },
  uploadedBy: oid('User'),
  uploadedAt: { type: Date, default: Date.now }
}, { _id: true });

/* ------------------------------------------------------------------ *
 * Company profile — letterhead, GST, bank details, signature
 * ------------------------------------------------------------------ */

const bankAccountSchema = new Schema({
  label: { type: String, default: 'Primary' },
  bankName: String,
  branch: String,
  accountName: String,
  accountNumber: String,
  ifsc: String,
  swift: String,
  upiId: String,
  isDefault: { type: Boolean, default: false }
}, { _id: true });

const companyProfileSchema = new Schema({
  key: { type: String, default: 'DEFAULT', unique: true, index: true },
  legalName: { type: String, required: true },
  tradeName: String,
  /** Shown under the company name in outgoing email. Not printed on the PDF. */
  tagline: String,
  logoUrl: String,
  letterheadUrl: String,
  signatureImageUrl: String,
  signatoryName: String,
  signatoryDesignation: String,
  address: {
    line1: String, line2: String, city: String, state: String,
    stateCode: String, pincode: String, country: { type: String, default: 'India' }
  },
  gstin: String,
  pan: String,
  cin: String,
  tan: String,
  msmeNumber: String,
  phone: String,
  altPhone: String,
  email: String,
  website: String,
  bankAccounts: [bankAccountSchema],
  /** Default T&C blocks pulled into new quotations. Editable per document afterwards. */
  defaultTerms: [{ heading: String, body: String, sortOrder: Number }],
  declaration: { type: String, default: 'We declare that this quotation shows the actual price of the goods described and that all particulars are true and correct.' },
  pdfAccentColor: { type: String, default: '#B45309' },
  /** Fallback sign-off when the sender has no designation of their own. */
  emailSignature: String,
  /** Seeds the advance percentage on a proforma raised from an accepted quotation. */
  defaultAdvancePercent: { type: Number, default: 0 },
  /** Confirming a sales order (services/orderPolicy.js). Changed only through /sales/config/order-policy. */
  orderPolicy: {
    requireCommitmentToConfirm: { type: Boolean, default: true },
    /* Off by default: orders have been confirmed without being sent for approval. */
    requireApprovalToConfirm: { type: Boolean, default: false },
    note: String,
    updatedBy: oid('User'),
    updatedAt: Date
  }
}, { timestamps: true });

/* ------------------------------------------------------------------ *
 * Terms & conditions library
 * ------------------------------------------------------------------ */

const termsTemplateSchema = new Schema({
  /* Unique per version, not alone: v2 of TC-STD shares its code with v1 (index below). */
  code: { type: String, required: true, index: true },
  name: { type: String, required: true },
  appliesTo: [{ type: String, enum: ['Quotation', 'ProformaInvoice', 'SalesOrder'] }],
  description: String,
  /** Product Master groups (A–F) this template is the default for (services/quotationTerms.js). */
  productGroups: [String],
  /**
   * Numbered clauses printed under "Terms & Conditions" on the PDF. `key` ties a clause on a
   * quotation back to its template clause, so a change made on the quotation is recorded as a
   * deviation. `mandatory`: it cannot be left off a quotation. `editable`: Sales may word it
   * differently on a quotation (recorded as a deviation); a fixed clause prints as approved.
   * Bodies may use {{terms.<variable>}}, {{plant.*}} and {{doc.*}} placeholders.
   */
  clauses: [{ key: String, category: String, heading: String, body: String, sortOrder: Number, mandatory: Boolean, editable: { type: Boolean, default: true } }],
  /**
   * The values a quotation fills in — advance %, delivery weeks, warranty months … — each with
   * the standard value and the range Sales may offer without breaking the template. Offering a
   * value other than the standard is recorded on the quotation as a deviation.
   */
  variables: [{
    _id: false,
    key: { type: String, required: true }, label: String,
    type: { type: String, enum: ['number', 'percent', 'days', 'weeks', 'months', 'text'], default: 'number' },
    default: Schema.Types.Mixed, min: Number, max: Number, help: String,
  }],
  /** The three headline terms, kept separate because they print above the clause list. */
  paymentTerms: String,
  deliveryTerms: String,
  warrantyTerms: String,
  isDefault: { type: Boolean, default: false },
  isActive: { type: Boolean, default: true },

  /* -------------------------- Version control --------------------------- *
   * A template is edited over years; a quotation is a document from one day.
   * Without a version the two are indistinguishable, and "which terms did we
   * actually send in March" has no answer.
   * --------------------------------------------------------------------- */
  version: { type: Number, default: 1 },
  supersedes: oid('SalesTermsTemplate'),
  changeReason: String,
  status: { type: String, enum: ['DRAFT', 'PENDING', 'APPROVED'], default: 'DRAFT', index: true },
  submittedBy: oid('User'),
  submittedAt: Date,
  approvedBy: oid('User'),
  approvedAt: Date,
  /** Approved by the administrator who drafted or submitted it (no one else could); the reason is kept. */
  selfApproved: Boolean,
  selfApprovalReason: String,
  /** Sent back by the approver: the reason stays on the draft until it is submitted again. */
  rejection: { by: oid('User'), byName: String, at: Date, reason: String },
  /** Retired templates are never offered for new quotations; quotations issued under them keep their copy. */
  retiredAt: Date,
  retiredBy: oid('User'),
  createdBy: oid('User'),
  /** Terms negotiated with one customer, offered ahead of the general default. */
  customer: oid('Customer', { index: true })
}, { timestamps: true });

termsTemplateSchema.index({ code: 1, version: 1 }, { unique: true, name: 'code_version_unique' });

/* ------------------------------------------------------------------ *
 * Follow-up — the call/meeting/task layer on a Lead
 * ------------------------------------------------------------------ */

const followUpSchema = new Schema({
  number: { type: String, unique: true, index: true },
  lead: oid('Lead', { required: true, index: true }),
  customer: oid('Customer', { index: true }),
  type: { type: String, enum: ['CALL', 'MEETING', 'EMAIL', 'SITE_VISIT', 'DEMO', 'WHATSAPP', 'TASK', 'NOTE'], default: 'CALL' },
  direction: { type: String, enum: ['INBOUND', 'OUTBOUND'], default: 'OUTBOUND' },
  subject: { type: String, required: true },
  notes: String,
  outcome: { type: String, enum: ['INTERESTED', 'NOT_INTERESTED', 'NO_RESPONSE', 'CALL_BACK', 'QUOTE_REQUESTED', 'LOST', 'CONVERTED', 'PENDING'], default: 'PENDING' },
  scheduledAt: { type: Date, index: true },
  completedAt: Date,
  durationMinutes: Number,
  nextFollowUpAt: { type: Date, index: true },
  owner: oid('User', { required: true, index: true }),
  participants: [oid('User')],
  contactName: String,
  contactPhone: String,
  contactEmail: String,
  status: { type: String, enum: ['PLANNED', 'DONE', 'OVERDUE', 'CANCELLED'], default: 'PLANNED', index: true },
  statusHistory: [statusEventSchema],
  /* Calendar (services/followUps.js). Overdue is worked out from scheduledAt, not stored. */
  priority: { type: String, enum: ['LOW', 'NORMAL', 'HIGH', 'URGENT'], default: 'NORMAL', index: true },
  /** Remind the owner this many minutes before scheduledAt; reminderAt is derived and reset on reschedule. */
  reminderMinutes: { type: Number, min: 0, max: 10080 },
  reminderAt: Date,
  reminderSentAt: Date,
  /** The step agreed at the end of this one ("send revised drawing by Friday"). */
  nextAction: { type: String, maxlength: 300 },
  /** What was said when it was done — kept apart from the planning notes. */
  completionNotes: { type: String, maxlength: 2000 },
  cancelReason: { type: String, maxlength: 300 },
  rescheduled: [{ _id: false, from: Date, to: Date, reason: String, by: oid('User'), byName: String, at: Date }],
  attachments: [attachmentRefSchema],
  createdBy: oid('User'),
  updatedBy: oid('User'),
  deletedAt: { type: Date, default: null, index: true },
  deletedBy: oid('User')
}, { timestamps: true });

followUpSchema.index({ lead: 1, scheduledAt: -1 });
followUpSchema.index({ owner: 1, status: 1, nextFollowUpAt: 1 });
followUpSchema.index({ owner: 1, scheduledAt: 1 });
followUpSchema.index({ status: 1, reminderAt: 1 });

/* ------------------------------------------------------------------ *
 * Customer response — accept / reject / revision request
 * ------------------------------------------------------------------ */

const customerResponseSchema = new Schema({
  quotation: oid('Quotation', { required: true, index: true }),
  rootQuotation: oid('Quotation', { index: true }),
  lead: oid('Lead', { index: true }),
  customer: oid('Customer', { index: true }),
  revisionNo: Number,
  action: { type: String, enum: ['ACCEPTED', 'REJECTED', 'REVISION_REQUESTED'], required: true },
  /** PORTAL = customer clicked the link in the email. INTERNAL = salesperson recorded it on their behalf. */
  channel: { type: String, enum: ['PORTAL', 'INTERNAL', 'EMAIL_REPLY', 'PHONE'], default: 'PORTAL' },
  comments: String,
  requestedChanges: [{ field: String, current: String, requested: String, note: String }],
  rejectionReason: { type: String, enum: ['PRICE', 'DELIVERY_TIME', 'SPECIFICATION', 'PAYMENT_TERMS', 'COMPETITOR', 'PROJECT_DROPPED', 'OTHER'] },
  competitorName: String,
  competitorPrice: Number,
  poNumber: String,
  poDate: Date,
  poAttachment: attachmentRefSchema,
  respondedAt: { type: Date, default: Date.now },
  respondentName: String,
  respondentEmail: String,
  ipAddress: String,
  userAgent: String,
  recordedBy: oid('User'),
  emailLog: oid('EmailLog')
}, { timestamps: true });

customerResponseSchema.index({ rootQuotation: 1, createdAt: -1 });

/* ------------------------------------------------------------------ *
 * Email log — outbound mail with open/click tracking
 * ------------------------------------------------------------------ */

const emailLogSchema = new Schema({
  // Optional for historic records; new National messages always carry their owning plant.
  plant: oid('Plant', { index: true }),
  number: { type: String, unique: true, index: true },
  module: { type: String, default: 'sales' },
  /* Round 120 added every document a notification mail was about (ApprovalRequest, MaterialRequest, WorkOrder,
     GatePass…); those mails stopped in round 121 and the values stay for the rows already logged. Round 122's document
     mails log against SalesOrder, SalesInvoice, Shipment and Rfq (services/mail/documentMail.js). */
  entityType: { type: String, enum: ['Quotation', 'ProformaInvoice', 'SalesOrder', 'SalesInvoice', 'Lead', 'PurchaseOrder', 'VendorBill', 'FinancialObligation', 'NationalProject', 'User',
    'ApprovalRequest', 'Bom', 'Complaint', 'CostingRequest', 'DeliveryChallan', 'GatePass', 'Grn', 'Inspection', 'Item',
    'MaterialRequest', 'Ncr', 'Rfq', 'Shipment', 'StockCheck', 'StoreRequisition', 'WorkOrder'], required: true, index: true },
  entityId: { type: Schema.Types.ObjectId, required: true, index: true },
  entityNumber: String,
  lead: oid('Lead', { index: true }),
  customer: oid('Customer', { index: true }),
  to: [{ type: String, required: true }],
  cc: [String],
  bcc: [String],
  replyTo: String,
  fromAddress: String,
  fromName: String,
  subject: { type: String, required: true },
  bodyHtml: String,
  bodyText: String,
  templateCode: String,
  attachments: [{ filename: String, size: Number, file: oid('FileAsset'), source: { type: String, enum: ['GENERATED_PDF', 'ANNEXURE', 'MANUAL', 'UPLOADED_ATTACHMENT'] } }],
  status: { type: String, enum: ['QUEUED', 'SENDING', 'SENT', 'FAILED', 'BOUNCED'], default: 'QUEUED', index: true },
  providerMessageId: String,
  providerResponse: String,
  error: String,
  attempts: { type: Number, default: 0 },
  queuedAt: { type: Date, default: Date.now },
  sentAt: Date,
  /** Opaque token embedded in the tracking pixel and every portal link in this mail. */
  trackingToken: { type: String, index: true },
  firstOpenedAt: Date,
  lastOpenedAt: Date,
  openCount: { type: Number, default: 0 },
  firstClickedAt: Date,
  clickCount: { type: Number, default: 0 },
  clicks: [{ url: String, at: Date, ip: String, userAgent: String }],
  opens: [{ at: Date, ip: String, userAgent: String }],
  sentBy: oid('User', { index: true }),
  createdBy: oid('User')
}, { timestamps: true });

emailLogSchema.index({ entityType: 1, entityId: 1, createdAt: -1 });

/* ------------------------------------------------------------------ *
 * Proforma invoice
 * ------------------------------------------------------------------ */

const piLineSchema = new Schema({
  item: oid('Item'),
  description: String,
  hsnCode: String,
  quantity: { type: Number, required: true, min: 0 },
  uom: oid('Uom'),
  rate: { type: Number, required: true, min: 0 },
  discountPercent: { type: Number, default: 0 },
  discountAmount: { type: Number, default: 0 },
  taxRate: { type: Number, default: 0 },
  cgst: { type: Number, default: 0 },
  sgst: { type: Number, default: 0 },
  igst: { type: Number, default: 0 },
  taxAmount: { type: Number, default: 0 },
  lineTotal: { type: Number, default: 0 },
  deliveryDays: Number,
  remarks: String
}, { _id: true });

const proformaInvoiceSchema = new Schema({
  warrantyTerms: String,
  warrantyMonths: { type: Number, min: 0, max: 1200, validate: Number.isInteger },
  number: { type: String, unique: true, index: true },
  date: { type: Date, default: Date.now },
  validUntil: Date,
  lead: oid('Lead', { index: true }),
  customer: oid('Customer', { required: true, index: true }),
  quotation: oid('Quotation', { index: true }),
  rootQuotation: oid('Quotation', { index: true }),
  customerResponse: oid('CustomerResponse'),
  /** AUTO = generated the moment the quotation was accepted. */
  origin: { type: String, enum: ['AUTO_FROM_QUOTATION', 'MANUAL'], default: 'AUTO_FROM_QUOTATION' },
  billingAddress: Schema.Types.Mixed,
  shippingAddress: Schema.Types.Mixed,
  /* Where the delivery address came from (LEAD / QUOTATION / CUSTOMER), or EDITED once Sales
     changed it on the PI — so the PI page can say which. */
  shippingAddressFrom: String,
  placeOfSupply: String,
  customerGstin: String,
  currency: { type: String, default: 'INR' },
  exchangeRate: { type: Number, default: 1 },
  lines: [piLineSchema],
  subTotal: { type: Number, default: 0 },
  discountTotal: { type: Number, default: 0 },
  taxableValue: { type: Number, default: 0 },
  cgstTotal: { type: Number, default: 0 },
  sgstTotal: { type: Number, default: 0 },
  igstTotal: { type: Number, default: 0 },
  taxTotal: { type: Number, default: 0 },
  freightCharges: { type: Number, default: 0 },
  packingCharges: { type: Number, default: 0 },
  otherCharges: { type: Number, default: 0 },
  roundOff: { type: Number, default: 0 },
  grandTotal: { type: Number, default: 0 },
  amountInWords: String,
  advancePercent: { type: Number, default: 0 },
  advanceAmount: { type: Number, default: 0 },
  advanceReceived: { type: Number, default: 0 },
  /* Posted receipts against the quotation this proforma was raised from (in the books).
     advanceReceived above is what was noted on the proforma before receipts moved to the quotation. */
  advanceBooked: { type: Number, default: 0 },
  paymentTerms: String,
  deliveryTerms: String,
  terms: [{ heading: String, body: String, sortOrder: Number }],
  bankAccount: Schema.Types.Mixed,
  notes: String,
  status: {
    type: String,
    enum: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'SENT', 'PARTIALLY_PAID', 'PAID', 'CONVERTED', 'CANCELLED', 'EXPIRED'],
    default: 'DRAFT', index: true
  },
  statusHistory: [statusEventSchema],
  approval: {
    status: { type: String, enum: ['NOT_REQUIRED', 'PENDING', 'APPROVED', 'REJECTED', 'CHANGES_REQUESTED'], default: 'NOT_REQUIRED' },
    request: oid('ApprovalRequest'),
    currentStep: Number,
    approvedAt: Date,
    approvedBy: oid('User')
  },
  sentAt: Date,
  lastEmail: oid('EmailLog'),
  emailCount: { type: Number, default: 0 },
  pdfFile: oid('FileAsset'),
  pdfGeneratedAt: Date,
  salesOrder: oid('SalesOrder', { index: true }),
  attachments: [attachmentRefSchema],
  owner: oid('User', { index: true }),
  createdBy: oid('User'),
  updatedBy: oid('User'),
  cancelledAt: Date,
  cancelledBy: oid('User'),
  cancelReason: String,
  deletedAt: { type: Date, default: null, index: true },
  deletedBy: oid('User')
}, { timestamps: true });

proformaInvoiceSchema.index({ customer: 1, status: 1, date: -1 });

/* ------------------------------------------------------------------ *
 * Production / Store handoff
 * ------------------------------------------------------------------ */

const handoffSchema = new Schema({
  number: { type: String, unique: true, index: true },
  salesOrder: oid('SalesOrder', { required: true, index: true }),
  salesOrderNumber: String,
  lead: oid('Lead', { index: true }),
  customer: oid('Customer', { index: true }),
  target: { type: String, enum: ['PRODUCTION', 'STORE'], required: true, index: true },
  /** AUTO handoffs are raised by the sales-order confirmation hook; MANUAL ones by planning. */
  trigger: { type: String, enum: ['AUTO_ON_CONFIRM', 'MANUAL'], default: 'AUTO_ON_CONFIRM' },
  lines: [{
    item: oid('Item'),
    description: String,
    quantity: Number,
    uom: oid('Uom'),
    requiredBy: Date,
    /** Set when this line is make-to-order and a work order was raised. */
    workOrder: oid('WorkOrder'),
    /** Set when the line is served from existing stock via a reservation. */
    reservation: oid('StockReservation'),
    availableQty: Number,
    shortfallQty: Number,
    stockQty: Number,
    /** What the customer agreed to, carried from the quotation line. */
    specification: String,
    /** Set when the store raises a material request against this line. */
    materialRequest: oid('MaterialRequest'),
    fulfilment: { type: String, enum: ['MAKE', 'STOCK', 'PARTIAL', 'UNRESOLVED'], default: 'UNRESOLVED' }
  }],
  /**
   * Drawings, GTPs and specifications carried from the order.
   *
   * Production works from these. Re-attaching them by hand is how the wrong revision of a
   * drawing reaches the shop floor, so they travel with the handoff rather than being looked
   * up from the quotation later.
   */
  attachments: [attachmentRefSchema],
  quotation: oid('Quotation'),
  customerPoNumber: String,
  workOrders: [oid('WorkOrder')],
  materialRequests: [oid('MaterialRequest')],
  reservations: [oid('StockReservation')],
  warehouse: oid('Warehouse'),
  priority: { type: String, enum: ['LOW', 'NORMAL', 'HIGH', 'URGENT'], default: 'NORMAL' },
  requiredBy: Date,
  status: { type: String, enum: ['PENDING', 'ACKNOWLEDGED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'], default: 'PENDING', index: true },
  statusHistory: [statusEventSchema],
  acknowledgedAt: Date,
  acknowledgedBy: oid('User'),
  completedAt: Date,
  notes: String,
  error: String,
  createdBy: oid('User')
}, { timestamps: true });

handoffSchema.index({ salesOrder: 1, target: 1 });

/* ------------------------------------------------------------------ *
 * Lead timeline event — the materialised 360° feed
 * ------------------------------------------------------------------ */

const leadEventSchema = new Schema({
  lead: oid('Lead', { required: true, index: true }),
  customer: oid('Customer', { index: true }),
  /** Groups the event in the timeline filter rail. */
  category: {
    type: String,
    enum: ['LEAD', 'FOLLOW_UP', 'QUOTATION', 'REVISION', 'APPROVAL', 'EMAIL', 'RESPONSE', 'PROFORMA', 'ORDER', 'HANDOFF', 'PRODUCTION', 'INVOICE', 'PAYMENT', 'ATTACHMENT', 'SYSTEM'],
    required: true, index: true
  },
  action: { type: String, required: true },
  title: { type: String, required: true },
  body: String,
  entityType: String,
  entityId: Schema.Types.ObjectId,
  entityNumber: String,
  /** Rendered as a status chip on the timeline card. */
  badge: String,
  amount: Number,
  currency: { type: String, default: 'INR' },
  actor: oid('User'),
  actorName: String,
  actorRole: String,
  occurredAt: { type: Date, default: Date.now, index: true },
  meta: Schema.Types.Mixed,
  /** Timeline entries are never edited; a correction is a new event. */
  isSystem: { type: Boolean, default: false }
}, { timestamps: true });

leadEventSchema.index({ lead: 1, occurredAt: -1 });
leadEventSchema.index({ lead: 1, category: 1, occurredAt: -1 });

/* ------------------------------------------------------------------ *
 * Notification
 * ------------------------------------------------------------------ */

const notificationSchema = new Schema({
  // Project reminders are visible only inside the selected National workspace.
  plant: oid('Plant'),
  recipient: oid('User', { required: true, index: true }),
  module: { type: String, default: 'sales' },
  type: { type: String, required: true },
  title: { type: String, required: true },
  body: String,
  severity: { type: String, enum: ['INFO', 'SUCCESS', 'WARNING', 'CRITICAL'], default: 'INFO' },
  /* How urgently to act. Derived from severity unless the event says otherwise. */
  priority: { type: String, enum: ['LOW', 'NORMAL', 'HIGH', 'URGENT'], default: 'NORMAL' },
  /* Same event about the same record while still unread = one row, counted. */
  dedupeKey: String,
  repeatCount: { type: Number, default: 1 },
  lastOccurredAt: Date,
  entityType: String,
  entityId: Schema.Types.ObjectId,
  entityNumber: String,
  link: String,
  lead: oid('Lead'),
  isRead: { type: Boolean, default: false, index: true },
  readAt: Date,
  emailSent: { type: Boolean, default: false },
  createdBy: oid('User')
}, { timestamps: true });

notificationSchema.index({ recipient: 1, isRead: 1, createdAt: -1 });
notificationSchema.index({ recipient: 1, plant: 1, isRead: 1, createdAt: -1 });
/* The bell lists a person's latest notifications, read or not, newest first: without this the
   database sorts all of that person's history on every screen (it grows every day). */
notificationSchema.index({ recipient: 1, createdAt: -1 });
/* At most one UNREAD row per person per event-and-record. Read rows leave the
   index, so the same event later notifies again. Rows written before this
   change have no dedupeKey and are not indexed. */
notificationSchema.index({ recipient: 1, dedupeKey: 1 }, { unique: true, partialFilterExpression: { isRead: false, dedupeKey: { $type: 'string' } }, name: 'one_unread_per_event' });

/* ------------------------------------------------------------------ *
 * Exports — guarded so hot reload does not recompile models
 * ------------------------------------------------------------------ */

/**
 * Model registration.
 *
 * `compile` reuses an already-registered model rather than recompiling — that is what makes
 * hot reload survivable. But reuse has a sharp edge: if your repo already owns a model of
 * the same name, this module silently binds to *that* schema instead of the one above, and
 * every write here is validated against a schema that knows nothing about sales. The
 * warning below is there because that failure is otherwise invisible until a required field
 * you have never heard of rejects a save.
 *
 * Three models carry names that commonly already exist in an ERP — a company profile, a
 * terms library, a notification feed. Those are registered under a `Sales` prefix so they
 * cannot collide with yours. The exported binding keeps its plain name, so nothing that
 * imports them changes.
 *
 * The rest keep their plain names because routes look them up by string through
 * `load('ProformaInvoice')` and `mongoose.models[entityType]`.
 */
const compile = (name, schema, { owned = false } = {}) => {
  if (models[name]) {
    if (owned) {
      console.warn(
        `[sales-v2] A model named "${name}" was already registered before this module loaded.\n` +
        '           The sales module is now bound to that schema, not its own. Writes will be\n' +
        '           validated against fields it does not set. Rename one of the two.'
      );
    }
    return models[name];
  }
  return model(name, schema);
};

export const CompanyProfile   = compile('SalesCompanyProfile', companyProfileSchema);
export const TermsTemplate    = compile('SalesTermsTemplate', termsTemplateSchema);
export const Notification     = compile('SalesNotification', notificationSchema);

export const FollowUp         = compile('FollowUp', followUpSchema, { owned: true });
export const CustomerResponse = compile('CustomerResponse', customerResponseSchema, { owned: true });
export const EmailLog         = compile('EmailLog', emailLogSchema, { owned: true });
export const ProformaInvoice  = compile('ProformaInvoice', proformaInvoiceSchema, { owned: true });
export const Handoff          = compile('Handoff', handoffSchema, { owned: true });
export const LeadEvent        = compile('LeadEvent', leadEventSchema, { owned: true });

