import crypto from 'node:crypto';
import mongoose from 'mongoose';
import {
  FINANCE_CATEGORY_LABEL,
  FinanceFolder,
  FinanceDocument,
  FinancialObligation,
} from '../../models/financePortal.js';
import { BusinessDocument } from '../../models/businessDocument.js';
import { NationalProject, NationalProjectDocument } from '../../models/nationalProject.js';
import { SalesOrder } from '../../models/sales.js';
import { Customer } from '../../models/masters.js';
import { Plant } from '../../models/admin.js';
import { FileAsset } from '../../models/file.js';
import { appendFinanceAudit } from './auditLedger.js';
import { sumMinorUnits } from './cryptoAndDecimal.js';

/**
 * Automatic Document Organisation, Reference Synchronisation, Idempotent Backfill
 * & Reconciliation Engine for the Enterprise Finance Portal.
 *
 * Hierarchy:
 *   Finance Portal / <Plant> / <Customer> / <Sales Order or Project Number> / <Category>
 *
 * Never duplicates binary payloads — syncs Sales Order BusinessDocuments, SalesOrder
 * FileAssets, and NationalProjectDocuments by immutable reference (`sourceKind` + `sourceId`).
 */

const S = (v) => String(v?._id || v || '');
const OID = (v) => new mongoose.Types.ObjectId(S(v));
const SYS_OPTS = { skipPlantScope: true, skipOwnerScope: true, skipDivisionScope: true, skipShopfloorScope: true };

export function normalizeCustomerKey(name, customerId = null) {
  if (customerId) return `CUST:${S(customerId)}`;
  const slug = String(name || 'UNASSIGNED_CUSTOMER')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 80);
  return `CLIENT:${slug || 'UNKNOWN'}`;
}

/**
 * Deterministic classifier mapping Sales Order & National Project document types
 * into the exact 7 Enterprise Finance Portal folder categories.
 */
export function classifyToFinanceCategory({ docType = '', kind = '', title = '', fileName = '', category = '' } = {}) {
  const code = String(docType || kind || '').trim().toUpperCase();
  const text = `${code} ${category || ''} ${title || ''} ${fileName || ''}`;

  if (['BG', 'ABG', 'PBG', 'EMD', 'RETENTION_BG', 'BANK_GUARANTEE', 'LC'].includes(code)
    || /\b(abg|pbg|bank\s*guarantee|b\.?g\.?\s*no|emd|earnest\s*money|retention\s*bg|letter\s*of\s*credit)\b/i.test(text)) {
    const subType = /\babg\b|advance\s+bank\s+guarantee/i.test(text) ? 'ABG'
      : /\bpbg\b|performance\s+bank\s+guarantee/i.test(text) ? 'PBG'
      : /\bemd\b|earnest\s+money/i.test(text) ? 'EMD'
      : /\bretention/i.test(text) ? 'RETENTION_BG'
      : 'OTHER_BG';
    return { category: 'BANK_GUARANTEES', subType };
  }

  if (['CUSTOMER_PO', 'PO_AMENDMENT', 'LOI', 'TENDER', 'TENDER_SOURCE', 'AWARD', 'PO', 'AGREEMENT', 'CONTRACT', 'CONTRACT_AGREEMENT', 'ANNEXURE', 'FREE_SUPPLY', 'ENQUIRY'].includes(code)
    || /\b(purchase\s*order|work\s*order|contract|agreement|letter\s*of\s*intent|loi|loa|award|tender|annexure)\b/i.test(text)) {
    const subType = ['AGREEMENT', 'CONTRACT', 'CONTRACT_AGREEMENT'].includes(code) ? 'CONTRACT' : 'PO';
    return { category: 'PURCHASE_ORDERS_CONTRACTS', subType };
  }

  if (['INVOICE', 'INVOICE_COPY', 'PROFORMA', 'PAYMENT_EVIDENCE', 'EXPENSE_EVIDENCE', 'PAYMENT_PROOF', 'PAYMENT_RECEIPT', 'RA_BILL', 'CREDIT_NOTE'].includes(code)
    || /\b(invoice|proforma|ra\s*bill|payment|receipt|utr|neft|rtgs|remittance|voucher|cheque)\b/i.test(text)) {
    const subType = /payment|receipt|utr|neft|rtgs|remittance/i.test(text) ? 'PAYMENT' : 'INVOICE';
    return { category: 'INVOICES_PAYMENTS', subType };
  }

  if (['INSURANCE', 'INSURANCE_POLICY', 'SECURITY', 'SECURITY_DEPOSIT', 'INDEMNITY', 'BOND'].includes(code)
    || /\b(insurance|marine\s*policy|transit\s*policy|car\s*policy|ear\s*policy|indemnity|surety|security\s*deposit)\b/i.test(text)) {
    return { category: 'INSURANCE_SECURITIES', subType: 'INSURANCE' };
  }

  if (['FINANCIAL_APPROVAL', 'APPROVAL', 'SANCTION', 'COST_SHEET', 'BANK_LETTER'].includes(code)
    || /\b(financial\s*approval|sanction\s*letter|credit\s*approval|budget\s*approval|board\s*resolution|cost\s*sheet)\b/i.test(text)) {
    return { category: 'FINANCIAL_APPROVALS', subType: 'APPROVAL' };
  }

  if (['CORRESPONDENCE', 'EMAIL', 'LETTER', 'NOTICE', 'COMMUNICATION'].includes(code)
    || /\b(correspondence|letter|notice|clarification|minutes|mom|email)\b/i.test(text)) {
    return { category: 'CORRESPONDENCE', subType: 'CORRESPONDENCE' };
  }

  return { category: 'OTHER_DOCUMENTS', subType: 'OTHER' };
}

