import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { BusinessDocument, DOC_TYPES, normaliseReference, APPROVABLE_TYPES, APPROVAL_STATUSES } from '../../models/businessDocument.js';
import { inspectFile, sanitizeFileName, TYPES } from './fileInspection.js';
import { scanBuffer } from './malwareScan.js';
import documentStore from './documentStore.js';
import { recordAudit } from '../audit.js';
import { allowedPlantIds } from '../../tenancy/plantScope.js';

/**
 * Business documents: what the customer sends, filed against the lead or the
 * sales order it belongs to.
 *
 * ── The customer PO is special ────────────────────────────────────────────
 *
 * On a sales order, a CUSTOMER_PO is the commercial basis of everything after
 * it: production is released against it, and every tax invoice prints its
 * number and date ("Buyer's order no. & date"). So uploading one:
 *
 *   needs the PO number and PO date (not in the future);
 *   refuses a PO number already recorded on another live order of the same
 *     customer, unless the user confirms it is a blanket PO and says why —
 *     the acknowledgement is stored on the document and audited;
 *   keeps the order header in step: an empty header is filled from the PO;
 *     a different header is only replaced on explicit confirmation, and never
 *     once the order is invoiced (the invoices already printed it).
 *
 * A confirmed order needs a PO or LOI on file (modules/businessDocuments/poGate.js).
 *
 * ── Records ───────────────────────────────────────────────────────────────
 *
 * Write-once: a correction is a new version superseding the old one.
 * Never deleted: voided with a reason, still listed, still downloadable.
 * Plant-scoped by the tenancy plugin: every query here only sees the plants
 * the signed-in user is assigned to.
 */

const ROUTE_BASE = '/api/business-documents';

/* ------------------------------------------------------------------------ *
 * Configuration
 * ------------------------------------------------------------------------ */

export const maxBytes = () => Math.min(50, Math.max(1, Number(process.env.DOCUMENTS_MAX_MB) || 25)) * 1024 * 1024;
const allowLegacyOffice = () => process.env.DOCUMENTS_ALLOW_LEGACY_OFFICE === 'true';
const MAX_ACTIVE_PER_RECORD = 100;

/** Documents that commit the customer — at least one must be on a confirmed order. */
export const COMMITMENT_TYPES = ['CUSTOMER_PO', 'LOI'];
const NEEDS_REFERENCE = ['CUSTOMER_PO', 'PO_AMENDMENT'];
const NEEDS_DATE = ['CUSTOMER_PO', 'PO_AMENDMENT', 'LOI'];

/**
 * Which records take documents, which kinds, and who may do what.
 * Permissions are this application's native `<module>.<action>` keys; any one
 * listed is enough. Adding Shipment (dispatch documents) later is one entry
 * here plus 'Shipment' in ENTITY_TYPES of the model.
 */
export const ENTITIES = Object.freeze({
  Lead: {
    model: 'Lead',
    label: 'lead',
    docTypes: ['ENQUIRY', 'TENDER', 'SPECIFICATION', 'DRAWING', 'DATASHEET', 'GTP', 'CUSTOMER_PO', 'LOI', 'CORRESPONDENCE', 'OTHER'],
    select: 'number leadNumber code title companyName customer plant stage status',
    numberOf: (d) => d.number || d.leadNumber || d.code || d.title || d.companyName || 'lead',
    closed: () => false,
    permissions: {
      read: ['sales.read'],
      write: ['sales.create', 'sales.update'],
      void: ['sales.approve', 'sales.delete', 'admin.update'],
    },
  },
  CostingRequest: {
    model: 'CostingRequest',
    label: 'costing request',
    docTypes: ['ENQUIRY', 'SPECIFICATION', 'DRAWING', 'DATASHEET', 'GTP', 'TENDER', 'COST_SHEET', 'QUOTE_FROM_SUPPLIER', 'CORRESPONDENCE', 'OTHER'],
    select: 'number customer plant status',
    numberOf: (d) => d.number || 'costing request',
    closed: (d) => d.status === 'CANCELLED',
    permissions: {
      read: ['costing.read'],
      write: ['costing.create', 'costing.update'],
      void: ['costing.approve', 'admin.update'],
    },
  },
  Plant: {
    model: 'Plant',
    label: 'plant',
    docTypes: ['GST_CERTIFICATE', 'PAN_CARD', 'INCORPORATION', 'UDYAM', 'ISO_CERTIFICATE', 'BIS_LICENCE', 'TYPE_TEST_REPORT', 'FACTORY_LICENCE', 'POLLUTION_CONSENT', 'FIRE_NOC', 'INSURANCE', 'BANK_LETTER', 'COMPANY_PROFILE', 'VENDOR_REGISTRATION', 'POLICY', 'OTHER'],
    select: 'code name',
    numberOf: (d) => d.code || d.name || 'plant',
    closed: () => false,
    plantOf: (d) => d._id,
    /* Company documents get a register number in the plant's own sequence. */
    numbering: (d) => ({ key: `company-documents:${d._id}`, prefix: `${String(d.code || 'PLANT').toUpperCase()}/DOC/`, pad: 4 }),
    permissions: {
      read: ['admin.read', 'sales.read', 'accounts.read', 'purchase.read'],
      write: ['admin.create', 'admin.update'],
      void: ['admin.update'],
    },
  },
  Employee: {
    model: 'Employee',
    label: 'employee',
    docTypes: ['OFFER_LETTER', 'APPOINTMENT_LETTER', 'ID_PROOF', 'ADDRESS_PROOF', 'PAN_CARD', 'BANK_LETTER', 'EDUCATION', 'EXPERIENCE', 'MEDICAL_FITNESS', 'NDA', 'EXIT_DOCUMENTS', 'OTHER'],
    select: 'code name plant',
    numberOf: (d) => d.code || d.name || 'employee',
    closed: () => false,
    permissions: { read: ['hr.read'], write: ['hr.create', 'hr.update'], void: ['hr.approve', 'admin.update'] },
  },
  SalesOrder: {
    model: 'SalesOrder',
    label: 'sales order',
    docTypes: ['CUSTOMER_PO', 'PO_AMENDMENT', 'LOI', 'ABG', 'PBG', 'BANK_GUARANTEE', 'CONTRACT_AGREEMENT', 'INVOICE_COPY', 'PAYMENT_PROOF', 'INSURANCE', 'FINANCIAL_APPROVAL', 'GTP', 'DRAWING', 'SPECIFICATION', 'DATASHEET', 'TENDER', 'ENQUIRY', 'CORRESPONDENCE', 'OTHER'],
    select: 'number customer plant lead status confirmedAt invoiceStatus customerPoNumber customerPoDate inquiry inquiryNumber',
    numberOf: (d) => d.number || 'sales order',
    closed: (d) => d.status === 'CANCELLED',
    /* Design files its own drawings, GTP, datasheets and specifications on the order, for the
       customer's approval through Sales. Everything else, and the approval itself, stays with Sales. */
    designTypes: ['GTP', 'DRAWING', 'SPECIFICATION', 'DATASHEET'],
    permissions: {
      /* Design (and the costing desk) read the order's GTP, drawings and specification: the order
         is handed to Design with them. Writing stays with Sales. */
      read: ['sales.read', 'accounts.read', 'design.read', 'costing.read'],
      write: ['sales.create', 'sales.update'],
      upload: ['sales.create', 'sales.update', 'design.update'],
      void: ['sales.approve', 'sales.delete', 'admin.update'],
    },
  },
  /* A pre-sales order inquiry: Sales' requirement and attachments, Design's drawings and GTP. */
  OrderInquiry: {
    model: 'OrderInquiry',
    label: 'order inquiry',
    docTypes: ['ENQUIRY', 'SPECIFICATION', 'TENDER', 'GTP', 'DRAWING', 'DATASHEET', 'CORRESPONDENCE', 'OTHER'],
    select: 'number customer plant lead status salesOrder',
    numberOf: (d) => d.number || 'order inquiry',
    closed: (d) => ['CANCELLED', 'LOST', 'CONVERTED'].includes(d.status),
    designTypes: ['GTP', 'DRAWING', 'SPECIFICATION', 'DATASHEET', 'OTHER'],
    permissions: {
      read: ['sales.read', 'design.read'],
      write: ['sales.create', 'sales.update'],
      upload: ['sales.create', 'sales.update', 'design.update'],
      void: ['sales.approve', 'design.approve', 'admin.update'],
    },
  },
});

