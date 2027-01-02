import mongoose from 'mongoose';
import { makeSchema, model } from './base.js';

const { Schema } = mongoose;
const oid = (ref, required = false) => ({ type: Schema.Types.ObjectId, ref, ...(required ? { required: true } : {}) });

/**
 * Enterprise Finance Portal Models (Plant-Isolated, Immutable, No Routine Hard-Deletes).
 *
 * All collections carry `plant: ObjectId ref 'Plant'` (required), so `tenancy/plantScope.js`
 * automatically enforces plant-level isolation on every query, aggregate, save and insertMany.
 */

export const FINANCE_FOLDER_CATEGORIES = Object.freeze([
  Object.freeze({ code: 'BANK_GUARANTEES', label: 'Bank Guarantees (ABG, PBG and Others)', order: 1 }),
  Object.freeze({ code: 'PURCHASE_ORDERS_CONTRACTS', label: 'Purchase Orders & Contracts', order: 2 }),
  Object.freeze({ code: 'INVOICES_PAYMENTS', label: 'Invoices & Payment Records', order: 3 }),
  Object.freeze({ code: 'INSURANCE_SECURITIES', label: 'Insurance & Securities', order: 4 }),
  Object.freeze({ code: 'FINANCIAL_APPROVALS', label: 'Financial Approvals', order: 5 }),
  Object.freeze({ code: 'CORRESPONDENCE', label: 'Correspondence', order: 6 }),
  Object.freeze({ code: 'OTHER_DOCUMENTS', label: 'Other Documents', order: 7 }),
]);

export const FINANCE_CATEGORY_CODES = Object.freeze(FINANCE_FOLDER_CATEGORIES.map((c) => c.code));
export const FINANCE_CATEGORY_LABEL = Object.freeze(Object.fromEntries(FINANCE_FOLDER_CATEGORIES.map((c) => [c.code, c.label])));

export const INSTRUMENT_TYPES = Object.freeze([
  'ABG',
  'PBG',
  'EMD',
  'RETENTION_BG',
  'LC',
  'INSURANCE_BOND',
  'CONTRACT_OBLIGATION',
  'OTHER_BG',
]);

export const OBLIGATION_STATUSES = Object.freeze([
  'UPCOMING',
  'ACTIVE',
  'EXPIRING_SOON',
  'EXPIRED',
  'EXTENDED',
  'RELEASED',
  'INVOKED',
]);

export const DOCUMENT_SOURCE_KINDS = Object.freeze([
  'BUSINESS_DOCUMENT',
  'NATIONAL_PROJECT_DOCUMENT',
  'FILE_ASSET',
  'FINANCE_VAULT',
]);

export const REMINDER_TRACKS = Object.freeze([
  'EXPIRY',
  'CLAIM_EXPIRY',
  'RENEWAL',
  'CONTRACT_OBLIGATION',
]);

export const DEFAULT_REMINDER_DAYS = Object.freeze([90, 60, 30, 15, 7, 3, 1]);

/** Blocks permanent routine deletion on business-critical financial collections. */
function forbidHardDelete(schema, label) {
  const err = () => Object.assign(
    new Error(`Permanent deletion of ${label} is forbidden. Archive or supersede records with an audit reason instead.`),
    { status: 403, statusCode: 403, expose: true, code: 'FINANCE_DELETE_FORBIDDEN' },
  );
  for (const op of ['deleteOne', 'deleteMany', 'findOneAndDelete']) {
    schema.pre(op, function blockDelete() {
      if (this.getOptions?.()?.allowMaintenanceDelete === true) return;
      throw err();
    });
  }
}

/* -------------------------------------------------------------------------- *
 * 1. FinanceFolder — Plant / Customer / Order or Project / Category hierarchy
 * -------------------------------------------------------------------------- */
