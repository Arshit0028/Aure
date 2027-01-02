import mongoose from 'mongoose';
import {
  DEFAULT_REMINDER_DAYS,
  INSTRUMENT_TYPES,
  OBLIGATION_STATUSES,
  FinancialObligation,
  FinanceDocument,
  FinanceReminderLog,
  FinanceSettings,
} from '../../models/financePortal.js';
import { SalesOrder } from '../../models/sales.js';
import { NationalProject } from '../../models/nationalProject.js';
import { User } from '../../models/admin.js';
import { appendFinanceAudit } from './auditLedger.js';
import {
  normalizeMoney,
  sumMinorUnits,
  sealFinanceSecret,
  unsealFinanceSecret,
  currencyDecimals,
} from './cryptoAndDecimal.js';
import { normalizeCustomerKey } from './syncService.js';

/**
 * Bank Guarantee (ABG, PBG, EMD, Retention BG, LC) & Financial Obligation
 * Lifecycle, Mandatory Human Verification, Maker-Checker Amendments,
 * Compliance Monitoring, Exposure Dashboard and Calendar/Timeline Service.
 */

const S = (v) => String(v?._id || v || '');
const OID = (v) => new mongoose.Types.ObjectId(S(v));
const E = (status, message, code, details) => Object.assign(new Error(message), { status, statusCode: status, expose: true, code, details });
const DAY_MS = 86_400_000;
const IST_OFFSET_MS = 19_800_000;
const SYS_OPTS = { skipPlantScope: true, skipOwnerScope: true, skipDivisionScope: true, skipShopfloorScope: true };

export function istDayNumber(date) {
  if (!date) return null;
  const ms = new Date(date).getTime();
  if (!Number.isFinite(ms)) return null;
  return Math.floor((ms + IST_OFFSET_MS) / DAY_MS);
}

export function daysUntilDate(targetDate, now = new Date()) {
  const t = istDayNumber(targetDate);
  const n = istDayNumber(now);
  if (t === null || n === null) return null;
  return t - n;
}

export function normalizeGuaranteeKey(raw) {
  const s = String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  return s || null;
}

export function parseScheduleDays(raw, fallback = DEFAULT_REMINDER_DAYS) {
  if (!Array.isArray(raw) || !raw.length) return [...fallback];
  const nums = [...new Set(raw.map((n) => Math.round(Number(n))).filter((n) => Number.isFinite(n) && n >= 0 && n <= 365))]
    .sort((a, b) => b - a);
  return nums.length ? nums : [...fallback];
}

/**
 * Pure: derives live operational status while preserving explicit terminal/extended states.
 */
export function computeEffectiveStatus(ob, now = new Date(), expiringSoonDays = 30) {
  if (!ob) return 'ACTIVE';
  if (['RELEASED', 'INVOKED'].includes(ob.status)) return ob.status;
  const expiryDays = daysUntilDate(ob.expiryDate, now);
  const effDays = daysUntilDate(ob.effectiveDate, now);
  if (expiryDays !== null && expiryDays < 0) return 'EXPIRED';
  if (effDays !== null && effDays > 0) return 'UPCOMING';
  if (expiryDays !== null && expiryDays <= expiringSoonDays) return 'EXPIRING_SOON';
  if (ob.status === 'EXTENDED' || (Array.isArray(ob.extensions) && ob.extensions.length > 0)) return 'EXTENDED';
  return 'ACTIVE';
}

/**
 * Pure: evaluates potential contractual violations strictly from VERIFIED
 * terms, deadlines and available evidence — preventing false compliance alerts.
 */
export function evaluateObligationCompliance(ob, now = new Date()) {
  const flags = [];
  if (!ob || ob.archivedAt) return flags;

  // Never emit compliance violation alerts on released/invoked obligations or unverified drafts
  // (unverified AI drafts get a single pending-verification prompt, never a false contract breach).
  if (['RELEASED', 'INVOKED'].includes(ob.status)) return flags;

  if (ob.verificationStatus !== 'VERIFIED' || ob.isAuthoritative === false) {
    const ageDays = ob.createdAt ? Math.max(0, Math.floor((now.getTime() - new Date(ob.createdAt).getTime()) / DAY_MS)) : 0;
    if (ageDays >= 3) {
      flags.push({
        code: 'UNVERIFIED_AI_PENDING',
        severity: 'MEDIUM',
        title: 'Pending mandatory human verification',
        detail: `AI-extracted financial record has remained unverified for ${ageDays} day(s). Verify values before relying on compliance dates.`,
        evidence: `Verification status: ${ob.verificationStatus}`,
      });
    }
    return flags;
  }

  const expiryDays = daysUntilDate(ob.expiryDate, now);
  const claimDays = daysUntilDate(ob.claimExpiryDate, now);
  const renewalDays = daysUntilDate(ob.renewalDueDate, now);
  const contractDays = daysUntilDate(ob.contractualDeadline, now);
  const hasPendingExtension = (ob.amendments || []).some((a) => a.status === 'PENDING_APPROVAL' && a.kind === 'EXTENSION');

  if (expiryDays !== null && expiryDays < 0) {
    flags.push({
      code: 'EXPIRED_WITHOUT_RELEASE_OR_EXTENSION',
      severity: 'CRITICAL',
      title: 'Expired guarantee without release or extension',
      detail: `Guarantee expired ${Math.abs(expiryDays)} day(s) ago (${new Date(ob.expiryDate).toISOString().slice(0, 10)}) with no recorded release letter or approved extension.`,
      evidence: `Expiry date: ${new Date(ob.expiryDate).toISOString().slice(0, 10)} · Status: ${ob.status}`,
    });
  } else if (expiryDays !== null && expiryDays <= 15 && !hasPendingExtension && ob.renewalRequired) {
    flags.push({
      code: 'EXPIRY_CRITICAL_NO_EXTENSION',
      severity: 'CRITICAL',
      title: 'Critical expiry window with renewal still uninitiated',
      detail: `Expires in ${expiryDays} day(s) with renewal required and no pending extension amendment.`,
      evidence: `Expiry: ${new Date(ob.expiryDate).toISOString().slice(0, 10)}`,
    });
  }

  if (claimDays !== null && claimDays < 0 && expiryDays !== null && expiryDays < 0) {
    flags.push({
      code: 'CLAIM_PERIOD_LAPSED',
      severity: 'CRITICAL',
      title: 'Claim expiry deadline has lapsed',
      detail: `Claim deadline passed ${Math.abs(claimDays)} day(s) ago (${new Date(ob.claimExpiryDate).toISOString().slice(0, 10)}) while guarantee remains open.`,
      evidence: `Claim expiry: ${new Date(ob.claimExpiryDate).toISOString().slice(0, 10)}`,
    });
  } else if (claimDays !== null && claimDays >= 0 && claimDays <= 15) {
    flags.push({
      code: 'CLAIM_WINDOW_CRITICAL',
      severity: 'HIGH',
      title: 'Claim deadline approaching',
      detail: `Claim expiry date is in ${claimDays} day(s) (${new Date(ob.claimExpiryDate).toISOString().slice(0, 10)}). Confirm release or claim disposition.`,
      evidence: `Claim expiry: ${new Date(ob.claimExpiryDate).toISOString().slice(0, 10)}`,
    });
  }

  if (ob.renewalRequired && renewalDays !== null && renewalDays < 0 && !hasPendingExtension) {
    flags.push({
      code: 'RENEWAL_OVERDUE',
      severity: 'HIGH',
      title: 'Contractual renewal deadline overdue',
      detail: `Renewal due date passed ${Math.abs(renewalDays)} day(s) ago (${new Date(ob.renewalDueDate).toISOString().slice(0, 10)}).`,
      evidence: ob.renewalRequirements || `Renewal due: ${new Date(ob.renewalDueDate).toISOString().slice(0, 10)}`,
    });
  }

  if (contractDays !== null && contractDays < 0) {
    flags.push({
      code: 'CONTRACT_OBLIGATION_OVERDUE',
      severity: 'HIGH',
      title: 'Contractual obligation milestone overdue',
      detail: `Linked contractual deadline passed ${Math.abs(contractDays)} day(s) ago (${new Date(ob.contractualDeadline).toISOString().slice(0, 10)}).`,
      evidence: ob.obligationsSummary || `Deadline: ${new Date(ob.contractualDeadline).toISOString().slice(0, 10)}`,
    });
  }

  if (!ob.originalDocument) {
    flags.push({
      code: 'MISSING_ORIGINAL_DOCUMENT',
      severity: 'MEDIUM',
      title: 'Original guarantee copy not linked in vault',
      detail: 'Verified obligation has no linked original scan in the Finance Portal vault.',
      evidence: `Obligation: ${ob.obligationNumber}`,
    });
  }

  return flags;
}