/** Records whose drawings / GTP carry the customer's approval (reviewing · approved · not approved). */
export const APPROVAL_ENTITIES = ['SalesOrder', 'OrderInquiry'];

/** Whether this person writes as Sales (any document) or only as Design (its own kinds). */
export const writesAsSales = (cfg, actor) => (cfg.permissions.write || []).some((k) => actor?.permissionSet?.has?.(k));

/* ------------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------------ */

export const httpError = (status, message, code, details) => Object.assign(new Error(message), {
  status, statusCode: status, code, details, expose: true,
});
const badRequest = (m, code = 'BAD_REQUEST', d) => httpError(400, m, code, d);
const notFound = (m) => httpError(404, m, 'NOT_FOUND');
const conflict = (m, code = 'CONFLICT', d) => httpError(409, m, code, d);

const isId = (v) => typeof v === 'string' ? /^[a-f0-9]{24}$/i.test(v) : mongoose.isValidObjectId(v);
const oid = (v) => new mongoose.Types.ObjectId(String(v));
const CONTROL = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;
const clean = (v, max) => (v == null ? '' : String(v).replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, max));
const ymd = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);
const truthy = (v) => v === true || v === 'true' || v === '1' || v === 'on';
const actorName = (a) => a?.name || a?.fullName || a?.email || 'system';

const warned = new Set();
function warnOnce(key, err) {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`[business-documents] ${key}: ${err?.message || err}`);
}

function audit(entry) {
  return recordAudit({ module: 'sales', ...entry }).catch((err) => warnOnce(`audit ${entry.action}`, err));
}

/* The lead timeline is optional: used when present, skipped (with one warning) when not. */
let timelinePromise;
async function timelineEvent(payload) {
  timelinePromise ||= import('../leadTimeline.js').then((m) => m.timeline || m.default?.timeline || null).catch((err) => { warnOnce('timeline', err); return null; });
  const t = await timelinePromise;
  if (!t?.attachment) return;
  try { await t.attachment(payload); } catch (err) { warnOnce('timeline write', err); }
}

export function entityConfig(entityType) {
  if (typeof entityType !== 'string' || !Object.hasOwn(ENTITIES, entityType)) {
    throw notFound('Documents cannot be attached to that kind of record.');
  }
  return ENTITIES[entityType];
}

const Model = (cfg) => {
  /* Resolved at call time, never captured: the sales upgrade recompiles
     SalesOrder, and a captured class would miss its added fields. */
  const M = mongoose.models[cfg.model];
  if (!M) throw httpError(503, `The ${cfg.label} module is not loaded.`, 'MODULE_MISSING');
  return M;
};

/** The parent record — through the plant-scoped model, so another plant's record is "not found". */
export async function loadParent(entityType, entityId) {
  const cfg = entityConfig(entityType);
  if (!isId(String(entityId || ''))) throw notFound(`That ${cfg.label} was not found.`);
  const parent = await Model(cfg).findById(entityId).select(cfg.select).lean();
  if (!parent) throw notFound(`That ${cfg.label} was not found.`);
  return { cfg, parent };
}

export function isCommitted(order) {
  if (!order) return false;
  if (order.confirmedAt) return true;
  if (order.invoiceStatus && order.invoiceStatus !== 'NOT_INVOICED') return true;
  return ['CONFIRMED', 'IN_PRODUCTION', 'READY', 'DISPATCHED', 'PARTIALLY_DELIVERED', 'DELIVERED', 'COMPLETED', 'CLOSED'].includes(order.status);
}