const financeFolderSchema = makeSchema({
  plant: { ...oid('Plant', true), index: true },
  plantCode: { type: String, required: true, trim: true, uppercase: true, maxlength: 30 },
  plantName: { type: String, required: true, trim: true, maxlength: 140 },
  customer: oid('Customer'),
  customerKey: { type: String, required: true, trim: true, maxlength: 120, index: true },
  customerName: { type: String, required: true, trim: true, maxlength: 200 },
  entityType: { type: String, enum: ['SalesOrder', 'NationalProject'], required: true, index: true },
  entityId: { type: Schema.Types.ObjectId, required: true, index: true },
  entityNumber: { type: String, required: true, trim: true, maxlength: 80, index: true },
  entityTitle: { type: String, trim: true, maxlength: 240 },
  category: { type: String, enum: FINANCE_CATEGORY_CODES, required: true, index: true },
  categoryLabel: { type: String, required: true, maxlength: 100 },
  path: { type: String, required: true, maxlength: 400 },
  documentCount: { type: Number, default: 0, min: 0 },
  latestUploadAt: Date,
  archivedAt: Date,
  archivedBy: oid('User'),
  archiveReason: String,
});
financeFolderSchema.index({ plant: 1, entityType: 1, entityId: 1, category: 1 }, { unique: true });
financeFolderSchema.index({ plant: 1, customerKey: 1, entityNumber: 1, category: 1 });
forbidHardDelete(financeFolderSchema, 'Finance folders');
export const FinanceFolder = model('FinanceFolder', financeFolderSchema);

/* -------------------------------------------------------------------------- *
 * 2. FinanceDocument — Immutable versioned vault & synced source references
 * -------------------------------------------------------------------------- */
const financeFileRefSchema = new Schema({
  name: { type: String, required: true, maxlength: 220 },
  originalName: { type: String, maxlength: 255 },
  mimeType: { type: String, required: true, maxlength: 120 },
  ext: { type: String, required: true, maxlength: 16 },
  bytes: { type: Number, required: true, min: 1 },
  sha256: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
  storage: { type: String, enum: ['cloudinary', 'gridfs', 'mongo-buffer', 'local', 'reference'], required: true },
  storageId: { type: Schema.Types.ObjectId },
  publicId: String,
  verifiedAt: Date,
  flags: { type: [String], default: [] },
}, { _id: false });

export const IMMUTABLE_FINANCE_DOC_FIELDS = Object.freeze([
  'plant', 'folder', 'entityType', 'entityId', 'sourceKind', 'sourceId',
  'documentKey', 'version', 'supersedes', 'file', 'uploadedBy',
]);

const financeDocumentSchema = makeSchema({
  plant: { ...oid('Plant', true), index: true },
  folder: { ...oid('FinanceFolder', true), index: true },
  customer: oid('Customer'),
  customerKey: { type: String, required: true, index: true },
  customerName: { type: String, required: true, maxlength: 200 },
  entityType: { type: String, enum: ['SalesOrder', 'NationalProject'], required: true, index: true },
  entityId: { type: Schema.Types.ObjectId, required: true, index: true },
  entityNumber: { type: String, required: true, maxlength: 80, index: true },
  category: { type: String, enum: FINANCE_CATEGORY_CODES, required: true, index: true },
  subType: { type: String, trim: true, uppercase: true, maxlength: 40, default: 'OTHER' },

  /* Secure reference to original file — avoids binary duplication while guaranteeing traceability. */
  sourceKind: { type: String, enum: DOCUMENT_SOURCE_KINDS, required: true, index: true },
  sourceId: { type: Schema.Types.ObjectId, required: true, index: true },
  sourceModel: { type: String, maxlength: 60 },
  sourceDocType: { type: String, maxlength: 60 },
  sourceRevision: { type: Number, default: 1 },

  /* Immutable versioning within the Finance Vault. */
  documentKey: { type: String, required: true, maxlength: 140, index: true },
  version: { type: Number, required: true, default: 1, min: 1 },
  isLatest: { type: Boolean, default: true, index: true },
  supersedes: oid('FinanceDocument'),
  supersededBy: oid('FinanceDocument'),
  status: { type: String, enum: ['ACTIVE', 'SUPERSEDED', 'ARCHIVED'], default: 'ACTIVE', index: true },

  title: { type: String, required: true, trim: true, maxlength: 200 },
  referenceNumber: { type: String, trim: true, maxlength: 80, index: true },
  documentDate: Date,
  tags: { type: [String], default: [] },
  notes: { type: String, maxlength: 2000 },
  file: { type: financeFileRefSchema, required: true },

  linkedObligation: oid('FinancialObligation'),
  uploadedBy: oid('User'),
  uploadedByName: String,
  syncedAt: { type: Date, default: Date.now },
  archivedAt: Date,
  archivedBy: oid('User'),
  archiveReason: String,
});