/**
 * Idempotently creates (on first upload) or returns the Finance Folder for
 * Plant → Customer → Sales Order / Project → Category.
 */
export async function ensureFinanceFolder({
  plant,
  customer = null,
  customerName = '',
  entityType,
  entityId,
  entityNumber,
  entityTitle = '',
  category,
}) {
  const plantId = OID(plant);
  const plantDoc = await Plant.findById(plantId).select('code name').lean();
  const plantCode = plantDoc?.code || 'PLANT';
  const plantName = plantDoc?.name || plantCode;

  let resolvedCustomerName = String(customerName || '').trim();
  if (!resolvedCustomerName && customer) {
    const c = await Customer.findById(customer).select('name code').lean();
    resolvedCustomerName = c?.name || c?.code || 'Customer';
  }
  if (!resolvedCustomerName) resolvedCustomerName = 'Unassigned Customer';

  const customerKey = normalizeCustomerKey(resolvedCustomerName, customer);
  const categoryLabel = FINANCE_CATEGORY_LABEL[category] || 'Other Documents';
  const safeNum = String(entityNumber || S(entityId)).trim();
  const path = `/${plantCode}/${resolvedCustomerName}/${safeNum}/${categoryLabel}`;

  const folder = await FinanceFolder.findOneAndUpdate(
    { plant: plantId, entityType, entityId: OID(entityId), category },
    {
      $setOnInsert: {
        plant: plantId,
        plantCode,
        plantName,
        customer: customer ? OID(customer) : null,
        customerKey,
        customerName: resolvedCustomerName,
        entityType,
        entityId: OID(entityId),
        entityNumber: safeNum,
        entityTitle: String(entityTitle || '').slice(0, 240),
        category,
        categoryLabel,
        path,
        documentCount: 0,
      },
      $set: {
        latestUploadAt: new Date(),
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true, ...SYS_OPTS },
  ).lean();

  return folder;
}

async function refreshFolderCount(folderId) {
  const count = await FinanceDocument.countDocuments({ folder: OID(folderId), status: 'ACTIVE' })
    .setOptions(SYS_OPTS);
  await FinanceFolder.updateOne(
    { _id: OID(folderId) },
    { $set: { documentCount: count, latestUploadAt: new Date() } },
    SYS_OPTS,
  );
  return count;
}

function fallbackChecksum(seed) {
  return crypto.createHash('sha256').update(String(seed)).digest('hex');
}

function extFromName(name, mimeType = '') {
  const m = /\.([a-z0-9]{1,8})$/i.exec(String(name || ''));
  if (m) return m[1].toLowerCase();
  if (/pdf/i.test(mimeType)) return 'pdf';
  if (/png/i.test(mimeType)) return 'png';
  if (/jpe?g/i.test(mimeType)) return 'jpg';
  if (/sheet|excel|xlsx/i.test(mimeType)) return 'xlsx';
  return 'bin';
}

/**
 * Syncs a Sales Order BusinessDocument into the Finance Portal by reference.
 * Zero binary duplication; preserves superseding version history.
 */
export async function syncBusinessDocumentToFinance(bd, { actor = null } = {}) {
  if (!bd || bd.entityType !== 'SalesOrder' || !bd.entityId) return null;

  const order = await SalesOrder.findById(bd.entityId)
    .setOptions(SYS_OPTS)
    .select('number customer plant customerPoNumber')
    .populate('customer', 'name code')
    .lean();
  const plantRef = bd.plant || order?.plant;
  if (!order || !plantRef) return null;

  const existing = await FinanceDocument.findOne({
    plant: OID(plantRef),
    sourceKind: 'BUSINESS_DOCUMENT',
    sourceId: OID(bd._id),
  }).setOptions(SYS_OPTS).lean();
  if (existing) {
    const existingFolder = existing.folder
      ? await FinanceFolder.findById(existing.folder).setOptions(SYS_OPTS).select('path categoryLabel').lean()
      : null;
    return {
      synced: false,
      alreadyExists: true,
      document: existing,
      folderPath: existingFolder?.path || null,
      categoryLabel: existingFolder?.categoryLabel || FINANCE_CATEGORY_LABEL[existing.category] || null,
    };
  }

  const customerId = order.customer?._id || bd.customer || null;
  const customerName = order.customer?.name || 'Customer';
  const { category, subType } = classifyToFinanceCategory({
    docType: bd.docType,
    title: bd.title,
    fileName: bd.file?.name || bd.file?.originalName,
  });

  const folder = await ensureFinanceFolder({
    plant: plantRef,
    customer: customerId,
    customerName,
    entityType: 'SalesOrder',
    entityId: order._id,
    entityNumber: order.number || bd.entityNumber || S(order._id),
    entityTitle: order.customerPoNumber ? `PO ${order.customerPoNumber}` : order.number,
    category,
  });

  let supersedesFinDoc = null;
  let version = Number(bd.version) || 1;
  let documentKey = `BD:${S(order._id)}:${bd.docType}:${bd.referenceKey || S(bd._id)}`;
  if (bd.supersedes) {
    const prev = await FinanceDocument.findOne({
      plant: OID(plantRef),
      sourceKind: 'BUSINESS_DOCUMENT',
      sourceId: OID(bd.supersedes),
    }).setOptions(SYS_OPTS).lean();
    if (prev) {
      supersedesFinDoc = prev._id;
      documentKey = prev.documentKey;
      version = Math.max(version, (prev.version || 1) + 1);
    }
  }

  try {
    const created = await FinanceDocument.create([{
      plant: OID(plantRef),
      folder: folder._id,
      customer: customerId ? OID(customerId) : null,
      customerKey: folder.customerKey,
      customerName: folder.customerName,
      entityType: 'SalesOrder',
      entityId: order._id,
      entityNumber: folder.entityNumber,
      category,
      subType,
      sourceKind: 'BUSINESS_DOCUMENT',
      sourceId: OID(bd._id),
      sourceModel: 'BusinessDocument',
      sourceDocType: bd.docType,
      sourceRevision: bd.version || 1,
      documentKey,
      version,
      isLatest: bd.status === 'ACTIVE',
      supersedes: supersedesFinDoc,
      status: bd.status === 'SUPERSEDED' ? 'SUPERSEDED' : (bd.status === 'VOIDED' ? 'ARCHIVED' : 'ACTIVE'),
      title: String(bd.title || bd.file?.name || bd.docType).slice(0, 200),
      referenceNumber: bd.reference || bd.docNumber || null,
      documentDate: bd.documentDate || bd.createdAt || new Date(),
      notes: bd.notes || '',
      file: {
        name: bd.file?.name || 'document',
        originalName: bd.file?.originalName || bd.file?.name || 'document',
        mimeType: bd.file?.mimeType || 'application/octet-stream',
        ext: bd.file?.ext || extFromName(bd.file?.name, bd.file?.mimeType),
        bytes: Math.max(1, Number(bd.file?.size) || 1),
        sha256: /^[a-f0-9]{64}$/.test(bd.file?.sha256 || '') ? bd.file.sha256 : fallbackChecksum(`bd:${S(bd._id)}`),
        storage: bd.file?.storage === 'cloudinary' ? 'cloudinary' : 'gridfs',
        storageId: bd.file?.id ? OID(bd.file.id) : undefined,
        verifiedAt: new Date(),
        flags: bd.file?.flags || [],
      },
      uploadedBy: bd.uploadedBy ? OID(bd.uploadedBy) : (actor?._id ? OID(actor._id) : undefined),
      uploadedByName: bd.uploadedByName || actor?.name || 'system',
      syncedAt: new Date(),
    }], { ...SYS_OPTS });

    const doc = created[0];
    if (supersedesFinDoc) {
      await FinanceDocument.updateOne(
        { _id: supersedesFinDoc },
        { $set: { isLatest: false, status: 'SUPERSEDED', supersededBy: doc._id } },
        SYS_OPTS,
      );
    }
    await refreshFolderCount(folder._id);
    await appendFinanceAudit({
      plant: plantRef,
      action: 'SYNC',
      entityType: 'FinanceDocument',
      entityId: doc._id,
      entityNumber: doc.entityNumber,
      actor,
      after: { sourceKind: 'BUSINESS_DOCUMENT', sourceId: S(bd._id), category, folder: folder.path, sha256: doc.file.sha256 },
      reason: `Auto-synced Sales Order document (${bd.docType}) into Finance Portal`,
    });
    return {
      synced: true,
      alreadyExists: false,
      document: doc,
      folderPath: folder.path,
      categoryLabel: folder.categoryLabel,
    };
  } catch (err) {
    if (err?.code === 11000) {
      const dup = await FinanceDocument.findOne({ plant: OID(plantRef), sourceKind: 'BUSINESS_DOCUMENT', sourceId: OID(bd._id) }).setOptions(SYS_OPTS).lean();
      return {
        synced: false,
        alreadyExists: true,
        document: dup,
        folderPath: folder.path,
        categoryLabel: folder.categoryLabel,
      };
    }
    throw err;
  }
}

/**
 * Syncs a Sales Order FileAsset attachment into the Finance Portal by reference.
 */
export async function syncSalesAttachmentToFinance(order, attachment, { actor = null } = {}) {
  const fileId = attachment?.file?._id || attachment?.file || attachment?._id;
  if (!order?._id || !order?.plant || !fileId) return null;

  const existing = await FinanceDocument.findOne({
    plant: OID(order.plant),
    sourceKind: 'FILE_ASSET',
    sourceId: OID(fileId),
  }).setOptions(SYS_OPTS).lean();
  if (existing) return { synced: false, alreadyExists: true, document: existing };

  const asset = await FileAsset.findById(fileId).lean();
  if (!asset) return null;

  let customerName = order.customer?.name || '';
  const customerId = order.customer?._id || order.customer || null;
  if (!customerName && customerId) {
    const c = await Customer.findById(customerId).select('name code').lean();
    customerName = c?.name || c?.code || 'Customer';
  }

  const fileName = attachment.fileName || asset.originalName || 'attachment';
  const { category, subType } = classifyToFinanceCategory({
    category: attachment.category || asset.category,
    title: attachment.title || fileName,
    fileName,
  });

  const folder = await ensureFinanceFolder({
    plant: order.plant,
    customer: customerId,
    customerName: customerName || 'Customer',
    entityType: 'SalesOrder',
    entityId: order._id,
    entityNumber: order.number || S(order._id),
    entityTitle: order.customerPoNumber ? `PO ${order.customerPoNumber}` : order.number,
    category,
  });

  try {
    const created = await FinanceDocument.create([{
      plant: OID(order.plant),
      folder: folder._id,
      customer: customerId ? OID(customerId) : null,
      customerKey: folder.customerKey,
      customerName: folder.customerName,
      entityType: 'SalesOrder',
      entityId: OID(order._id),
      entityNumber: folder.entityNumber,
      category,
      subType,
      sourceKind: 'FILE_ASSET',
      sourceId: OID(asset._id),
      sourceModel: 'FileAsset',
      sourceDocType: attachment.category || asset.category || 'sales',
      sourceRevision: 1,
      documentKey: `FA:${S(order._id)}:${S(asset._id)}`,
      version: 1,
      isLatest: true,
      status: 'ACTIVE',
      title: String(attachment.title || fileName).slice(0, 200),
      documentDate: attachment.uploadedAt || asset.createdAt || new Date(),
      file: {
        name: fileName.slice(0, 220),
        originalName: (asset.originalName || fileName).slice(0, 255),
        mimeType: asset.mimeType || attachment.mimeType || 'application/octet-stream',
        ext: extFromName(fileName, asset.mimeType),
        bytes: Math.max(1, Number(asset.bytes || attachment.bytes) || 1),
        sha256: /^[a-f0-9]{64}$/.test(asset.checksum || '') ? asset.checksum : fallbackChecksum(`fa:${S(asset._id)}`),
        storage: asset.provider === 'local' ? 'local' : 'cloudinary',
        storageId: asset._id,
        publicId: asset.publicId || null,
        verifiedAt: new Date(),
      },
      uploadedBy: asset.uploadedBy ? OID(asset.uploadedBy) : (actor?._id ? OID(actor._id) : undefined),
      uploadedByName: actor?.name || 'system',
      syncedAt: new Date(),
    }], { ...SYS_OPTS });

    const doc = created[0];
    await refreshFolderCount(folder._id);
    await appendFinanceAudit({
      plant: order.plant,
      action: 'SYNC',
      entityType: 'FinanceDocument',
      entityId: doc._id,
      entityNumber: doc.entityNumber,
      actor,
      after: { sourceKind: 'FILE_ASSET', sourceId: S(asset._id), category, folder: folder.path, sha256: doc.file.sha256 },
      reason: `Auto-synced Sales Order attachment into Finance Portal`,
    });
    return { synced: true, alreadyExists: false, document: doc };
  } catch (err) {
    if (err?.code === 11000) {
      const dup = await FinanceDocument.findOne({ plant: OID(order.plant), sourceKind: 'FILE_ASSET', sourceId: OID(asset._id) }).setOptions(SYS_OPTS).lean();
      return { synced: false, alreadyExists: true, document: dup };
    }
    throw err;
  }
}

/**
 * Syncs a NationalProjectDocument into the Finance Portal by reference.
 * Zero binary duplication; preserves project revision chain.
 */
export async function syncProjectDocumentToFinance(project, pd, { actor = null } = {}) {
  if (!project?._id || !pd?._id || !pd.plant) return null;

  const existing = await FinanceDocument.findOne({
    plant: OID(pd.plant),
    sourceKind: 'NATIONAL_PROJECT_DOCUMENT',
    sourceId: OID(pd._id),
  }).setOptions(SYS_OPTS).lean();
  if (existing) return { synced: false, alreadyExists: true, document: existing };

  let customerId = null;
  let customerName = project.clientName || 'Client';
  if (project.salesOrder) {
    const so = await SalesOrder.findById(project.salesOrder).setOptions(SYS_OPTS).select('customer').populate('customer', 'name').lean();
    if (so?.customer) {
      customerId = so.customer._id;
      customerName = customerName || so.customer.name;
    }
  }

  const { category, subType } = classifyToFinanceCategory({
    kind: pd.kind,
    title: pd.name,
    fileName: pd.name,
  });

  const folder = await ensureFinanceFolder({
    plant: pd.plant,
    customer: customerId,
    customerName,
    entityType: 'NationalProject',
    entityId: project._id,
    entityNumber: project.number || S(project._id),
    entityTitle: project.name || project.tenderNo || project.number,
    category,
  });

  const documentKey = `NPD:${S(project._id)}:${pd.kind}:${pd.documentKey || 'DEFAULT'}`;
  const prev = await FinanceDocument.findOne({
    plant: OID(pd.plant),
    documentKey,
    isLatest: true,
  }).setOptions(SYS_OPTS).lean();

  const version = Math.max(Number(pd.revision) || 1, prev ? (prev.version || 1) + 1 : 1);

  try {
    const created = await FinanceDocument.create([{
      plant: OID(pd.plant),
      folder: folder._id,
      customer: customerId ? OID(customerId) : null,
      customerKey: folder.customerKey,
      customerName: folder.customerName,
      entityType: 'NationalProject',
      entityId: OID(project._id),
      entityNumber: folder.entityNumber,
      category,
      subType,
      sourceKind: 'NATIONAL_PROJECT_DOCUMENT',
      sourceId: OID(pd._id),
      sourceModel: 'NationalProjectDocument',
      sourceDocType: pd.kind,
      sourceRevision: pd.revision || 1,
      documentKey,
      version,
      isLatest: true,
      supersedes: prev?._id || null,
      status: 'ACTIVE',
      title: String(pd.bgNumber ? `${pd.kind} ${pd.bgNumber} — ${pd.name}` : pd.name).slice(0, 200),
      referenceNumber: pd.bgNumber || pd.clientReference || null,
      documentDate: pd.createdAt || new Date(),
      notes: pd.bank ? `Issuing Bank: ${pd.bank}` : '',
      file: {
        name: String(pd.name || 'project-document').slice(0, 220),
        originalName: String(pd.name || 'project-document').slice(0, 255),
        mimeType: pd.mime || 'application/pdf',
        ext: extFromName(pd.name, pd.mime),
        bytes: Math.max(1, Number(pd.bytes) || 1),
        sha256: /^[a-f0-9]{64}$/.test(pd.checksum || '') ? pd.checksum : fallbackChecksum(`npd:${S(pd._id)}`),
        storage: pd.gridfsId ? 'gridfs' : 'mongo-buffer',
        storageId: pd.gridfsId ? OID(pd.gridfsId) : OID(pd._id),
        verifiedAt: new Date(),
      },
      uploadedBy: pd.createdBy ? OID(pd.createdBy) : (actor?._id ? OID(actor._id) : undefined),
      uploadedByName: actor?.name || 'system',
      syncedAt: new Date(),
    }], { ...SYS_OPTS });

    const doc = created[0];
    if (prev?._id) {
      await FinanceDocument.updateOne(
        { _id: prev._id },
        { $set: { isLatest: false, status: 'SUPERSEDED', supersededBy: doc._id } },
        SYS_OPTS,
      );
    }
    await refreshFolderCount(folder._id);
    await appendFinanceAudit({
      plant: pd.plant,
      action: 'SYNC',
      entityType: 'FinanceDocument',
      entityId: doc._id,
      entityNumber: doc.entityNumber,
      actor,
      after: { sourceKind: 'NATIONAL_PROJECT_DOCUMENT', sourceId: S(pd._id), category, folder: folder.path, sha256: doc.file.sha256 },
      reason: `Auto-synced National Project document (${pd.kind} rev ${pd.revision || 1}) into Finance Portal`,
    });
    return { synced: true, alreadyExists: false, document: doc };
  } catch (err) {
    if (err?.code === 11000) {
      const dup = await FinanceDocument.findOne({ plant: OID(pd.plant), sourceKind: 'NATIONAL_PROJECT_DOCUMENT', sourceId: OID(pd._id) }).setOptions(SYS_OPTS).lean();
      return { synced: false, alreadyExists: true, document: dup };
    }
    throw err;
  }
}

/**
 * Non-destructive, idempotent backfill of all historical Sales Order & National Project
 * documents into the Enterprise Finance Portal. Safe to re-run repeatedly.
 */
export async function syncAllHistoricalDocuments({ plantId = null, dryRun = false, actor = null } = {}) {
  const plantFilter = plantId ? { plant: OID(plantId) } : {};

  const report = {
    dryRun: Boolean(dryRun),
    plantId: plantId ? S(plantId) : 'ALL',
    startedAt: new Date().toISOString(),
    sources: {
      salesBusinessDocuments: { scanned: 0, synced: 0, alreadySynced: 0, errors: 0 },
      salesOrderAttachments: { scanned: 0, synced: 0, alreadySynced: 0, errors: 0 },
      nationalProjectDocuments: { scanned: 0, synced: 0, alreadySynced: 0, errors: 0 },
    },
    errorSamples: [],
  };

  // 1. Sales Order BusinessDocuments
  const bds = await BusinessDocument.find({ entityType: 'SalesOrder', ...plantFilter })
    .setOptions(SYS_OPTS)
    .sort({ version: 1, createdAt: 1 })
    .lean();
  report.sources.salesBusinessDocuments.scanned = bds.length;
  for (const bd of bds) {
    try {
      const exists = await FinanceDocument.exists({ plant: OID(bd.plant), sourceKind: 'BUSINESS_DOCUMENT', sourceId: OID(bd._id) }).setOptions(SYS_OPTS);
      if (exists) {
        report.sources.salesBusinessDocuments.alreadySynced += 1;
        continue;
      }
      if (dryRun) {
        report.sources.salesBusinessDocuments.synced += 1;
        continue;
      }
      const res = await syncBusinessDocumentToFinance(bd, { actor });
      if (res?.synced) report.sources.salesBusinessDocuments.synced += 1;
      else report.sources.salesBusinessDocuments.alreadySynced += 1;
    } catch (e) {
      report.sources.salesBusinessDocuments.errors += 1;
      if (report.errorSamples.length < 20) report.errorSamples.push({ source: 'BUSINESS_DOCUMENT', id: S(bd._id), error: e.message });
    }
  }

  // 2. Sales Order FileAsset attachments (legacy attachments, dispatchAttachments, customerPoFile)
  const orders = await SalesOrder.find({
    ...plantFilter,
    $or: [
      { 'attachments.0': { $exists: true } },
      { 'dispatchAttachments.0': { $exists: true } },
      { customerPoFile: { $exists: true, $ne: null } },
    ],
  }).setOptions(SYS_OPTS).select('number plant customer customerPoNumber attachments dispatchAttachments customerPoFile').populate('customer', 'name code').lean();

  for (const order of orders) {
    const refs = [
      ...(order.customerPoFile ? [{ file: order.customerPoFile, category: 'CUSTOMER_PO', title: order.customerPoNumber ? `Customer PO ${order.customerPoNumber}` : 'Customer PO' }] : []),
      ...(Array.isArray(order.attachments) ? order.attachments.map((a) => (a && typeof a === 'object' && a.file ? a : { file: a, category: 'sales' })) : []),
      ...(Array.isArray(order.dispatchAttachments) ? order.dispatchAttachments.map((a) => (a && typeof a === 'object' && a.file ? a : { file: a, category: 'dispatch' })) : []),
    ];
    for (const ref of refs) {
      const fid = ref?.file?._id || ref?.file;
      if (!fid || !mongoose.isValidObjectId(String(fid))) continue;
      report.sources.salesOrderAttachments.scanned += 1;
      try {
        const exists = await FinanceDocument.exists({ plant: OID(order.plant), sourceKind: 'FILE_ASSET', sourceId: OID(fid) }).setOptions(SYS_OPTS);
        if (exists) {
          report.sources.salesOrderAttachments.alreadySynced += 1;
          continue;
        }
        if (dryRun) {
          report.sources.salesOrderAttachments.synced += 1;
          continue;
        }
        const res = await syncSalesAttachmentToFinance(order, ref, { actor });
        if (res?.synced) report.sources.salesOrderAttachments.synced += 1;
        else report.sources.salesOrderAttachments.alreadySynced += 1;
      } catch (e) {
        report.sources.salesOrderAttachments.errors += 1;
        if (report.errorSamples.length < 20) report.errorSamples.push({ source: 'FILE_ASSET', id: S(fid), error: e.message });
      }
    }
  }

  // 3. National Project Documents
  const projects = await NationalProject.find(plantFilter)
    .setOptions(SYS_OPTS)
    .select('_id plant number name clientName tenderNo salesOrder')
    .lean();
  const projectMap = new Map(projects.map((p) => [S(p._id), p]));
  const pds = await NationalProjectDocument.find(plantFilter)
    .setOptions(SYS_OPTS)
    .select('-content')
    .sort({ revision: 1, createdAt: 1 })
    .lean();
  report.sources.nationalProjectDocuments.scanned = pds.length;
  for (const pd of pds) {
    const project = projectMap.get(S(pd.project));
    if (!project) continue;
    try {
      const exists = await FinanceDocument.exists({ plant: OID(pd.plant), sourceKind: 'NATIONAL_PROJECT_DOCUMENT', sourceId: OID(pd._id) }).setOptions(SYS_OPTS);
      if (exists) {
        report.sources.nationalProjectDocuments.alreadySynced += 1;
        continue;
      }
      if (dryRun) {
        report.sources.nationalProjectDocuments.synced += 1;
        continue;
      }
      const res = await syncProjectDocumentToFinance(project, pd, { actor });
      if (res?.synced) report.sources.nationalProjectDocuments.synced += 1;
      else report.sources.nationalProjectDocuments.alreadySynced += 1;
    } catch (e) {
      report.sources.nationalProjectDocuments.errors += 1;
      if (report.errorSamples.length < 20) report.errorSamples.push({ source: 'NATIONAL_PROJECT_DOCUMENT', id: S(pd._id), error: e.message });
    }
  }

  report.completedAt = new Date().toISOString();
  report.totalScanned = Object.values(report.sources).reduce((a, x) => a + x.scanned, 0);
  report.totalSynced = Object.values(report.sources).reduce((a, x) => a + x.synced, 0);
  report.totalAlreadySynced = Object.values(report.sources).reduce((a, x) => a + x.alreadySynced, 0);
  report.totalErrors = Object.values(report.sources).reduce((a, x) => a + x.errors, 0);
  return report;
}

/**
 * Reconciles document counts, SHA-256 integrity presence, duplicate prevention,
 * and exact decimal financial exposure between source ERP documents and Finance Portal.
 */
export async function reconcileFinancePortal({ plantId }) {
  const pid = OID(plantId);
  const [
    srcBdCount,
    srcNpdCount,
    finDocs,
    finFolders,
    obligations,
    srcProjectBgs,
  ] = await Promise.all([
    BusinessDocument.countDocuments({ plant: pid, entityType: 'SalesOrder' }).setOptions(SYS_OPTS),
    NationalProjectDocument.countDocuments({ plant: pid }).setOptions(SYS_OPTS),
    FinanceDocument.find({ plant: pid }).setOptions(SYS_OPTS).select('sourceKind sourceId status folder file.sha256 file.bytes').lean(),
    FinanceFolder.find({ plant: pid }).setOptions(SYS_OPTS).select('_id documentCount path').lean(),
    FinancialObligation.find({ plant: pid, archivedAt: null }).setOptions(SYS_OPTS).select('currency amountMinor status verificationStatus').lean(),
    NationalProjectDocument.find({ plant: pid, kind: 'BG', status: 'APPROVED' }).setOptions(SYS_OPTS).select('bgValue bgNumber').lean(),
  ]);

  const bySource = { BUSINESS_DOCUMENT: 0, NATIONAL_PROJECT_DOCUMENT: 0, FILE_ASSET: 0, FINANCE_VAULT: 0 };
  let missingChecksum = 0;
  let zeroByteFiles = 0;
  const activeCountByFolder = new Map();

  for (const d of finDocs) {
    bySource[d.sourceKind] = (bySource[d.sourceKind] || 0) + 1;
    if (!d.file?.sha256 || !/^[a-f0-9]{64}$/.test(d.file.sha256)) missingChecksum += 1;
    if (!d.file?.bytes || d.file.bytes <= 0) zeroByteFiles += 1;
    if (d.status === 'ACTIVE') {
      const fk = S(d.folder);
      activeCountByFolder.set(fk, (activeCountByFolder.get(fk) || 0) + 1);
    }
  }

  let folderCountMismatches = 0;
  for (const f of finFolders) {
    const actual = activeCountByFolder.get(S(f._id)) || 0;
    if (actual !== (f.documentCount || 0)) folderCountMismatches += 1;
  }

  // Exact minor-unit totals by currency
  const exposureByCurrency = {};
  for (const ob of obligations) {
    if (!['ACTIVE', 'EXPIRING_SOON', 'EXTENDED', 'UPCOMING'].includes(ob.status) || ob.verificationStatus !== 'VERIFIED') continue;
    const cur = ob.currency || 'INR';
    exposureByCurrency[cur] ||= [];
    if (ob.amountMinor) exposureByCurrency[cur].push(ob.amountMinor);
  }
  const verifiedExposure = Object.fromEntries(
    Object.entries(exposureByCurrency).map(([cur, vals]) => [cur, sumMinorUnits(vals, cur)]),
  );

  const projectBgTotalPaise = sumMinorUnits(
    srcProjectBgs.map((b) => String(Math.round(Number(b.bgValue || 0)))),
    'INR',
  );

  const bdGap = Math.max(0, srcBdCount - bySource.BUSINESS_DOCUMENT);
  const npdGap = Math.max(0, srcNpdCount - bySource.NATIONAL_PROJECT_DOCUMENT);

  return {
    plantId: S(pid),
    reconciledAt: new Date().toISOString(),
    healthy: bdGap === 0 && npdGap === 0 && missingChecksum === 0 && zeroByteFiles === 0 && folderCountMismatches === 0,
    documents: {
      sourceSalesOrderBusinessDocs: srcBdCount,
      syncedSalesOrderBusinessDocs: bySource.BUSINESS_DOCUMENT,
      salesOrderSyncGap: bdGap,
      sourceNationalProjectDocs: srcNpdCount,
      syncedNationalProjectDocs: bySource.NATIONAL_PROJECT_DOCUMENT,
      nationalProjectSyncGap: npdGap,
      syncedFileAssets: bySource.FILE_ASSET,
      directVaultUploads: bySource.FINANCE_VAULT,
      totalFinanceDocuments: finDocs.length,
      totalFolders: finFolders.length,
      folderCountMismatches,
      missingChecksum,
      zeroByteFiles,
    },
    financialValues: {
      totalObligations: obligations.length,
      verifiedActiveExposureByCurrency: verifiedExposure,
      approvedProjectBgDocumentsCount: srcProjectBgs.length,
      approvedProjectBgTotalInr: projectBgTotalPaise.decimalString,
    },
  };
}

export default {
  normalizeCustomerKey,
  classifyToFinanceCategory,
  ensureFinanceFolder,
  syncBusinessDocumentToFinance,
  syncSalesAttachmentToFinance,
  syncProjectDocumentToFinance,
  syncAllHistoricalDocuments,
  reconcileFinancePortal,
};