function toDto(d, entityType, entityId) {
  const type = Object.values(TYPES).find((t) => t.mime === d.file?.mimeType);
  return {
    _id: d._id,
    entityType,
    entityId,
    docType: d.docType,
    docTypeLabel: DOC_TYPES[d.docType] || d.docType,
    title: d.title,
    docNumber: d.docNumber || null,
    reference: d.reference || null,
    documentDate: d.documentDate ? ymd(d.documentDate) : null,
    validUntil: d.validUntil ? ymd(d.validUntil) : null,
    expiry: d.validUntil ? (new Date(d.validUntil) < new Date() ? 'EXPIRED' : new Date(d.validUntil) < new Date(Date.now() + 30 * 864e5) ? 'EXPIRING' : 'VALID') : null,
    amount: d.amount ?? null,
    currency: d.currency || null,
    notes: d.notes || '',
    status: d.status,
    version: d.version || 1,
    supersedes: d.supersedes || null,
    supersededBy: d.supersededBy || null,
    supersededAt: d.supersededAt || null,
    approvable: APPROVAL_ENTITIES.includes(entityType) && APPROVABLE_TYPES.includes(d.docType),
    approval: d.approval?.status ? {
      status: d.approval.status, remark: d.approval.remark || '', at: d.approval.at || null, byName: d.approval.byName || '',
      history: (d.approval.history || []).map((h) => ({ status: h.status, remark: h.remark || '', at: h.at, byName: h.byName || '' })),
    } : null,
    file: {
      name: d.file?.name,
      mimeType: d.file?.mimeType,
      ext: d.file?.ext,
      size: d.file?.size,
      sha256: d.file?.sha256,
      flags: d.file?.flags || [],
      scanned: Boolean(d.file?.scan?.engine),
      previewable: Boolean(type?.inline),
    },
    uploadedAt: d.createdAt,
    uploadedByName: d.uploadedByName || null,
    voidedAt: d.voidedAt || null,
    voidedByName: d.voidedByName || null,
    voidReason: d.voidReason || null,
    duplicateAck: d.duplicateAck?.at ? { at: d.duplicateAck.at, byName: d.duplicateAck.byName, reason: d.duplicateAck.reason, orders: d.duplicateAck.orders || [] } : null,
    headerSync: d.headerSync?.action ? d.headerSync : null,
    carriedFrom: d.carriedFrom?.doc ? d.carriedFrom : null,
    url: `${ROUTE_BASE}/${entityType}/${entityId}/${d._id}/file`,
  };
}

/* ------------------------------------------------------------------------ *
 * Field validation (multipart fields arrive as strings)
 * ------------------------------------------------------------------------ */

export function validateFields(cfg, raw = {}, { today = new Date() } = {}) {
  const docType = clean(raw.docType, 30).toUpperCase();
  if (!cfg.docTypes.includes(docType)) {
    throw badRequest(`Choose what this document is (${cfg.docTypes.map((t) => DOC_TYPES[t]).join(', ')}).`, 'DOC_TYPE');
  }

  const reference = clean(raw.reference, 60);
  if (NEEDS_REFERENCE.includes(docType) && !reference) throw badRequest(`Enter the ${docType === 'CUSTOMER_PO' ? 'PO number' : 'amendment number'} as printed on the document.`, 'REFERENCE_REQUIRED');
  if (reference && !normaliseReference(reference)) throw badRequest('The reference must contain letters or digits.', 'REFERENCE_INVALID');

  let documentDate = null;
  const dateText = clean(raw.documentDate, 10);
  if (dateText) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateText) || Number.isNaN(Date.parse(`${dateText}T00:00:00Z`))) throw badRequest('The document date must be a date (YYYY-MM-DD).', 'DATE_INVALID');
    documentDate = new Date(`${dateText}T00:00:00Z`);
    if (ymd(documentDate) !== dateText) throw badRequest('The document date is not a real calendar date.', 'DATE_INVALID');
    const tomorrow = new Date(today.getTime() + 36 * 3600 * 1000); // time-zone slack for IST users
    if (documentDate > tomorrow) throw badRequest('The document date is in the future.', 'DATE_FUTURE');
    if (documentDate < new Date('2000-01-01T00:00:00Z')) throw badRequest('The document date is implausibly old.', 'DATE_INVALID');
  }
  if (NEEDS_DATE.includes(docType) && !documentDate) throw badRequest(`Enter the date printed on the ${DOC_TYPES[docType].toLowerCase()}.`, 'DATE_REQUIRED');

  let amount;
  const amountText = clean(raw.amount, 20).replace(/,/g, '');
  if (amountText) {
    if (!/^\d{1,13}(\.\d{1,2})?$/.test(amountText)) throw badRequest('The amount must be a positive number with at most 2 decimals.', 'AMOUNT_INVALID');
    amount = Number(amountText);
  }
  const currency = clean(raw.currency, 3).toUpperCase() || 'INR';
  if (!/^[A-Z]{3}$/.test(currency)) throw badRequest('Currency must be a 3-letter code such as INR.', 'CURRENCY_INVALID');

  const supersedes = clean(raw.supersedes, 24);
  if (supersedes && !isId(supersedes)) throw badRequest('The document to replace is not valid.', 'SUPERSEDES_INVALID');

  let validUntil;
  const validText = clean(raw.validUntil, 10);
  if (validText) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(validText) || Number.isNaN(Date.parse(`${validText}T00:00:00Z`))) throw badRequest('"Valid until" must be a date (YYYY-MM-DD).', 'DATE_INVALID');
    validUntil = new Date(`${validText}T00:00:00Z`);
    if (documentDate && validUntil < documentDate) throw badRequest('"Valid until" is before the document date.', 'DATE_INVALID');
  }
  const duplicateReason = clean(raw.duplicateReason, 500);
  return {
    docType,
    title: clean(raw.title, 120) || `${DOC_TYPES[docType]}${reference ? ` ${reference}` : ''}`,
    reference: reference || undefined,
    documentDate: documentDate || undefined,
    validUntil,
    amount,
    currency,
    notes: clean(raw.notes, 1000) || undefined,
    supersedes: supersedes || undefined,
    acknowledgeDuplicate: truthy(raw.acknowledgeDuplicate),
    duplicateReason: duplicateReason || undefined,
    syncHeader: truthy(raw.syncHeader),
    approvalStatus: approvalStatusOf(raw.approvalStatus),
  };
}

/** A posted approval status, or undefined; anything else is refused. */
function approvalStatusOf(raw) {
  const v = clean(raw, 20).toUpperCase();
  if (!v) return undefined;
  if (!APPROVAL_STATUSES.includes(v)) throw badRequest('Approval status must be Reviewing, Approved, Not approved or On hold.', 'APPROVAL_INVALID');
  return v;
}

/* ------------------------------------------------------------------------ *
 * Customer PO rules (pure where possible, for tests)
 * ------------------------------------------------------------------------ */

/**
 * What uploading this PO does to the order header.
 *   { action: 'FILLED' | 'MATCHED' | 'REPLACED', set?: { customerPoNumber, customerPoDate } }
 * or throws 409 with the exact discrepancy.
 */