financeDocumentSchema.index(
  { plant: 1, sourceKind: 1, sourceId: 1 },
  { unique: true, name: 'uniq_finance_doc_source_ref' },
);
financeDocumentSchema.index({ plant: 1, folder: 1, isLatest: 1, createdAt: -1 });
financeDocumentSchema.index({ plant: 1, entityType: 1, entityId: 1, category: 1, status: 1 });
financeDocumentSchema.index({ plant: 1, 'file.sha256': 1 });

financeDocumentSchema.pre('save', function protectImmutableDocFields() {
  if (this.isNew) return;
  for (const field of IMMUTABLE_FINANCE_DOC_FIELDS) {
    if (this.isModified(field)) {
      throw Object.assign(
        new Error(`Finance document field "${field}" is immutable. Upload a new version instead.`),
        { status: 409, statusCode: 409, expose: true, code: 'FINANCE_DOC_IMMUTABLE' },
      );
    }
  }
});
for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne']) {
  financeDocumentSchema.pre(op, function protectUpdateDocFields() {
    if (this.getOptions?.()?.allowSystemMigration === true) return;
    const upd = this.getUpdate?.() || {};
    const touched = new Set([
      ...Object.keys(upd).filter((k) => !k.startsWith('$')),
      ...Object.keys(upd.$set || {}),
      ...Object.keys(upd.$unset || {}),
    ]);
    for (const field of IMMUTABLE_FINANCE_DOC_FIELDS) {
      for (const k of touched) {
        if (k === field || k.startsWith(`${field}.`)) {
          throw Object.assign(
            new Error(`Finance document field "${field}" is immutable and cannot be overwritten.`),
            { status: 409, statusCode: 409, expose: true, code: 'FINANCE_DOC_IMMUTABLE' },
          );
        }
      }
    }
  });
}
forbidHardDelete(financeDocumentSchema, 'Finance documents');
export const FinanceDocument = model('FinanceDocument', financeDocumentSchema);

/* -------------------------------------------------------------------------- *
 * 3. FinancialObligation — ABG, PBG, EMD, LC, Insurance & Contractual Terms
 * -------------------------------------------------------------------------- */
const amendmentSchema = new Schema({
  amendmentNo: { type: Number, required: true, min: 1 },
  kind: {
    type: String,
    enum: ['EXTENSION', 'AMOUNT_CHANGE', 'TERMS_UPDATE', 'RELEASE', 'INVOCATION', 'CORRECTION'],
    required: true,
  },
  status: { type: String, enum: ['PENDING_APPROVAL', 'APPROVED', 'REJECTED'], default: 'PENDING_APPROVAL' },
  requestedBy: oid('User', true),
  requestedByName: String,
  requestedAt: { type: Date, default: Date.now },
  reason: { type: String, required: true, maxlength: 1000 },
  changes: { type: Schema.Types.Mixed, required: true },
  beforeSnapshot: Schema.Types.Mixed,
  afterSnapshot: Schema.Types.Mixed,
  document: oid('FinanceDocument'),
  decidedBy: oid('User'),
  decidedByName: String,
  decidedAt: Date,
  decisionNotes: String,
}, { _id: true });

const extensionHistorySchema = new Schema({
  amendmentNo: Number,
  previousExpiryDate: Date,
  newExpiryDate: Date,
  previousClaimExpiryDate: Date,
  newClaimExpiryDate: Date,
  previousAmountDisplay: String,
  newAmountDisplay: String,
  reason: String,
  document: oid('FinanceDocument'),
  approvedBy: oid('User'),
  approvedByName: String,
  approvedAt: { type: Date, default: Date.now },
}, { _id: true });

const complianceFlagSchema = new Schema({
  code: { type: String, required: true, maxlength: 60 },
  severity: { type: String, enum: ['CRITICAL', 'HIGH', 'MEDIUM'], required: true },
  title: { type: String, required: true, maxlength: 160 },
  detail: { type: String, required: true, maxlength: 600 },
  evidence: String,
  detectedAt: { type: Date, default: Date.now },
  resolvedAt: Date,
  resolvedBy: oid('User'),
  resolutionNote: String,
}, { _id: true });