export async function getOrCreateSettings(plantId) {
  const pid = OID(plantId);
  let settings = await FinanceSettings.findOne({ plant: pid }).setOptions(SYS_OPTS).lean();
  if (!settings) {
    const created = await FinanceSettings.findOneAndUpdate(
      { plant: pid },
      { $setOnInsert: { plant: pid, defaultReminderDays: [...DEFAULT_REMINDER_DAYS] } },
      { upsert: true, new: true, setDefaultsOnInsert: true, ...SYS_OPTS },
    ).lean();
    settings = created;
  }
  return settings;
}

async function resolveLinkedEntity(plantId, entityType, entityId) {
  const pid = OID(plantId);
  if (!['SalesOrder', 'NationalProject'].includes(entityType) || !mongoose.isValidObjectId(String(entityId || ''))) {
    throw E(400, 'Select a valid Sales Order or National Project.', 'BAD_ENTITY');
  }
  if (entityType === 'SalesOrder') {
    const so = await SalesOrder.findOne({ _id: OID(entityId), plant: pid })
      .setOptions(SYS_OPTS)
      .select('number customer customerPoNumber grandTotal currency')
      .populate('customer', 'name code')
      .lean();
    if (!so) throw E(404, 'Sales Order not found in this plant.', 'ENTITY_NOT_FOUND');
    const customerName = so.customer?.name || 'Customer';
    return {
      customer: so.customer?._id || null,
      customerKey: normalizeCustomerKey(customerName, so.customer?._id),
      customerName,
      entityNumber: so.number,
      entityTitle: so.customerPoNumber ? `PO ${so.customerPoNumber}` : so.number,
      contractClauses: [],
    };
  }
  const prj = await NationalProject.findOne({ _id: OID(entityId), plant: pid })
    .setOptions(SYS_OPTS)
    .select('number name clientName salesOrder termsAndConditions')
    .lean();
  if (!prj) throw E(404, 'National Project not found in this plant.', 'ENTITY_NOT_FOUND');
  let customer = null;
  if (prj.salesOrder) {
    const so = await SalesOrder.findById(prj.salesOrder).setOptions(SYS_OPTS).select('customer').lean();
    customer = so?.customer || null;
  }
  const bgClauses = (prj.termsAndConditions || [])
    .filter((t) => ['BG_SECURITY', 'PAYMENT', 'LD_PENALTY', 'WARRANTY_DLP'].includes(t.category))
    .slice(0, 12)
    .map((t) => ({ clauseNo: t.clauseNo || '', category: t.category, title: t.title || '', text: String(t.text || '').slice(0, 600) }));
  return {
    customer,
    customerKey: normalizeCustomerKey(prj.clientName, customer),
    customerName: prj.clientName || 'Client',
    entityNumber: prj.number,
    entityTitle: prj.name || prj.number,
    contractClauses: bgClauses,
  };
}

async function resolveUserMeta(userId) {
  if (!userId || !mongoose.isValidObjectId(String(userId))) return null;
  const u = await User.findById(userId).select('name email isActive').lean();
  if (!u) return null;
  return { _id: u._id, name: u.name, email: u.email };
}

async function nextObligationNumber(plantId) {
  const year = new Date().getFullYear();
  const prefix = `FIN/OB/${year}/`;
  const last = await FinancialObligation.findOne({ plant: OID(plantId), obligationNumber: new RegExp(`^${prefix}`) })
    .setOptions(SYS_OPTS)
    .sort({ obligationNumber: -1 })
    .select('obligationNumber')
    .lean();
  const seq = last?.obligationNumber ? Number(last.obligationNumber.split('/').pop()) || 0 : 0;
  return `${prefix}${String(seq + 1).padStart(5, '0')}`;
}

function parseOptionalDate(val, label) {
  if (val === undefined || val === null || val === '') return null;
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) throw E(400, `Invalid date for ${label}.`, 'BAD_DATE');
  return d;
}

export function serializeObligation(doc, { includeSensitive = false } = {}) {
  if (!doc) return null;
  const obj = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
  const effectiveStatus = computeEffectiveStatus(obj);
  const expiryDays = daysUntilDate(obj.expiryDate);
  const claimDays = daysUntilDate(obj.claimExpiryDate);
  const renewalDays = daysUntilDate(obj.renewalDueDate);
  const out = {
    ...obj,
    amountDecimal: obj.amountDisplay || (obj.amountDecimal ? obj.amountDecimal.toString() : null),
    marginAmountDecimal: obj.marginAmountDisplay || (obj.marginAmountDecimal ? obj.marginAmountDecimal.toString() : null),
    effectiveStatus,
    daysToExpiry: expiryDays,
    daysToClaimExpiry: claimDays,
    daysToRenewal: renewalDays,
  };
  delete out.encryptedSensitiveNotes;
  if (out.aiExtraction) {
    out.aiExtraction = { ...out.aiExtraction };
    delete out.aiExtraction.encryptedRawExcerpt;
  }
  if (includeSensitive && obj.encryptedSensitiveNotes) {
    try {
      out.sensitiveNotes = unsealFinanceSecret(obj.encryptedSensitiveNotes);
    } catch {
      out.sensitiveNotes = null;
    }
  }
  return out;
}