export function decideHeaderSync({ order, input, superseded }) {
  const headerNo = clean(order.customerPoNumber, 60);
  const headerDate = order.customerPoDate ? ymd(order.customerPoDate) : null;
  const docDate = ymd(input.documentDate);
  const numberSame = headerNo && normaliseReference(headerNo) === normaliseReference(input.reference);
  const dateSame = headerDate && headerDate === docDate;
  const set = { customerPoNumber: input.reference, customerPoDate: input.documentDate };

  if (!headerNo) return { action: 'FILLED', set }; // nothing typed on the order yet
  if (numberSame && (dateSame || !headerDate)) return dateSame ? { action: 'MATCHED' } : { action: 'FILLED', set };

  const details = { header: { number: headerNo || null, date: headerDate }, document: { number: input.reference, date: docDate } };
  const invoiced = order.invoiceStatus && order.invoiceStatus !== 'NOT_INVOICED';
  if (invoiced) {
    throw conflict(
      `${order.number} is already invoiced against PO ${headerNo || '—'}${headerDate ? ` dated ${headerDate}` : ''}. ` +
      `This document says ${input.reference} dated ${docDate}. The PO reference of an invoiced order cannot change; ` +
      'if the invoice is wrong, correct it through accounts (credit note), then upload the document again.',
      'PO_MISMATCH_INVOICED', details,
    );
  }
  /* A corrected PO replacing the document the header was taken from follows automatically. */
  const followsReplaced = superseded && normaliseReference(superseded.reference) === normaliseReference(headerNo);
  if (followsReplaced || input.syncHeader) return { action: 'REPLACED', set };
  throw conflict(
    `${order.number} records PO ${headerNo || '—'}${headerDate ? ` dated ${headerDate}` : ''}, but this document is ` +
    `${input.reference} dated ${docDate}. Check which is right. To make the order follow this document, confirm the replacement.`,
    'PO_MISMATCH', details,
  );
}

/**
 * Live orders of the same customer already carrying this PO number — from
 * other orders' PO documents and from order headers typed by hand.
 * Read across plants (a PO number is the customer's, not the plant's), but
 * other plants' order numbers are not revealed.
 */
export async function findPoDuplicates({ customer, reference, excludeOrderId }) {
  if (!customer || !reference) return { visible: [], hidden: 0 };
  const key = normaliseReference(reference);
  const SO = mongoose.models.SalesOrder;
  const unscoped = { skipPlantScope: true };

  const fromDocs = await BusinessDocument.find({
    entityType: 'SalesOrder', docType: 'CUSTOMER_PO', status: 'ACTIVE', customer, referenceKey: key, entityId: { $ne: excludeOrderId },
  }).select('entityId').setOptions(unscoped).lean();

  /* Headers are typed by hand ("PO-11", "po 11", "PO/11"): match the same
     letters and digits in order, ignoring everything between them. The key is
     [A-Z0-9] only, so nothing in it needs escaping, and the pattern is linear. */
  const gap = '[^A-Za-z0-9]*';
  const loose = new RegExp(`^${gap}${key.split('').join(gap)}${gap}$`, 'i');
  const fromHeaders = SO && key
    ? await SO.find({ customer, _id: { $ne: excludeOrderId }, customerPoNumber: loose })
      .select('_id').setOptions(unscoped).lean()
    : [];

  const ids = [...new Set([...fromDocs.map((d) => String(d.entityId)), ...fromHeaders.map((o) => String(o._id))])];
  if (!ids.length || !SO) return { visible: [], hidden: 0 };
  const orders = await SO.find({ _id: { $in: ids.map(oid) }, status: { $ne: 'CANCELLED' } })
    .select('number plant').setOptions(unscoped).lean();
  const allowed = await allowedPlantIds(); // null = all plants
  const visible = [];
  let hidden = 0;
  for (const o of orders) {
    if (!allowed || allowed.includes(String(o.plant))) visible.push(o.number);
    else hidden += 1;
  }
  return { visible: visible.sort(), hidden };
}

/* ------------------------------------------------------------------------ *
 * Registration — shared by upload and carry-forward
 * ------------------------------------------------------------------------ */

/** Pure: "NEMR001/DOC/" + 7 → "NEMR001/DOC/0007". Tested. */
export const formatDocNumber = (prefix, seq, pad = 4) => `${prefix}${String(seq).padStart(pad, '0')}`;

/**
 * Next number of a register sequence (one counter per plant). Atomic $inc on a
 * counter document; numbers are never reused, even if a document is voided.
 */
export async function nextDocNumber({ key, prefix, pad = 4 }, db = mongoose.connection.db) {
  const res = await db.collection('business_document_counters').findOneAndUpdate(
    { _id: key }, { $inc: { seq: 1 }, $setOnInsert: { prefix } }, { upsert: true, returnDocument: 'after' },
  );
  const seq = res?.value?.seq ?? res?.seq;
  return formatDocNumber(prefix, seq, pad);
}

async function prepare({ entityType, cfg, parent, input, actor }) {
  if (cfg.closed(parent)) throw conflict(`${cfg.numberOf(parent)} is cancelled; documents can no longer be added.`, 'RECORD_CLOSED');

  const active = await BusinessDocument.countDocuments({ entityType, entityId: parent._id, status: 'ACTIVE' });
  if (active >= MAX_ACTIVE_PER_RECORD) throw conflict(`${cfg.numberOf(parent)} already has ${active} active documents. Void the ones no longer needed first.`, 'TOO_MANY');

  let superseded = null;
  if (input.supersedes) {
    superseded = await BusinessDocument.findOne({ _id: oid(input.supersedes), entityType, entityId: parent._id }).lean();
    if (!superseded) throw notFound('The document to replace is not on this record.');
    if (superseded.status !== 'ACTIVE') throw conflict('That document has already been replaced or voided.', 'NOT_ACTIVE');
    if (superseded.docType !== input.docType) throw badRequest(`A ${DOC_TYPES[superseded.docType].toLowerCase()} can only be replaced by another ${DOC_TYPES[superseded.docType].toLowerCase()}.`, 'SUPERSEDE_TYPE');
  }

  let duplicateAck;
  let header = null;
  if (entityType === 'SalesOrder' && input.docType === 'CUSTOMER_PO') {
    const dups = await findPoDuplicates({ customer: parent.customer, reference: input.reference, excludeOrderId: parent._id });
    if (dups.visible.length || dups.hidden) {
      const where = [
        ...dups.visible,
        ...(dups.hidden ? [`${dups.hidden} order(s) in another plant`] : []),
      ].join(', ');
      if (!input.acknowledgeDuplicate) {
        throw conflict(
          `PO ${input.reference} of this customer is already recorded on ${where}. If one PO covers several orders (a blanket PO), confirm it and give a reason; otherwise check the PO number.`,
          'DUPLICATE_CUSTOMER_PO', { orders: dups.visible, otherPlants: dups.hidden },
        );
      }
      if (!input.duplicateReason || input.duplicateReason.length < 5) throw badRequest('Say why the same PO is on more than one order (at least 5 characters).', 'DUPLICATE_REASON');
      duplicateAck = { at: new Date(), by: actor?._id, byName: actorName(actor), reason: input.duplicateReason, orders: dups.visible };
    }
    header = decideHeaderSync({ order: parent, input, superseded });
  }
  return { superseded, duplicateAck, header };
}