const aiExtractionSchema = new Schema({
  extractedAt: Date,
  provider: String,
  model: String,
  sourceDocument: oid('FinanceDocument'),
  confidence: { type: Number, min: 0, max: 1 },
  fields: Schema.Types.Mixed,
  evidenceQuotes: Schema.Types.Mixed,
  missingFields: { type: [String], default: [] },
  warnings: { type: [String], default: [] },
  encryptedRawExcerpt: String,
}, { _id: false });

const financialObligationSchema = makeSchema({
  plant: { ...oid('Plant', true), index: true },
  obligationNumber: { type: String, required: true, trim: true, maxlength: 60 },
  instrumentType: { type: String, enum: INSTRUMENT_TYPES, required: true, index: true },
  guaranteeNumber: { type: String, trim: true, maxlength: 100 },
  guaranteeNumberKey: { type: String, trim: true, uppercase: true, maxlength: 100, index: true },

  issuingBank: { type: String, trim: true, maxlength: 180 },
  issuingBranch: { type: String, trim: true, maxlength: 180 },
  issuingBankIfsc: { type: String, trim: true, uppercase: true, maxlength: 20 },
  beneficiary: { type: String, trim: true, maxlength: 220 },
  encryptedSensitiveNotes: String, // AES-256-GCM sealed bank contact / account / internal remarks

  customer: oid('Customer'),
  customerKey: { type: String, index: true },
  customerName: { type: String, required: true, trim: true, maxlength: 200 },
  entityType: { type: String, enum: ['SalesOrder', 'NationalProject'], required: true, index: true },
  entityId: { type: Schema.Types.ObjectId, required: true, index: true },
  entityNumber: { type: String, required: true, trim: true, maxlength: 80, index: true },
  entityTitle: { type: String, trim: true, maxlength: 240 },

  /* Exact Decimal128 + exact string minor units (BigInt-safe, zero floating-point inaccuracy). */
  amountDecimal: { type: Schema.Types.Decimal128 },
  amountMinor: { type: String }, // exact integer minor units string (e.g. paise)
  amountDisplay: { type: String }, // canonical fixed-scale string (e.g. "2500000.00")
  currency: { type: String, default: 'INR', uppercase: true, trim: true, maxlength: 6, index: true },
  marginAmountDecimal: { type: Schema.Types.Decimal128 },
  marginAmountMinor: { type: String },
  marginAmountDisplay: { type: String },

  /* Independent date tracking for expiry, claim deadlines, renewals and contractual milestones. */
  issueDate: Date,
  effectiveDate: Date,
  expiryDate: { type: Date, index: true },
  claimExpiryDate: { type: Date, index: true },
  renewalDueDate: { type: Date, index: true },
  contractualDeadline: { type: Date, index: true },

  contractualTerms: { type: String, maxlength: 4000 },
  obligationsSummary: { type: String, maxlength: 3000 },
  renewalRequirements: { type: String, maxlength: 2000 },
  renewalRequired: { type: Boolean, default: false },
  linkedContractClauses: {
    type: [{ _id: false, clauseNo: String, category: String, title: String, text: String }],
    default: [],
  },

  responsibleUser: oid('User'),
  responsibleUserName: String,
  responsibleUserEmail: String,
  escalationAuthority: oid('User'),
  escalationAuthorityName: String,
  escalationAuthorityEmail: String,
  additionalRecipients: { type: [oid('User')], default: [] },

  originalDocument: oid('FinanceDocument'),
  supportingDocuments: { type: [oid('FinanceDocument')], default: [] },
  amendments: { type: [amendmentSchema], default: [] },
  extensions: { type: [extensionHistorySchema], default: [] },

  status: { type: String, enum: OBLIGATION_STATUSES, default: 'ACTIVE', index: true },
  releasedAt: Date,
  releaseReference: String,
  invokedAt: Date,
  invocationReference: String,

  /* Mandatory human verification gate for AI-extracted financial records. */
  verificationStatus: {
    type: String,
    enum: ['UNVERIFIED_AI_DRAFT', 'VERIFIED', 'PENDING_AMENDMENT'],
    default: 'VERIFIED',
    index: true,
  },
  isAuthoritative: { type: Boolean, default: true, index: true },
  verifiedBy: oid('User'),
  verifiedByName: String,
  verifiedAt: Date,
  verificationNotes: String,
  aiExtraction: aiExtractionSchema,

  /* Configurable reminders & compliance tracking. */
  reminderScheduleDays: { type: [Number], default: () => [...DEFAULT_REMINDER_DAYS] },
  scheduleVersion: { type: Number, default: 1, min: 1 },
  complianceFlags: { type: [complianceFlagSchema], default: [] },
  lastComplianceCheckAt: Date,

  /* Soft archive only — financial obligations are never hard-deleted. */
  archivedAt: Date,
  archivedBy: oid('User'),
  archiveReason: String,
  version: { type: Number, default: 1, min: 1 },
});