/** Creates a verified manual obligation OR an unverified AI-extracted draft obligation. */
export async function createObligation({ plantId, body = {}, actor, ip = null, requestId = null }) {
  const pid = OID(plantId);
  const instrumentType = String(body.instrumentType || 'PBG').trim().toUpperCase();
  if (!INSTRUMENT_TYPES.includes(instrumentType)) {
    throw E(400, `Instrument type must be one of: ${INSTRUMENT_TYPES.join(', ')}.`, 'BAD_INSTRUMENT_TYPE');
  }

  const isAiDraft = body.verificationStatus === 'UNVERIFIED_AI_DRAFT' || body.fromAi === true;
  const entity = await resolveLinkedEntity(pid, body.entityType, body.entityId);
  const currency = String(body.currency || 'INR').trim().toUpperCase().slice(0, 6);
  if (!/^[A-Z]{3}$/.test(currency)) throw E(400, 'Currency must be a 3-letter ISO code (e.g. INR, USD).', 'BAD_CURRENCY');

  const money = (body.amount !== undefined && body.amount !== null && body.amount !== '')
    ? normalizeMoney(body.amount, currency)
    : null;
  if (!isAiDraft && (!money || BigInt(money.minor) <= 0n)) {
    throw E(400, 'A positive guarantee / obligation amount is required.', 'AMOUNT_REQUIRED');
  }
  const marginMoney = (body.marginAmount !== undefined && body.marginAmount !== null && body.marginAmount !== '')
    ? normalizeMoney(body.marginAmount, currency)
    : null;

  const issueDate = parseOptionalDate(body.issueDate, 'Issue date');
  const effectiveDate = parseOptionalDate(body.effectiveDate, 'Effective date');
  const expiryDate = parseOptionalDate(body.expiryDate, 'Expiry date');
  const claimExpiryDate = parseOptionalDate(body.claimExpiryDate, 'Claim expiry date');
  const renewalDueDate = parseOptionalDate(body.renewalDueDate, 'Renewal due date');
  const contractualDeadline = parseOptionalDate(body.contractualDeadline, 'Contractual deadline');

  if (!isAiDraft) {
    if (!String(body.guaranteeNumber || '').trim()) throw E(400, 'Guarantee / instrument reference number is required.', 'BG_NUMBER_REQUIRED');
    if (!String(body.issuingBank || '').trim()) throw E(400, 'Issuing bank name is required.', 'BANK_REQUIRED');
    if (!String(body.beneficiary || '').trim()) throw E(400, 'Beneficiary name is required.', 'BENEFICIARY_REQUIRED');
    if (!expiryDate) throw E(400, 'Expiry date is required.', 'EXPIRY_REQUIRED');
  }
  if (expiryDate && claimExpiryDate && claimExpiryDate < expiryDate) {
    throw E(400, 'Claim expiry date cannot be earlier than guarantee expiry date.', 'BAD_CLAIM_DATE');
  }

  const guaranteeNumber = String(body.guaranteeNumber || '').trim().slice(0, 100);
  const guaranteeNumberKey = normalizeGuaranteeKey(guaranteeNumber);
  const issuingBank = String(body.issuingBank || '').trim().slice(0, 180);

  if (guaranteeNumberKey && issuingBank) {
    const dup = await FinancialObligation.findOne({
      plant: pid,
      guaranteeNumberKey,
      issuingBank,
      archivedAt: null,
    }).setOptions(SYS_OPTS).select('obligationNumber').lean();
    if (dup) {
      throw E(409, `Duplicate guarantee number "${guaranteeNumber}" for ${issuingBank} already exists (${dup.obligationNumber}).`, 'DUPLICATE_OBLIGATION');
    }
  }

  const [settings, responsible, escalation] = await Promise.all([
    getOrCreateSettings(pid),
    resolveUserMeta(body.responsibleUser || actor?._id),
    resolveUserMeta(body.escalationAuthority),
  ]);

  let originalDocument = null;
  if (body.originalDocument && mongoose.isValidObjectId(String(body.originalDocument))) {
    const doc = await FinanceDocument.findOne({ _id: OID(body.originalDocument), plant: pid }).setOptions(SYS_OPTS).select('_id').lean();
    if (!doc) throw E(404, 'Referenced original document not found in this plant Finance vault.', 'DOC_NOT_FOUND');
    originalDocument = doc._id;
  }

  const obligationNumber = await nextObligationNumber(pid);
  const draftRecord = {
    plant: pid,
    obligationNumber,
    instrumentType,
    guaranteeNumber: guaranteeNumber || undefined,
    guaranteeNumberKey: guaranteeNumberKey || undefined,
    issuingBank: issuingBank || undefined,
    issuingBranch: String(body.issuingBranch || '').trim().slice(0, 180) || undefined,
    issuingBankIfsc: String(body.issuingBankIfsc || '').trim().toUpperCase().slice(0, 20) || undefined,
    beneficiary: String(body.beneficiary || '').trim().slice(0, 220) || undefined,
    encryptedSensitiveNotes: body.sensitiveNotes ? sealFinanceSecret(String(body.sensitiveNotes).trim().slice(0, 2000)) : undefined,
    customer: entity.customer,
    customerKey: entity.customerKey,
    customerName: entity.customerName,
    entityType: body.entityType,
    entityId: OID(body.entityId),
    entityNumber: entity.entityNumber,
    entityTitle: entity.entityTitle,
    amountDecimal: money?.decimal128,
    amountMinor: money?.minor,
    amountDisplay: money?.decimalString,
    currency,
    marginAmountDecimal: marginMoney?.decimal128,
    marginAmountMinor: marginMoney?.minor,
    marginAmountDisplay: marginMoney?.decimalString,
    issueDate,
    effectiveDate: effectiveDate || issueDate,
    expiryDate,
    claimExpiryDate,
    renewalDueDate,
    contractualDeadline,
    contractualTerms: String(body.contractualTerms || '').trim().slice(0, 4000) || undefined,
    obligationsSummary: String(body.obligationsSummary || '').trim().slice(0, 3000) || undefined,
    renewalRequirements: String(body.renewalRequirements || '').trim().slice(0, 2000) || undefined,
    renewalRequired: Boolean(body.renewalRequired),
    linkedContractClauses: Array.isArray(body.linkedContractClauses) && body.linkedContractClauses.length
      ? body.linkedContractClauses
      : entity.contractClauses,
    responsibleUser: responsible?._id || undefined,
    responsibleUserName: responsible?.name || undefined,
    responsibleUserEmail: responsible?.email || undefined,
    escalationAuthority: escalation?._id || undefined,
    escalationAuthorityName: escalation?.name || undefined,
    escalationAuthorityEmail: escalation?.email || undefined,
    additionalRecipients: Array.isArray(body.additionalRecipients)
      ? body.additionalRecipients.filter((id) => mongoose.isValidObjectId(String(id))).map(OID)
      : [],
    originalDocument,
    status: OBLIGATION_STATUSES.includes(body.status) ? body.status : 'ACTIVE',
    verificationStatus: isAiDraft ? 'UNVERIFIED_AI_DRAFT' : 'VERIFIED',
    isAuthoritative: !isAiDraft,
    verifiedBy: isAiDraft ? undefined : actor?._id,
    verifiedByName: isAiDraft ? undefined : actor?.name,
    verifiedAt: isAiDraft ? undefined : new Date(),
    aiExtraction: body.aiExtraction || undefined,
    reminderScheduleDays: parseScheduleDays(body.reminderScheduleDays, settings.defaultReminderDays),
    scheduleVersion: 1,
    createdBy: actor?._id,
    updatedBy: actor?._id,
  };

  draftRecord.status = computeEffectiveStatus(draftRecord, new Date(), settings.expiringSoonDays);
  draftRecord.complianceFlags = evaluateObligationCompliance(draftRecord, new Date());
  draftRecord.lastComplianceCheckAt = new Date();

  const created = await FinancialObligation.create(draftRecord);
  if (originalDocument) {
    await FinanceDocument.updateOne(
      { _id: originalDocument, plant: pid },
      { $set: { linkedObligation: created._id } },
      SYS_OPTS,
    );
  }

  await appendFinanceAudit({
    plant: pid,
    action: isAiDraft ? 'AI_DRAFT_CREATE' : 'CREATE',
    entityType: 'FinancialObligation',
    entityId: created._id,
    entityNumber: created.obligationNumber,
    actor,
    ip,
    requestId,
    after: {
      instrumentType: created.instrumentType,
      guaranteeNumber: created.guaranteeNumber,
      issuingBank: created.issuingBank,
      amountDisplay: created.amountDisplay,
      currency: created.currency,
      expiryDate: created.expiryDate,
      verificationStatus: created.verificationStatus,
    },
    reason: isAiDraft ? 'Created AI-extracted draft pending mandatory human verification' : 'Registered verified financial obligation',
  });

  return serializeObligation(created);
}