async function commit({ entityType, cfg, parent, input, file, prepared, actor, carried = null }) {
  const { superseded, duplicateAck, header } = prepared;
  /* A replacement keeps its register number; a new document takes the next one. */
  const docNumber = cfg.numbering ? (superseded?.docNumber || await nextDocNumber(cfg.numbering(parent))) : undefined;
  const now = new Date();

  /* 1. Claim the version being replaced (only if it is still ACTIVE). */
  if (superseded) {
    const claim = await BusinessDocument.updateOne({ _id: superseded._id, status: 'ACTIVE' }, { $set: { status: 'SUPERSEDED', supersededAt: now } });
    if (!claim.modifiedCount) throw conflict('That document was replaced or voided a moment ago. Refresh and try again.', 'NOT_ACTIVE');
  }

  /* 2. The record. */
  let doc;
  try {
    doc = await BusinessDocument.create({
      entityType,
      entityId: parent._id,
      entityNumber: cfg.numberOf(parent),
      customer: parent.customer || undefined,
      plant: (cfg.plantOf ? cfg.plantOf(parent) : parent.plant) || undefined,
      docType: input.docType,
      title: input.title,
      reference: input.reference,
      documentDate: input.documentDate,
      validUntil: input.validUntil,
      amount: input.amount,
      currency: input.currency,
      notes: input.notes,
      version: superseded ? (superseded.version || 1) + 1 : 1,
      docNumber,
      supersedes: superseded?._id,
      file,
      uploadedBy: actor?._id,
      uploadedByName: actorName(actor),
      duplicateAck,
      ...(carried ? { carriedFrom: carried.from } : {}),
      ...(carried?.approval ? { approval: carried.approval } : APPROVAL_ENTITIES.includes(entityType) && APPROVABLE_TYPES.includes(input.docType) ? (() => {
        const status = input.approvalStatus || 'REVIEWING';
        const entry = { status, at: new Date(), by: actor?._id, byName: actorName(actor), remark: 'Attached' };
        return { approval: { ...entry, history: [entry] } };
      })() : {}),
      headerSync: header ? {
        action: header.action,
        previousNumber: header.action === 'REPLACED' ? parent.customerPoNumber : undefined,
        previousDate: header.action === 'REPLACED' ? parent.customerPoDate : undefined,
      } : undefined,
    });
  } catch (err) {
    if (superseded) {
      await BusinessDocument.updateOne({ _id: superseded._id, status: 'SUPERSEDED' }, { $set: { status: 'ACTIVE' }, $unset: { supersededAt: 1 } }).catch(() => {});
    }
    throw err;
  }

  const warnings = [];
  if (superseded) {
    await BusinessDocument.updateOne({ _id: superseded._id }, { $set: { supersededBy: doc._id } })
      .catch((err) => warnings.push(`The previous version could not be linked: ${err.message}`));
  }

  /* 3. Order header. Through the driver: the sales upgrade recompiles
        SalesOrder, and a stale class would silently drop the fields. */
  if (header?.set) {
    try {
      await Model(cfg).collection.updateOne({ _id: parent._id }, { $set: { ...header.set, updatedAt: now } });
      await audit({
        action: 'UPDATE', entityType: 'SalesOrder', entityId: parent._id, entityNumber: cfg.numberOf(parent), actor,
        message: header.action === 'FILLED'
          ? `Customer PO set from document: ${input.reference} dated ${ymd(input.documentDate)}`
          : `Customer PO replaced from document: ${parent.customerPoNumber || '—'} (${ymd(parent.customerPoDate) || '—'}) → ${input.reference} (${ymd(input.documentDate)})`,
      });
    } catch (err) {
      warnings.push(`The order's PO number could not be updated (${err.message}). Set it on the order by hand.`);
    }
  }

  /* 4. Audit and timeline — best effort, never undo a stored document. */
  await audit({
    action: 'UPLOAD', entityType, entityId: parent._id, entityNumber: cfg.numberOf(parent), actor,
    message: `${DOC_TYPES[input.docType]}${input.reference ? ` ${input.reference}` : ''} attached: ${file.name} (${Math.max(1, Math.round(file.size / 1024))} KB, sha256 ${file.sha256.slice(0, 12)}…)` +
      `${superseded ? `, replacing v${superseded.version || 1}` : ''}${duplicateAck ? ` — same PO also on ${duplicateAck.orders.join(', ') || 'another plant'}: ${duplicateAck.reason}` : ''}`,
  });
  await timelineEvent({
    lead: entityType === 'Lead' ? parent._id : parent.lead,
    customer: parent.customer,
    action: 'ADDED',
    title: `${DOC_TYPES[input.docType]}${input.reference ? ` ${input.reference}` : ''} attached to ${cfg.numberOf(parent)}`,
    body: file.name,
    entityType, entityId: parent._id, entityNumber: cfg.numberOf(parent),
    badge: input.docType, actor,
  });

  let financeSync = null;
  if (entityType === 'SalesOrder') {
    try {
      const { syncBusinessDocumentToFinance } = await import('../../modules/finance/syncService.js');
      const synced = await syncBusinessDocumentToFinance(doc.toObject(), { actor });
      if (synced?.document || synced?.folderPath) {
        financeSync = {
          synced: Boolean(synced.synced || synced.alreadyExists),
          category: synced.document?.category || null,
          categoryLabel: synced.categoryLabel || null,
          folderPath: synced.folderPath || null,
        };
      }
    } catch (err) {
      console.warn('[finance-sync] SalesOrder BusinessDocument sync skipped:', err?.message);
    }
  }

  return {
    document: toDto(doc.toObject(), entityType, String(parent._id)),
    warnings,
    ...(financeSync ? { financeSync } : {}),
  };
}

/* ------------------------------------------------------------------------ *
 * Public operations
 * ------------------------------------------------------------------------ */