financialObligationSchema.index({ plant: 1, obligationNumber: 1 }, { unique: true });
financialObligationSchema.index(
  { plant: 1, guaranteeNumberKey: 1, issuingBank: 1 },
  { unique: true, partialFilterExpression: { guaranteeNumberKey: { $type: 'string', $gt: '' }, archivedAt: null } },
);
financialObligationSchema.index({ plant: 1, status: 1, expiryDate: 1 });
financialObligationSchema.index({ plant: 1, entityType: 1, entityId: 1 });
financialObligationSchema.index({ plant: 1, verificationStatus: 1, updatedAt: -1 });
forbidHardDelete(financialObligationSchema, 'Financial obligations');
export const FinancialObligation = model('FinancialObligation', financialObligationSchema);

/* -------------------------------------------------------------------------- *
 * 4. FinanceReminderLog — Delivery, retry, acknowledgement & escalation trail
 * -------------------------------------------------------------------------- */
const financeReminderLogSchema = makeSchema({
  plant: { ...oid('Plant', true), index: true },
  obligation: { ...oid('FinancialObligation', true), index: true },
  obligationNumber: String,
  guaranteeNumber: String,
  entityNumber: String,
  customerName: String,
  scheduleVersion: { type: Number, required: true, default: 1 },
  track: { type: String, enum: REMINDER_TRACKS, required: true, index: true },
  leadDays: { type: Number, required: true }, // 90, 60, 30, 15, 7, 3, 1, 0, or negative overdue
  targetDate: { type: Date, required: true, index: true },
  dedupeKey: { type: String, required: true, maxlength: 180 },
  severity: { type: String, enum: ['INFO', 'WARNING', 'CRITICAL'], default: 'WARNING', index: true },
  title: { type: String, required: true, maxlength: 200 },
  message: { type: String, required: true, maxlength: 2000 },
  recipients: { type: [oid('User')], default: [] },
  recipientEmails: { type: [String], default: [] },

  channels: {
    inApp: {
      status: { type: String, enum: ['SENT', 'FAILED', 'SKIPPED'], default: 'SKIPPED' },
      sentAt: Date,
      notificationCount: { type: Number, default: 0 },
      error: String,
    },
    email: {
      status: { type: String, enum: ['SENT', 'PENDING_SENDER', 'RETRYING', 'FAILED', 'SKIPPED'], default: 'SKIPPED' },
      sentAt: Date,
      attempts: { type: Number, default: 0 },
      maxRetries: { type: Number, default: 3 },
      nextRetryAt: Date,
      lastError: String,
      emailLogId: oid('EmailLog'),
      senderEmail: String,
    },
  },

  acknowledgedAt: Date,
  acknowledgedBy: oid('User'),
  acknowledgedByName: String,
  acknowledgementNote: String,

  escalatedAt: Date,
  escalatedTo: { type: [oid('User')], default: [] },
  escalatedToNames: { type: [String], default: [] },
  escalationReason: String,

  supersededAt: Date,
  supersededReason: String,
});