/**
 * Mandatory human verification gate: turns an `UNVERIFIED_AI_DRAFT` into an
 * authoritative, verified financial record with full validation.
 */
export async function verifyObligation({ plantId, obligationId, body = {}, actor, ip = null, requestId = null }) {
  const pid = OID(plantId);
  const ob = await FinancialObligation.findOne({ _id: OID(obligationId), plant: pid, archivedAt: null }).setOptions(SYS_OPTS);
  if (!ob) throw E(404, 'Financial obligation not found.', 'NOT_FOUND');
  if (ob.verificationStatus === 'VERIFIED' && ob.isAuthoritative) {
    throw E(409, 'This financial obligation is already verified. Use the approval-controlled amendment workflow to modify verified records.', 'ALREADY_VERIFIED');
  }

  const before = {
    guaranteeNumber: ob.guaranteeNumber,
    issuingBank: ob.issuingBank,
    beneficiary: ob.beneficiary,
    amountDisplay: ob.amountDisplay,
    currency: ob.currency,
    expiryDate: ob.expiryDate,
    verificationStatus: ob.verificationStatus,
  };

  const currency = String(body.currency || ob.currency || 'INR').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw E(400, 'Currency must be a 3-letter ISO code.', 'BAD_CURRENCY');
  const amountVal = body.amount !== undefined ? body.amount : ob.amountDisplay;
  const money = normalizeMoney(amountVal, currency);
  if (!money || BigInt(money.minor) <= 0n) throw E(400, 'A verified positive amount is required.', 'AMOUNT_REQUIRED');

  const instrumentType = String(body.instrumentType || ob.instrumentType || '').toUpperCase();
  if (!INSTRUMENT_TYPES.includes(instrumentType)) throw E(400, 'Choose a valid instrument type.', 'BAD_INSTRUMENT_TYPE');

  const guaranteeNumber = String(body.guaranteeNumber ?? ob.guaranteeNumber ?? '').trim();
  const issuingBank = String(body.issuingBank ?? ob.issuingBank ?? '').trim();
  const beneficiary = String(body.beneficiary ?? ob.beneficiary ?? '').trim();
  const issueDate = body.issueDate !== undefined ? parseOptionalDate(body.issueDate, 'Issue date') : ob.issueDate;
  const effectiveDate = body.effectiveDate !== undefined ? parseOptionalDate(body.effectiveDate, 'Effective date') : ob.effectiveDate;
  const expiryDate = body.expiryDate !== undefined ? parseOptionalDate(body.expiryDate, 'Expiry date') : ob.expiryDate;
  const claimExpiryDate = body.claimExpiryDate !== undefined ? parseOptionalDate(body.claimExpiryDate, 'Claim expiry date') : ob.claimExpiryDate;
  const renewalDueDate = body.renewalDueDate !== undefined ? parseOptionalDate(body.renewalDueDate, 'Renewal due date') : ob.renewalDueDate;
  const contractualDeadline = body.contractualDeadline !== undefined ? parseOptionalDate(body.contractualDeadline, 'Contractual deadline') : ob.contractualDeadline;

  if (!guaranteeNumber) throw E(400, 'Guarantee number must be confirmed before verification.', 'BG_NUMBER_REQUIRED');
  if (!issuingBank) throw E(400, 'Issuing bank must be confirmed before verification.', 'BANK_REQUIRED');
  if (!beneficiary) throw E(400, 'Beneficiary must be confirmed before verification.', 'BENEFICIARY_REQUIRED');
  if (!expiryDate) throw E(400, 'Expiry date must be confirmed before verification.', 'EXPIRY_REQUIRED');
  if (claimExpiryDate && claimExpiryDate < expiryDate) throw E(400, 'Claim expiry date cannot be earlier than expiry date.', 'BAD_CLAIM_DATE');

  const guaranteeNumberKey = normalizeGuaranteeKey(guaranteeNumber);
  const dup = await FinancialObligation.findOne({
    _id: { $ne: ob._id },
    plant: pid,
    guaranteeNumberKey,
    issuingBank,
    archivedAt: null,
  }).setOptions(SYS_OPTS).select('obligationNumber').lean();
  if (dup) throw E(409, `Duplicate guarantee number "${guaranteeNumber}" for ${issuingBank} already exists (${dup.obligationNumber}).`, 'DUPLICATE_OBLIGATION');

  const settings = await getOrCreateSettings(pid);
  ob.instrumentType = instrumentType;
  ob.guaranteeNumber = guaranteeNumber;
  ob.guaranteeNumberKey = guaranteeNumberKey;
  ob.issuingBank = issuingBank;
  if (body.issuingBranch !== undefined) ob.issuingBranch = String(body.issuingBranch || '').trim() || undefined;
  if (body.issuingBankIfsc !== undefined) ob.issuingBankIfsc = String(body.issuingBankIfsc || '').trim().toUpperCase() || undefined;
  ob.beneficiary = beneficiary;
  ob.currency = currency;
  ob.amountDecimal = money.decimal128;
  ob.amountMinor = money.minor;
  ob.amountDisplay = money.decimalString;
  ob.issueDate = issueDate;
  ob.effectiveDate = effectiveDate || issueDate;
  ob.expiryDate = expiryDate;
  ob.claimExpiryDate = claimExpiryDate;
  ob.renewalDueDate = renewalDueDate;
  ob.contractualDeadline = contractualDeadline;
  if (body.contractualTerms !== undefined) ob.contractualTerms = String(body.contractualTerms || '').trim();
  if (body.obligationsSummary !== undefined) ob.obligationsSummary = String(body.obligationsSummary || '').trim();
  if (body.renewalRequirements !== undefined) ob.renewalRequirements = String(body.renewalRequirements || '').trim();
  if (body.renewalRequired !== undefined) ob.renewalRequired = Boolean(body.renewalRequired);
  if (body.reminderScheduleDays) ob.reminderScheduleDays = parseScheduleDays(body.reminderScheduleDays, settings.defaultReminderDays);

  if (body.responsibleUser) {
    const u = await resolveUserMeta(body.responsibleUser);
    if (u) { ob.responsibleUser = u._id; ob.responsibleUserName = u.name; ob.responsibleUserEmail = u.email; }
  }
  if (body.escalationAuthority) {
    const u = await resolveUserMeta(body.escalationAuthority);
    if (u) { ob.escalationAuthority = u._id; ob.escalationAuthorityName = u.name; ob.escalationAuthorityEmail = u.email; }
  }

  ob.verificationStatus = 'VERIFIED';
  ob.isAuthoritative = true;
  ob.verifiedBy = actor?._id;
  ob.verifiedByName = actor?.name;
  ob.verifiedAt = new Date();
  ob.verificationNotes = String(body.verificationNotes || 'Human-verified against original document').slice(0, 1000);
  ob.status = computeEffectiveStatus(ob, new Date(), settings.expiringSoonDays);
  ob.complianceFlags = evaluateObligationCompliance(ob, new Date());
  ob.lastComplianceCheckAt = new Date();
  ob.version = (ob.version || 1) + 1;
  ob.updatedBy = actor?._id;
  await ob.save();

  await appendFinanceAudit({
    plant: pid,
    action: 'VERIFY',
    entityType: 'FinancialObligation',
    entityId: ob._id,
    entityNumber: ob.obligationNumber,
    actor,
    ip,
    requestId,
    before,
    after: {
      guaranteeNumber: ob.guaranteeNumber,
      issuingBank: ob.issuingBank,
      beneficiary: ob.beneficiary,
      amountDisplay: ob.amountDisplay,
      currency: ob.currency,
      expiryDate: ob.expiryDate,
      verificationStatus: ob.verificationStatus,
    },
    reason: ob.verificationNotes,
  });

  return serializeObligation(ob);
}