export async function listDocuments({ entityType, entityId }) {
  const { parent } = await loadParent(entityType, entityId);
  const rows = await BusinessDocument.find({ entityType, entityId: parent._id }).sort({ createdAt: -1 }).lean();
  return rows.map((d) => toDto(d, entityType, String(parent._id)));
}

export async function uploadDocument({ entityType, entityId, file, fields, actor }) {
  const { cfg, parent } = await loadParent(entityType, entityId);
  /* Design (upload, not write) files only its own kinds: drawings, GTP, datasheets, specifications. */
  const kind = String(fields?.docType || '').trim().toUpperCase();
  if (cfg.designTypes && actor?.permissionSet && !writesAsSales(cfg, actor) && !cfg.designTypes.includes(kind)) {
    throw httpError(403, `Design attaches ${cfg.designTypes.map((t) => DOC_TYPES[t]).join(', ')} here; ${DOC_TYPES[kind] || 'that document'} is filed by Sales.`, 'FORBIDDEN');
  }
  const input = validateFields(cfg, fields);

  if (!file?.buffer?.length) throw badRequest('No file received. Attach it in the "file" field.', 'NO_FILE');
  if (file.buffer.length > maxBytes()) throw httpError(413, `Files are limited to ${maxBytes() / 1024 / 1024} MB.`, 'TOO_LARGE');

  const type = inspectFile(file.buffer, file.originalname, { allowLegacyOffice: allowLegacyOffice() });
  const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');

  const same = await BusinessDocument.findOne({ entityType, entityId: parent._id, 'file.sha256': sha256, status: 'ACTIVE' }).select('title version').lean();
  if (same) throw conflict(`This exact file is already attached as "${same.title}".`, 'DUPLICATE_FILE');

  const scan = await scanBuffer(file.buffer);
  if (scan.scanned && !scan.clean) {
    await audit({ action: 'UPLOAD', entityType, entityId: parent._id, entityNumber: cfg.numberOf(parent), actor, message: `BLOCKED by virus scanner (${scan.signature}): ${clean(file.originalname, 120)}` });
    throw httpError(422, `The virus scanner flagged this file (${scan.signature}). It was not saved.`, 'MALWARE');
  }

  /* Every rule that can refuse runs BEFORE the bytes are stored. */
  const prepared = await prepare({ entityType, cfg, parent, input, actor });

  const name = sanitizeFileName(file.originalname, type.ext);
  const stored = await documentStore.putFile({
    buffer: file.buffer, fileName: name, mimeType: type.mime,
    metadata: { entityType, entityId: parent._id, uploadedBy: actor?._id || null },
  });
  if (stored.sha256 !== sha256) {
    await documentStore.removeOrphan(stored.id);
    throw httpError(500, 'The stored copy did not match the upload. Nothing was saved; try again.', 'STORE_MISMATCH');
  }

  const fileRecord = {
    storage: stored.storage || 'gridfs', id: stored.id, name, originalName: clean(file.originalname, 255) || undefined,
    mimeType: type.mime, ext: type.ext, size: stored.size, sha256,
    flags: [...type.flags, ...(scan.scanned ? [] : scan.error ? ['not-scanned'] : [])],
    scan: scan.scanned ? { engine: scan.engine, at: new Date(), clean: true } : undefined,
  };
  try {
    return await commit({ entityType, cfg, parent, input, file: fileRecord, prepared, actor });
  } catch (err) {
    /* No record points at the bytes yet only if the create itself failed. */
    const recorded = await BusinessDocument.exists({ 'file.id': stored.id }).setOptions({ skipPlantScope: true }).catch(() => true);
    if (!recorded) await documentStore.removeOrphan(stored.id);
    throw err;
  }
}

/** Title and notes are the only things that change after upload. */
export async function updateDocument({ entityType, entityId, docId, fields, actor }) {
  const { cfg, parent } = await loadParent(entityType, entityId);
  if (!isId(String(docId || ''))) throw notFound('That document was not found.');
  const $set = {};
  if (fields?.title !== undefined) {
    const title = clean(fields.title, 120);
    if (!title) throw badRequest('The title cannot be empty.', 'TITLE_REQUIRED');
    $set.title = title;
  }
  if (fields?.notes !== undefined) $set.notes = clean(fields.notes, 1000);
  if (!Object.keys($set).length) throw badRequest('Nothing to change. Only the title and notes can be edited; upload a new version to change anything else.', 'NOTHING_TO_CHANGE');

  const doc = await BusinessDocument.findOneAndUpdate(
    { _id: oid(docId), entityType, entityId: parent._id },
    { $set },
    { new: true },
  ).lean();
  if (!doc) throw notFound('That document was not found.');
  await audit({ action: 'UPDATE', entityType, entityId: parent._id, entityNumber: cfg.numberOf(parent), actor, message: `Document "${doc.title}" details edited` });
  return toDto(doc, entityType, String(parent._id));
}

/**
 * The customer's verdict on a technical document of a sales order: reviewing, approved or not
 * approved. Recorded with who and when, every change kept in the history. Badge only — it holds
 * nothing back in the order workflow.
 */
export async function setApproval({ entityType, entityId, docId, status, remark, actor }) {
  const { cfg, parent } = await loadParent(entityType, entityId);
  if (!APPROVAL_ENTITIES.includes(entityType)) throw badRequest('Approval status is kept on sales order and order inquiry documents only.', 'NOT_APPROVABLE');
  if (!isId(String(docId || ''))) throw notFound('That document was not found.');
  const next = approvalStatusOf(status);
  if (!next) throw badRequest('Choose Reviewing, Approved or Not approved.', 'APPROVAL_REQUIRED');
  const note = clean(remark, 500);
  if (next === 'NOT_APPROVED' && note.length < 5) throw badRequest('Say what the customer did not approve (at least 5 characters).', 'REMARK_REQUIRED');
  if (next === 'ON_HOLD' && note.length < 5) throw badRequest('Say why it is on hold (at least 5 characters).', 'REMARK_REQUIRED');

  const doc = await BusinessDocument.findOne({ _id: oid(docId), entityType, entityId: parent._id }).lean();
  if (!doc) throw notFound('That document was not found.');
  if (!APPROVABLE_TYPES.includes(doc.docType)) throw badRequest(`${DOC_TYPES[doc.docType]} has no customer approval status.`, 'NOT_APPROVABLE');
  if (doc.status !== 'ACTIVE') throw conflict(`This document is ${doc.status.toLowerCase()} — set the status on its current version.`, 'NOT_ACTIVE');
  if (doc.approval?.status === next && (doc.approval?.remark || '') === note) return toDto(doc, entityType, String(parent._id));

  const entry = { status: next, remark: note || undefined, at: new Date(), by: actor?._id, byName: actorName(actor) };
  const res = await BusinessDocument.updateOne(
    { _id: doc._id, status: 'ACTIVE' },
    { $set: { 'approval.status': next, 'approval.remark': note || undefined, 'approval.at': entry.at, 'approval.by': entry.by, 'approval.byName': entry.byName }, $push: { 'approval.history': { $each: [entry], $slice: -50 } } },
  );
  if (!res.matchedCount) throw conflict('This document changed a moment ago. Refresh and try again.', 'NOT_ACTIVE');
  const label = { REVIEWING: 'reviewing', APPROVED: 'approved', NOT_APPROVED: 'not approved', ON_HOLD: 'on hold' }[next];
  await audit({ action: next === 'APPROVED' ? 'APPROVE' : next === 'NOT_APPROVED' ? 'REJECT' : 'UPDATE', entityType, entityId: parent._id, entityNumber: cfg.numberOf(parent), actor,
    message: `${DOC_TYPES[doc.docType]} "${doc.title}" v${doc.version || 1}: customer ${label}${note ? ` — ${note}` : ''}` });
  const after = await BusinessDocument.findById(doc._id).lean();
  return toDto(after, entityType, String(parent._id));
}