financeReminderLogSchema.index({ plant: 1, dedupeKey: 1 }, { unique: true });
financeReminderLogSchema.index({ plant: 1, obligation: 1, scheduleVersion: 1, track: 1 });
financeReminderLogSchema.index({ plant: 1, severity: 1, acknowledgedAt: 1, escalatedAt: 1, createdAt: -1 });
financeReminderLogSchema.index({ 'channels.email.status': 1, 'channels.email.nextRetryAt': 1 });
forbidHardDelete(financeReminderLogSchema, 'Finance reminder logs');
export const FinanceReminderLog = model('FinanceReminderLog', financeReminderLogSchema);

/* -------------------------------------------------------------------------- *
 * 5. FinanceAuditLog — Append-Only, Tamper-Evident SHA-256 Hash-Chained Ledger
 * -------------------------------------------------------------------------- */
const financeAuditLogSchema = new Schema({
  plant: { ...oid('Plant', true), index: true },
  sequence: { type: Number, required: true, min: 1 },
  prevHash: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
  entryHash: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
  action: { type: String, required: true, maxlength: 60, index: true },
  entityType: { type: String, required: true, maxlength: 60, index: true },
  entityId: Schema.Types.ObjectId,
  entityNumber: String,
  actor: oid('User'),
  actorName: String,
  actorEmail: String,
  ip: String,
  requestId: String,
  before: Schema.Types.Mixed,
  after: Schema.Types.Mixed,
  reason: String,
  metadata: Schema.Types.Mixed,
  createdAt: { type: Date, default: Date.now, immutable: true },
}, { timestamps: false });

financeAuditLogSchema.index({ plant: 1, sequence: 1 }, { unique: true });
financeAuditLogSchema.index({ plant: 1, entityType: 1, entityId: 1, sequence: -1 });
financeAuditLogSchema.index({ plant: 1, createdAt: -1 });

for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'deleteOne', 'deleteMany', 'findOneAndDelete']) {
  financeAuditLogSchema.pre(op, function blockAuditTamper() {
    if (op.startsWith('delete') && this.getOptions?.()?.allowMaintenanceDelete === true) return;
    throw Object.assign(
      new Error('Finance audit ledger entries are immutable and tamper-evident.'),
      { status: 403, statusCode: 403, expose: true, code: 'FINANCE_AUDIT_IMMUTABLE' },
    );
  });
}
export const FinanceAuditLog = model('FinanceAuditLog', financeAuditLogSchema);

/* -------------------------------------------------------------------------- *
 * 6. FinanceSettings — Per-Plant Configurable Reminder & Governance Policy
 * -------------------------------------------------------------------------- */
const financeSettingsSchema = makeSchema({
  plant: { ...oid('Plant', true), unique: true },
  defaultReminderDays: { type: [Number], default: () => [...DEFAULT_REMINDER_DAYS] },
  claimReminderDays: { type: [Number], default: () => [30, 15, 7, 3, 1] },
  renewalReminderDays: { type: [Number], default: () => [60, 30, 15, 7, 3, 1] },
  contractReminderDays: { type: [Number], default: () => [60, 30, 15, 7, 3, 1] },
  expiringSoonDays: { type: Number, default: 30, min: 7, max: 180 },
  escalationThresholdDays: { type: Number, default: 15, min: 1, max: 90 },
  escalationAfterDays: { type: Number, default: 3, min: 1, max: 30 },
  emailSenderUser: oid('User'), // Optional admin-selected connected Gmail sender for automated background alerts
  defaultEscalationUsers: { type: [oid('User')], default: [] },
  autoSyncEnabled: { type: Boolean, default: true },
  backupRetentionDays: { type: Number, default: 365, min: 30, max: 3650 },
});
forbidHardDelete(financeSettingsSchema, 'Finance settings');
export const FinanceSettings = model('FinanceSettings', financeSettingsSchema);

export default {
  FINANCE_FOLDER_CATEGORIES,
  FINANCE_CATEGORY_CODES,
  FINANCE_CATEGORY_LABEL,
  INSTRUMENT_TYPES,
  OBLIGATION_STATUSES,
  DOCUMENT_SOURCE_KINDS,
  REMINDER_TRACKS,
  DEFAULT_REMINDER_DAYS,
  IMMUTABLE_FINANCE_DOC_FIELDS,
  FinanceFolder,
  FinanceDocument,
  FinancialObligation,
  FinanceReminderLog,
  FinanceAuditLog,
  FinanceSettings,
};