/**
 * Direct edits are permitted ONLY on unverified AI drafts or non-financial
 * routing fields (responsibleUser, escalationAuthority, reminderScheduleDays).
 * Verified financial fields MUST go through approval-controlled amendments.
 */
const VERIFIED_LOCKED_FIELDS = [
  'instrumentType', 'guaranteeNumber', 'issuingBank', 'issuingBranch', 'issuingBankIfsc',
  'beneficiary', 'amount', 'currency', 'issueDate', 'effectiveDate', 'expiryDate',
  'claimExpiryDate', 'renewalDueDate', 'contractualDeadline', 'contractualTerms',
  'obligationsSummary', 'renewalRequirements', 'status',
];

export async function updateObligation({ plantId, obligationId, body = {}, actor, ip = null, requestId = null }) {
  const pid = OID(plantId);
  const ob = await FinancialObligation.findOne({ _id: OID(obligationId), plant: pid, archivedAt: null }).setOptions(SYS_OPTS);
  if (!ob) throw E(404, 'Financial obligation not found.', 'NOT_FOUND');

  if (ob.verificationStatus === 'VERIFIED' && ob.isAuthoritative) {
    const lockedTouched = VERIFIED_LOCKED_FIELDS.filter((f) => Object.hasOwn(body, f));
    if (lockedTouched.length) {
      throw E(
        409,
        `Verified financial fields (${lockedTouched.join(', ')}) cannot be silently overwritten. Submit an approval-controlled amendment instead.`,
        'VERIFIED_AMENDMENT_REQUIRED',
        { lockedFields: lockedTouched },
      );
    }
  }

  const before = {
    responsibleUser: S(ob.responsibleUser),
    escalationAuthority: S(ob.escalationAuthority),
    reminderScheduleDays: ob.reminderScheduleDays,
  };

  if (body.responsibleUser) {
    const u = await resolveUserMeta(body.responsibleUser);
    if (u) { ob.responsibleUser = u._id; ob.responsibleUserName = u.name; ob.responsibleUserEmail = u.email; }
  }
  if (body.escalationAuthority) {
    const u = await resolveUserMeta(body.escalationAuthority);
    if (u) { ob.escalationAuthority = u._id; ob.escalationAuthorityName = u.name; ob.escalationAuthorityEmail = u.email; }
  }
  if (body.reminderScheduleDays) {
    ob.reminderScheduleDays = parseScheduleDays(body.reminderScheduleDays);
    ob.scheduleVersion = (ob.scheduleVersion || 1) + 1;
  }
  if (body.sensitiveNotes !== undefined) {
    ob.encryptedSensitiveNotes = body.sensitiveNotes ? sealFinanceSecret(String(body.sensitiveNotes).trim().slice(0, 2000)) : undefined;
  }
  ob.updatedBy = actor?._id;
  ob.version = (ob.version || 1) + 1;
  await ob.save();

  await appendFinanceAudit({
    plant: pid,
    action: 'UPDATE',
    entityType: 'FinancialObligation',
    entityId: ob._id,
    entityNumber: ob.obligationNumber,
    actor,
    ip,
    requestId,
    before,
    after: {
      responsibleUser: S(ob.responsibleUser),
      escalationAuthority: S(ob.escalationAuthority),
      reminderScheduleDays: ob.reminderScheduleDays,
    },
    reason: String(body.reason || 'Updated obligation routing / reminder preferences').slice(0, 500),
  });

  return serializeObligation(ob);
}

/**
 * Maker step: raises an approval-controlled amendment (extension, amount change,
 * terms update, release, invocation, or verified correction).
 */