export async function voidDocument({ entityType, entityId, docId, reason, actor }) {
  const { cfg, parent } = await loadParent(entityType, entityId);
  if (!isId(String(docId || ''))) throw notFound('That document was not found.');
  const why = clean(reason, 500);
  if (why.length < 5) throw badRequest('Give a reason for voiding (at least 5 characters). It is kept on record.', 'REASON_REQUIRED');

  const doc = await BusinessDocument.findOne({ _id: oid(docId), entityType, entityId: parent._id }).lean();
  if (!doc) throw notFound('That document was not found.');
  if (doc.status !== 'ACTIVE') throw conflict(`This document is already ${doc.status.toLowerCase()}.`, 'NOT_ACTIVE');

  if (entityType === 'SalesOrder' && COMMITMENT_TYPES.includes(doc.docType) && isCommitted(parent)) {
    const others = await BusinessDocument.countDocuments({ entityType, entityId: parent._id, status: 'ACTIVE', docType: { $in: COMMITMENT_TYPES }, _id: { $ne: doc._id } });
    if (!others) {
      throw conflict(`${cfg.numberOf(parent)} is confirmed and this is its only customer PO / LOI. Upload the corrected document as a new version instead of voiding it.`, 'LAST_COMMITMENT');
    }
  }

  const res = await BusinessDocument.updateOne(
    { _id: doc._id, status: 'ACTIVE' },
    { $set: { status: 'VOIDED', voidedAt: new Date(), voidedBy: actor?._id, voidedByName: actorName(actor), voidReason: why } },
  );
  if (!res.modifiedCount) throw conflict('This document changed a moment ago. Refresh and try again.', 'NOT_ACTIVE');

  await audit({ action: 'DELETE', entityType, entityId: parent._id, entityNumber: cfg.numberOf(parent), actor, message: `Document voided (kept on record): "${doc.title}" — ${why}` });
  const after = await BusinessDocument.findById(doc._id).lean();
  return toDto(after, entityType, String(parent._id));
}

/**
 * The stored file of one document, for streaming. Checked every time: the
 * user can see the parent (plant scope), and the document belongs to it.
 */
export async function openDocumentFile({ entityType, entityId, docId, actor, range, approvedOnly = false }) {
  const { cfg, parent } = await loadParent(entityType, entityId);
  if (!isId(String(docId || ''))) throw notFound('That document was not found.');
  const doc = await BusinessDocument.findOne({ _id: oid(docId), entityType, entityId: parent._id, ...(approvedOnly ? { status: 'ACTIVE', docType: { $in: APPROVABLE_TYPES }, 'approval.status': 'APPROVED' } : {}) }).lean();
  if (!doc) throw notFound('That document was not found.');

  audit({ action: 'DOWNLOAD', entityType, entityId: parent._id, entityNumber: cfg.numberOf(parent), actor, message: `Opened "${doc.title}" (${doc.file.name})` });
  const type = Object.values(TYPES).find((t) => t.mime === doc.file.mimeType);
  return {
    name: doc.file.name,
    mimeType: doc.file.mimeType,
    size: doc.file.size,
    sha256: doc.file.sha256,
    inlineAllowed: Boolean(type?.inline),
    stream: () => documentStore.openFile(doc.file.id, range || {}),
  };
}

export async function approvedOrderDocuments(orderId) {
  const { parent } = await loadParent('SalesOrder', orderId);
  const rows = await BusinessDocument.find({ entityType: 'SalesOrder', entityId: parent._id, status: 'ACTIVE', docType: { $in: APPROVABLE_TYPES }, 'approval.status': 'APPROVED' }).sort({ docType: 1, createdAt: 1 }).lean();
  return rows.map(d => toDto(d, 'SalesOrder', String(parent._id)));
}

/** Whether a sales order has a customer commitment (PO or LOI) on file. */
export async function commitmentStatus({ entityId }) {
  const { parent } = await loadParent('SalesOrder', entityId);
  const docs = await BusinessDocument.find({ entityType: 'SalesOrder', entityId: parent._id, status: 'ACTIVE', docType: { $in: COMMITMENT_TYPES } })
    .select('docType reference documentDate version').sort({ createdAt: -1 }).lean();
  const po = docs.find((d) => d.docType === 'CUSTOMER_PO');
  const headerKey = normaliseReference(parent.customerPoNumber);
  return {
    orderId: parent._id,
    orderNumber: parent.number,
    confirmed: isCommitted(parent),
    hasCommitment: docs.length > 0,
    header: { number: parent.customerPoNumber || null, date: ymd(parent.customerPoDate) },
    documents: docs.map((d) => ({ _id: d._id, docType: d.docType, reference: d.reference || null, documentDate: ymd(d.documentDate), version: d.version })),
    headerMatchesPo: po ? Boolean(headerKey) && headerKey === normaliseReference(po.reference) : null,
  };
}