export async function requestAmendment({ plantId, obligationId, body = {}, actor, ip = null, requestId = null }) {
  const pid = OID(plantId);
  const ob = await FinancialObligation.findOne({ _id: OID(obligationId), plant: pid, archivedAt: null }).setOptions(SYS_OPTS);
  if (!ob) throw E(404, 'Financial obligation not found.', 'NOT_FOUND');
  if (ob.verificationStatus === 'UNVERIFIED_AI_DRAFT') {
    throw E(409, 'Verify the AI draft first before requesting a formal amendment.', 'VERIFY_FIRST');
  }

  const kind = String(body.kind || 'EXTENSION').trim().toUpperCase();
  const validKinds = ['EXTENSION', 'AMOUNT_CHANGE', 'TERMS_UPDATE', 'RELEASE', 'INVOCATION', 'CORRECTION'];
  if (!validKinds.includes(kind)) throw E(400, `Amendment kind must be one of: ${validKinds.join(', ')}.`, 'BAD_AMENDMENT_KIND');

  const reason = String(body.reason || '').trim();
  if (reason.length < 5) throw E(400, 'Provide a clear reason (at least 5 characters) for this amendment.', 'REASON_REQUIRED');

  const changes = body.changes && typeof body.changes === 'object' ? { ...body.changes } : {};
  if (kind === 'EXTENSION') {
    const nextExp = parseOptionalDate(changes.expiryDate, 'New expiry date');
    if (!nextExp) throw E(400, 'An extension amendment requires a new expiry date.', 'EXPIRY_REQUIRED');
    if (ob.expiryDate && nextExp <= ob.expiryDate) {
      throw E(400, 'Extended expiry date must be later than the current expiry date.', 'BAD_EXTENSION_DATE');
    }
    changes.expiryDate = nextExp.toISOString();
    if (changes.claimExpiryDate) {
      const nextClaim = parseOptionalDate(changes.claimExpiryDate, 'New claim expiry date');
      if (nextClaim < nextExp) throw E(400, 'Claim expiry date cannot be earlier than new expiry date.', 'BAD_CLAIM_DATE');
      changes.claimExpiryDate = nextClaim.toISOString();
    }
  } else if (kind === 'AMOUNT_CHANGE') {
    const money = normalizeMoney(changes.amount, changes.currency || ob.currency);
    if (!money || BigInt(money.minor) <= 0n) throw E(400, 'Provide a valid positive revised amount.', 'AMOUNT_REQUIRED');
    changes.amount = money.decimalString;
    changes.currency = String(changes.currency || ob.currency || 'INR').toUpperCase();
  }

  let documentId = null;
  if (body.document && mongoose.isValidObjectId(String(body.document))) {
    const doc = await FinanceDocument.findOne({ _id: OID(body.document), plant: pid }).setOptions(SYS_OPTS).select('_id').lean();
    if (!doc) throw E(404, 'Attached amendment document not found in Finance vault.', 'DOC_NOT_FOUND');
    documentId = doc._id;
  }

  const amendmentNo = (ob.amendments?.length || 0) + 1;
  const beforeSnapshot = {
    status: ob.status,
    amountDisplay: ob.amountDisplay,
    currency: ob.currency,
    expiryDate: ob.expiryDate,
    claimExpiryDate: ob.claimExpiryDate,
    renewalDueDate: ob.renewalDueDate,
    contractualTerms: ob.contractualTerms,
  };

  ob.amendments.push({
    amendmentNo,
    kind,
    status: 'PENDING_APPROVAL',
    requestedBy: actor._id,
    requestedByName: actor.name,
    requestedAt: new Date(),
    reason,
    changes,
    beforeSnapshot,
    document: documentId,
  });
  ob.verificationStatus = 'PENDING_AMENDMENT';
  ob.updatedBy = actor._id;
  await ob.save();

  await appendFinanceAudit({
    plant: pid,
    action: 'AMEND_REQUEST',
    entityType: 'FinancialObligation',
    entityId: ob._id,
    entityNumber: ob.obligationNumber,
    actor,
    ip,
    requestId,
    before: beforeSnapshot,
    after: { amendmentNo, kind, changes },
    reason,
  });

  return serializeObligation(ob);
}

/**
 * Checker step: approves or rejects a pending amendment.
 * On approval: atomically applies verified changes, appends extension history,
 * increments `scheduleVersion`, supersedes stale reminders, recalculates
 * compliance flags and logs tamper-evident audit trail.
 */
export async function decideAmendment({ plantId, obligationId, amendmentId, body = {}, actor, ip = null, requestId = null }) {
  const pid = OID(plantId);
  const decision = String(body.decision || '').trim().toUpperCase();
  if (!['APPROVED', 'REJECTED'].includes(decision)) throw E(400, 'Decision must be APPROVED or REJECTED.', 'BAD_DECISION');

  const ob = await FinancialObligation.findOne({ _id: OID(obligationId), plant: pid, archivedAt: null }).setOptions(SYS_OPTS);
  if (!ob) throw E(404, 'Financial obligation not found.', 'NOT_FOUND');

  const amendment = ob.amendments.id(amendmentId);
  if (!amendment) throw E(404, 'Amendment request not found.', 'AMENDMENT_NOT_FOUND');
  if (amendment.status !== 'PENDING_APPROVAL') throw E(409, `Amendment #${amendment.amendmentNo} is already ${amendment.status}.`, 'ALREADY_DECIDED');

  // Maker-Checker separation (admins with '*' may override only if explicitly noted when sole approver).
  const isSamePerson = S(amendment.requestedBy) === S(actor?._id);
  const isRootAdmin = actor?.permissionSet?.has?.('*');
  if (isSamePerson && !(isRootAdmin && body.soleAdminOverride === true)) {
    throw E(403, 'Maker-checker rule: the person who raised an amendment cannot approve it. Ask an authorised Finance Approver.', 'MAKER_CHECKER_VIOLATION');
  }

  const notes = String(body.decisionNotes || body.reason || '').trim().slice(0, 1000);
  const before = {
    status: ob.status,
    amountDisplay: ob.amountDisplay,
    currency: ob.currency,
    expiryDate: ob.expiryDate,
    claimExpiryDate: ob.claimExpiryDate,
    scheduleVersion: ob.scheduleVersion,
  };

  amendment.status = decision;
  amendment.decidedBy = actor._id;
  amendment.decidedByName = actor.name;
  amendment.decidedAt = new Date();
  amendment.decisionNotes = notes;

  let recalculatedReminders = false;
  if (decision === 'APPROVED') {
    const c = amendment.changes || {};
    const prevExp = ob.expiryDate;
    const prevClaim = ob.claimExpiryDate;
    const prevAmt = ob.amountDisplay;

    if (c.expiryDate) ob.expiryDate = parseOptionalDate(c.expiryDate, 'Expiry date');
    if (c.claimExpiryDate) ob.claimExpiryDate = parseOptionalDate(c.claimExpiryDate, 'Claim expiry date');
    if (c.renewalDueDate) ob.renewalDueDate = parseOptionalDate(c.renewalDueDate, 'Renewal due date');
    if (c.contractualDeadline) ob.contractualDeadline = parseOptionalDate(c.contractualDeadline, 'Contractual deadline');
    if (c.amount !== undefined && c.amount !== null && c.amount !== '') {
      const nextCur = String(c.currency || ob.currency || 'INR').toUpperCase();
      const money = normalizeMoney(c.amount, nextCur);
      if (!money || BigInt(money.minor) <= 0n) throw E(400, 'Invalid revised amount on amendment.', 'BAD_AMOUNT');
      ob.currency = nextCur;
      ob.amountDecimal = money.decimal128;
      ob.amountMinor = money.minor;
      ob.amountDisplay = money.decimalString;
    }
    if (c.contractualTerms !== undefined) ob.contractualTerms = String(c.contractualTerms || '').slice(0, 4000);
    if (c.obligationsSummary !== undefined) ob.obligationsSummary = String(c.obligationsSummary || '').slice(0, 3000);
    if (c.renewalRequirements !== undefined) ob.renewalRequirements = String(c.renewalRequirements || '').slice(0, 2000);
    if (c.issuingBank) ob.issuingBank = String(c.issuingBank).trim().slice(0, 180);
    if (c.beneficiary) ob.beneficiary = String(c.beneficiary).trim().slice(0, 220);

    if (amendment.kind === 'EXTENSION') {
      ob.status = 'EXTENDED';
      ob.extensions.push({
        amendmentNo: amendment.amendmentNo,
        previousExpiryDate: prevExp,
        newExpiryDate: ob.expiryDate,
        previousClaimExpiryDate: prevClaim,
        newClaimExpiryDate: ob.claimExpiryDate,
        previousAmountDisplay: prevAmt,
        newAmountDisplay: ob.amountDisplay,
        reason: amendment.reason,
        document: amendment.document || undefined,
        approvedBy: actor._id,
        approvedByName: actor.name,
        approvedAt: new Date(),
      });
    } else if (amendment.kind === 'RELEASE') {
      ob.status = 'RELEASED';
      ob.releasedAt = new Date();
      ob.releaseReference = String(c.releaseReference || amendment.reason).slice(0, 200);
    } else if (amendment.kind === 'INVOCATION') {
      ob.status = 'INVOKED';
      ob.invokedAt = new Date();
      ob.invocationReference = String(c.invocationReference || amendment.reason).slice(0, 200);
    }

    if (amendment.document && !ob.supportingDocuments.some((id) => S(id) === S(amendment.document))) {
      ob.supportingDocuments.push(amendment.document);
    }

    // Increment scheduleVersion & supersede stale unacknowledged reminders so reminders recalculate cleanly.
    const oldVersion = ob.scheduleVersion || 1;
    ob.scheduleVersion = oldVersion + 1;
    recalculatedReminders = true;
    await FinanceReminderLog.updateMany(
      { plant: pid, obligation: ob._id, scheduleVersion: { $lte: oldVersion }, supersededAt: null },
      { $set: { supersededAt: new Date(), supersededReason: `Superseded by approved amendment #${amendment.amendmentNo} (${amendment.kind})` } },
      SYS_OPTS,
    );

    amendment.afterSnapshot = {
      status: ob.status,
      amountDisplay: ob.amountDisplay,
      currency: ob.currency,
      expiryDate: ob.expiryDate,
      claimExpiryDate: ob.claimExpiryDate,
      scheduleVersion: ob.scheduleVersion,
    };
  }

  const stillPending = ob.amendments.some((a) => a.status === 'PENDING_APPROVAL');
  ob.verificationStatus = stillPending ? 'PENDING_AMENDMENT' : 'VERIFIED';
  const settings = await getOrCreateSettings(pid);
  ob.status = computeEffectiveStatus(ob, new Date(), settings.expiringSoonDays);
  ob.complianceFlags = evaluateObligationCompliance(ob, new Date());
  ob.lastComplianceCheckAt = new Date();
  ob.version = (ob.version || 1) + 1;
  ob.updatedBy = actor._id;
  await ob.save();

  await appendFinanceAudit({
    plant: pid,
    action: decision === 'APPROVED' ? 'AMEND_APPROVE' : 'AMEND_REJECT',
    entityType: 'FinancialObligation',
    entityId: ob._id,
    entityNumber: ob.obligationNumber,
    actor,
    ip,
    requestId,
    before,
    after: {
      amendmentNo: amendment.amendmentNo,
      kind: amendment.kind,
      decision,
      status: ob.status,
      amountDisplay: ob.amountDisplay,
      expiryDate: ob.expiryDate,
      scheduleVersion: ob.scheduleVersion,
      recalculatedReminders,
    },
    reason: notes || amendment.reason,
  });

  return { obligation: serializeObligation(ob), recalculatedReminders };
}

/** Soft-archives an obligation with mandatory reason (never permanently deletes). */
export async function archiveObligation({ plantId, obligationId, reason, actor, ip = null, requestId = null }) {
  const pid = OID(plantId);
  const why = String(reason || '').trim();
  if (why.length < 5) throw E(400, 'Give an audit reason (at least 5 characters) to archive this record.', 'REASON_REQUIRED');
  const ob = await FinancialObligation.findOne({ _id: OID(obligationId), plant: pid, archivedAt: null }).setOptions(SYS_OPTS);
  if (!ob) throw E(404, 'Financial obligation not found.', 'NOT_FOUND');
  ob.archivedAt = new Date();
  ob.archivedBy = actor._id;
  ob.archiveReason = why.slice(0, 500);
  await ob.save();
  await appendFinanceAudit({
    plant: pid,
    action: 'ARCHIVE',
    entityType: 'FinancialObligation',
    entityId: ob._id,
    entityNumber: ob.obligationNumber,
    actor,
    ip,
    requestId,
    before: { status: ob.status, archivedAt: null },
    after: { archivedAt: ob.archivedAt },
    reason: why,
  });
  return { archived: true, id: ob._id };
}

/**
 * Executive exposure dashboard KPIs (exact decimal/BigInt minor-unit totals — zero float drift!).
 */