/** Active documents on the order's lead that are not on the order yet. */
export async function leadSuggestions({ entityType, entityId }) {
  if (entityType !== 'SalesOrder') return [];
  const { parent } = await loadParent('SalesOrder', entityId);
  if (!parent.lead) return [];
  const sourceLead=await Model(entityConfig('Lead')).findById(parent.lead).select('_id').lean();
  if (!sourceLead) return [];
  const [fromLead, onOrder] = await Promise.all([
    BusinessDocument.find({ entityType: 'Lead', entityId: parent.lead, status: 'ACTIVE' }).sort({ createdAt: -1 }).lean(),
    BusinessDocument.find({ entityType: 'SalesOrder', entityId: parent._id, status: { $ne: 'VOIDED' } }).select('file.sha256').lean(),
  ]);
  const have = new Set(onOrder.map((d) => d.file?.sha256));
  return fromLead.filter((d) => !have.has(d.file?.sha256)).map((d) => toDto(d, 'Lead', String(parent.lead)));
}

/**
 * Files a lead document on its order too — same stored bytes, a new record
 * with the order's own rules (a customer PO is checked and synced like an upload).
 */
export async function carryForward({ entityType, entityId, sourceId, fields = {}, actor, from = 'Lead' }) {
  if (entityType !== 'SalesOrder') throw badRequest('Only sales orders take documents from their lead.', 'NOT_SUPPORTED');
  const { cfg, parent } = await loadParent('SalesOrder', entityId);
  if (from === 'OrderInquiry') return carryFromInquiry({ cfg, parent, sourceId, actor });
  if (!parent.lead) throw conflict(`${parent.number} was not raised from a lead.`, 'NO_LEAD');
  await loadParent('Lead',parent.lead);
  if (!isId(String(sourceId || ''))) throw notFound('That lead document was not found.');
  const source = await BusinessDocument.findOne({ _id: oid(sourceId), entityType: 'Lead', entityId: parent.lead, status: 'ACTIVE' }).lean();
  if (!source) throw notFound('That lead document was not found, or is no longer active.');

  const already = await BusinessDocument.exists({ entityType: 'SalesOrder', entityId: parent._id, 'file.sha256': source.file.sha256, status: 'ACTIVE' });
  if (already) throw conflict('That file is already on this order.', 'DUPLICATE_FILE');

  const input = validateFields(cfg, {
    docType: fields.docType || (cfg.docTypes.includes(source.docType) ? source.docType : 'OTHER'),
    title: fields.title || source.title,
    reference: fields.reference ?? source.reference,
    documentDate: fields.documentDate ?? (source.documentDate ? ymd(source.documentDate) : ''),
    amount: fields.amount ?? (source.amount != null ? String(source.amount) : ''),
    currency: fields.currency || source.currency,
    notes: fields.notes || `From lead ${source.entityNumber || ''}`.trim(),
    acknowledgeDuplicate: fields.acknowledgeDuplicate,
    duplicateReason: fields.duplicateReason,
    syncHeader: fields.syncHeader,
  });
  const prepared = await prepare({ entityType: 'SalesOrder', cfg, parent, input, actor });
  /* Same stored bytes (files are write-once, so sharing them is safe). */
  return commit({ entityType: 'SalesOrder', cfg, parent, input, file: { ...source.file }, prepared, actor });
}

/**
 * An order inquiry's document onto the order it became: the same stored file (write-once, safe to
 * share), its kind, title and reference, and — for drawings / GTP — the customer's approval with
 * its history, so the order shows what the customer approved on the inquiry without asking again.
 * Idempotent: a file already on the order is reported, never filed twice.
 */
async function carryFromInquiry({ cfg, parent, sourceId, actor }) {
  if (!parent.inquiry) throw conflict(`${parent.number} was not converted from an order inquiry.`, 'NO_INQUIRY');
  await loadParent('OrderInquiry',parent.inquiry);
  if (!isId(String(sourceId || ''))) throw notFound('That inquiry document was not found.');
  const source = await BusinessDocument.findOne({ _id: oid(sourceId), entityType: 'OrderInquiry', entityId: parent.inquiry, status: 'ACTIVE' }).lean();
  if (!source) throw notFound('That inquiry document was not found, or is no longer active.');
  const already = await BusinessDocument.findOne({ entityType: 'SalesOrder', entityId: parent._id, 'carriedFrom.doc': source._id }).lean();
  // A previously carried revision may have been deliberately superseded or voided on the order.
  // Retrying handover must not silently re-activate it.
  if (already) return { ...toDto(already, 'SalesOrder', String(parent._id)), alreadyThere: true };
  const same = await BusinessDocument.findOne({ entityType: 'SalesOrder', entityId: parent._id, 'file.sha256': source.file.sha256, status: 'ACTIVE' }).lean();
  if (same) throw conflict('The file is already on the order without matching inquiry provenance. Review the existing document before retrying.', 'CARRY_PROVENANCE');
  const input = validateFields(cfg, {
    docType: cfg.docTypes.includes(source.docType) ? source.docType : 'OTHER',
    title: source.title, reference: source.reference || '',
    documentDate: source.documentDate ? ymd(source.documentDate) : '',
    notes: `From order inquiry ${source.entityNumber || ''}${source.version > 1 ? ` (v${source.version})` : ''}`.trim(),
  });
  const prepared = await prepare({ entityType: 'SalesOrder', cfg, parent, input, actor });
  const carried = {
    from: { entityType: 'OrderInquiry', entityId: source.entityId, entityNumber: source.entityNumber, doc: source._id, version: source.version || 1 },
    approval: source.approval?.status && APPROVABLE_TYPES.includes(source.docType) ? { ...source.approval, history: [...(source.approval.history || []), { status: source.approval.status, remark: `Carried from ${source.entityNumber}`, at: new Date(), by: actor?._id, byName: actorName(actor) }].slice(-50) } : null,
  };
  try {
    const result = await commit({ entityType: 'SalesOrder', cfg, parent, input, file: { ...source.file }, prepared, actor, carried });
    return result.document;
  } catch (err) {
    if (err?.code !== 11000) throw err;
    const winner = await BusinessDocument.findOne({ entityType: 'SalesOrder', entityId: parent._id, 'carriedFrom.doc': source._id }).lean();
    if (!winner) throw err;
    return { ...toDto(winner, 'SalesOrder', String(parent._id)), alreadyThere: true };
  }
}

export default {
  ENTITIES, COMMITMENT_TYPES, entityConfig, loadParent, listDocuments, uploadDocument, updateDocument,
  voidDocument, setApproval, openDocumentFile, commitmentStatus, leadSuggestions, carryForward,
  validateFields, decideHeaderSync, findPoDuplicates, isCommitted, maxBytes, httpError,
};