export async function getFinanceDashboard({ plantId }) {
  const pid = OID(plantId);
  const now = new Date();
  const [settings, obligations, pendingReminders, docCount] = await Promise.all([
    getOrCreateSettings(pid),
    FinancialObligation.find({ plant: pid, archivedAt: null }).setOptions(SYS_OPTS).lean(),
    FinanceReminderLog.find({ plant: pid, supersededAt: null, acknowledgedAt: null })
      .setOptions(SYS_OPTS)
      .sort({ severity: 1, targetDate: 1 })
      .limit(50)
      .lean(),
    FinanceDocument.countDocuments({ plant: pid, status: 'ACTIVE' }).setOptions(SYS_OPTS),
  ]);

  const activeExposureByCurrency = {};
  const byInstrumentType = {};
  const byBank = {};
  let activeCount = 0;
  let upcomingCount = 0;
  let expiringSoonCount = 0;
  let expiredCount = 0;
  let extendedCount = 0;
  let releasedCount = 0;
  let invokedCount = 0;
  let pendingVerificationCount = 0;
  let pendingAmendmentCount = 0;
  let criticalComplianceCount = 0;
  const upcomingExpiries = [];
  const criticalAlerts = [];

  for (const ob of obligations) {
    const effStatus = computeEffectiveStatus(ob, now, settings.expiringSoonDays);
    const flags = evaluateObligationCompliance(ob, now);
    const cur = ob.currency || 'INR';

    if (ob.verificationStatus === 'UNVERIFIED_AI_DRAFT') pendingVerificationCount += 1;
    if ((ob.amendments || []).some((a) => a.status === 'PENDING_APPROVAL')) pendingAmendmentCount += 1;

    if (effStatus === 'ACTIVE') activeCount += 1;
    else if (effStatus === 'UPCOMING') upcomingCount += 1;
    else if (effStatus === 'EXPIRING_SOON') expiringSoonCount += 1;
    else if (effStatus === 'EXPIRED') expiredCount += 1;
    else if (effStatus === 'EXTENDED') extendedCount += 1;
    else if (effStatus === 'RELEASED') releasedCount += 1;
    else if (effStatus === 'INVOKED') invokedCount += 1;

    const isOpenExposure = ['UPCOMING', 'ACTIVE', 'EXPIRING_SOON', 'EXTENDED', 'EXPIRED'].includes(effStatus) && ob.isAuthoritative !== false;
    if (isOpenExposure && ob.amountMinor) {
      activeExposureByCurrency[cur] ||= [];
      activeExposureByCurrency[cur].push(ob.amountMinor);

      const typeKey = ob.instrumentType || 'OTHER_BG';
      byInstrumentType[typeKey] ||= { instrumentType: typeKey, count: 0, byCurrency: {} };
      byInstrumentType[typeKey].count += 1;
      byInstrumentType[typeKey].byCurrency[cur] ||= [];
      byInstrumentType[typeKey].byCurrency[cur].push(ob.amountMinor);

      const bankKey = ob.issuingBank || 'Unspecified Bank';
      byBank[bankKey] ||= { bank: bankKey, count: 0, byCurrency: {} };
      byBank[bankKey].count += 1;
      byBank[bankKey].byCurrency[cur] ||= [];
      byBank[bankKey].byCurrency[cur].push(ob.amountMinor);
    }

    const expDays = daysUntilDate(ob.expiryDate, now);
    if (!['RELEASED', 'INVOKED'].includes(effStatus) && expDays !== null && expDays <= 90) {
      upcomingExpiries.push({
        _id: ob._id,
        obligationNumber: ob.obligationNumber,
        guaranteeNumber: ob.guaranteeNumber,
        instrumentType: ob.instrumentType,
        issuingBank: ob.issuingBank,
        customerName: ob.customerName,
        entityType: ob.entityType,
        entityNumber: ob.entityNumber,
        amountDisplay: ob.amountDisplay,
        currency: cur,
        expiryDate: ob.expiryDate,
        claimExpiryDate: ob.claimExpiryDate,
        daysToExpiry: expDays,
        effectiveStatus: effStatus,
        verificationStatus: ob.verificationStatus,
      });
    }

    for (const f of flags) {
      if (f.severity === 'CRITICAL') criticalComplianceCount += 1;
      criticalAlerts.push({
        obligationId: ob._id,
        obligationNumber: ob.obligationNumber,
        guaranteeNumber: ob.guaranteeNumber,
        customerName: ob.customerName,
        entityNumber: ob.entityNumber,
        ...f,
      });
    }
  }

  const collapseCurrency = (map) => Object.fromEntries(
    Object.entries(map).map(([cur, vals]) => [cur, { ...sumMinorUnits(vals, cur), currency: cur }]),
  );

  upcomingExpiries.sort((a, b) => (a.daysToExpiry ?? 9999) - (b.daysToExpiry ?? 9999));
  const sevRank = { CRITICAL: 0, HIGH: 1, MEDIUM: 2 };
  criticalAlerts.sort((a, b) => (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9));

  return {
    asOf: now.toISOString(),
    totals: {
      totalObligations: obligations.length,
      openObligations: activeCount + upcomingCount + expiringSoonCount + extendedCount + expiredCount,
      activeCount,
      upcomingCount,
      expiringSoonCount,
      expiredCount,
      extendedCount,
      releasedCount,
      invokedCount,
      pendingVerificationCount,
      pendingAmendmentCount,
      criticalComplianceCount,
      unacknowledgedReminders: pendingReminders.length,
      vaultDocumentCount: docCount,
      activeExposureByCurrency: collapseCurrency(activeExposureByCurrency),
    },
    exposureByInstrument: Object.values(byInstrumentType).map((x) => ({
      instrumentType: x.instrumentType,
      count: x.count,
      totals: collapseCurrency(x.byCurrency),
    })),
    exposureByBank: Object.values(byBank)
      .map((x) => ({ bank: x.bank, count: x.count, totals: collapseCurrency(x.byCurrency) }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 12),
    upcomingExpiries: upcomingExpiries.slice(0, 30),
    criticalAlerts: criticalAlerts.slice(0, 30),
    pendingReminders: pendingReminders.slice(0, 20),
    settings,
  };
}

/** Calendar & chronological timeline events for expiry, claim, renewal, and contractual milestones. */
export async function getCalendarTimeline({ plantId, from = null, to = null }) {
  const pid = OID(plantId);
  const now = new Date();
  const fromDate = from ? new Date(from) : new Date(now.getTime() - 30 * DAY_MS);
  const toDate = to ? new Date(to) : new Date(now.getTime() + 180 * DAY_MS);

  const obligations = await FinancialObligation.find({
    plant: pid,
    archivedAt: null,
    status: { $nin: ['RELEASED', 'INVOKED'] },
  }).setOptions(SYS_OPTS).lean();

  const events = [];
  const pushIfInRange = (ob, track, label, date) => {
    if (!date) return;
    const d = new Date(date);
    if (Number.isNaN(d.getTime()) || d < fromDate || d > toDate) return;
    const days = daysUntilDate(d, now);
    events.push({
      id: `${S(ob._id)}:${track}:${d.toISOString().slice(0, 10)}`,
      date: d.toISOString().slice(0, 10),
      track,
      label,
      daysRemaining: days,
      urgency: days < 0 ? 'OVERDUE' : days <= 7 ? 'CRITICAL' : days <= 30 ? 'WARNING' : 'UPCOMING',
      obligationId: ob._id,
      obligationNumber: ob.obligationNumber,
      guaranteeNumber: ob.guaranteeNumber,
      instrumentType: ob.instrumentType,
      issuingBank: ob.issuingBank,
      customerName: ob.customerName,
      entityNumber: ob.entityNumber,
      amountDisplay: ob.amountDisplay,
      currency: ob.currency || 'INR',
      verificationStatus: ob.verificationStatus,
    });
  };

  for (const ob of obligations) {
    pushIfInRange(ob, 'EXPIRY', `${ob.instrumentType} Expiry`, ob.expiryDate);
    pushIfInRange(ob, 'CLAIM_EXPIRY', `${ob.instrumentType} Claim Deadline`, ob.claimExpiryDate);
    pushIfInRange(ob, 'RENEWAL', `${ob.instrumentType} Renewal Due`, ob.renewalDueDate);
    pushIfInRange(ob, 'CONTRACT_OBLIGATION', 'Contractual Obligation', ob.contractualDeadline);
  }

  events.sort((a, b) => a.date.localeCompare(b.date));
  return {
    from: fromDate.toISOString().slice(0, 10),
    to: toDate.toISOString().slice(0, 10),
    events,
  };
}

export default {
  istDayNumber,
  daysUntilDate,
  normalizeGuaranteeKey,
  parseScheduleDays,
  computeEffectiveStatus,
  evaluateObligationCompliance,
  getOrCreateSettings,
  serializeObligation,
  createObligation,
  verifyObligation,
  updateObligation,
  requestAmendment,
  decideAmendment,
  archiveObligation,
  getFinanceDashboard,
  getCalendarTimeline,
};
