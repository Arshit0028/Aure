import { Router } from 'express';
import multer from 'multer';
import mongoose from 'mongoose';
import rateLimit from 'express-rate-limit';
import { authenticate } from '../../middleware/auth.js';
import { guard, guardAll } from '../../middleware/authz.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { badRequest, forbidden, notFound } from '../../utils/errors.js';
import { homePlant, currentPlantScope } from '../../tenancy/plantScope.js';
import {
  FINANCE_FOLDER_CATEGORIES,
  FINANCE_CATEGORY_CODES,
  INSTRUMENT_TYPES,
  OBLIGATION_STATUSES,
  FinanceFolder,
  FinanceDocument,
  FinancialObligation,
  FinanceReminderLog,
  FinanceAuditLog,
  FinanceSettings,
} from '../../models/financePortal.js';
import { SalesOrder } from '../../models/sales.js';
import { NationalProject } from '../../models/nationalProject.js';
import { User, Plant } from '../../models/admin.js';
import { storeVaultUpload, removeVaultOrphan, readFinanceDocumentBytes } from './vaultStorage.js';
import {
  ensureFinanceFolder,
  syncAllHistoricalDocuments,
  reconcileFinancePortal,
  classifyToFinanceCategory,
} from './syncService.js';
import { extractFromFinanceDocument } from './aiExtract.js';
import {
  getOrCreateSettings,
  parseScheduleDays,
  serializeObligation,
  createObligation,
  verifyObligation,
  updateObligation,
  requestAmendment,
  decideAmendment,
  archiveObligation,
  getFinanceDashboard,
  getCalendarTimeline,
} from './obligationsService.js';
import {
  scanFinanceReminders,
  acknowledgeReminder,
  sendReminderEmailNow,
} from './reminderEngine.js';
import { appendFinanceAudit, verifyFinanceAuditChain } from './auditLedger.js';
import {
  buildFinanceExcelReport,
  buildFinancePdfReport,
  createFinanceSnapshot,
  verifyFinanceSnapshot,
} from './reporting.js';

/**
 * Dedicated Enterprise Finance Portal API (/api/finance/*).
 *
 * Strictly independent of Accounts:
 * - Every endpoint requires authentication + explicit `finance.*` permissions
 *   (granted only to ADMIN or explicitly authorised Finance Portal roles/users).
 * - Every query and mutation is isolated to the user's active authorised plant.
 * - Permanent deletion is blocked at both route and Mongoose schema layers.
 */

const router = Router();
const S = (v) => String(v?._id || v || '');
const OID = (v) => new mongoose.Types.ObjectId(S(v));
const SYS_OPTS = { skipPlantScope: true, skipOwnerScope: true, skipDivisionScope: true, skipShopfloorScope: true };

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 32 * 1024 * 1024, files: 1 },
});

const uploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 80,
  keyGenerator: (req) => S(req.user?._id) || req.ip,
  standardHeaders: true,
  legacyHeaders: false,
});

/** Resolves and validates the user's active authorised plant for every Finance request. */
async function resolveFinancePlant(req) {
  const [working, scope] = await Promise.all([homePlant(), currentPlantScope()]);
  const requested = req.headers['x-plant'] || req.query?.plant || null;
  let plantId = working || (scope?.ids?.[0] || null);
  if (requested && mongoose.isValidObjectId(String(requested))) {
    if (scope && !scope.ids.some((id) => S(id) === S(requested))) {
      throw forbidden('You are not authorised to access Finance Portal records for that plant.');
    }
    plantId = OID(requested);
  }
  if (!plantId) {
    const fallback = await Plant.findOne({ isActive: { $ne: false } }).sort({ isDefault: -1, createdAt: 1 }).select('_id').lean();
    plantId = fallback?._id || null;
  }
  if (!plantId) throw badRequest('Select an active plant workspace to use the Finance Portal.');
  return OID(plantId);
}

router.use(authenticate);

/* -------------------------------------------------------------------------- *
 * 1. Dashboard, Lookups & Folder Explorer
 * -------------------------------------------------------------------------- */

router.get('/dashboard', guard('finance.read'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  const data = await getFinanceDashboard({ plantId });
  ok(res, data);
}));

router.get('/lookups', guard('finance.read'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  const [plant, orders, projects, users, settings] = await Promise.all([
    Plant.findById(plantId).select('_id code name').lean(),
    SalesOrder.find({ plant: plantId, deletedAt: null })
      .setOptions(SYS_OPTS)
      .select('_id number customer customerPoNumber grandTotal currency status date')
      .populate('customer', 'name code')
      .sort({ date: -1, createdAt: -1 })
      .limit(300)
      .lean(),
    NationalProject.find({ plant: plantId })
      .setOptions(SYS_OPTS)
      .select('_id number name clientName tenderNo awardValue contractValue status')
      .sort({ updatedAt: -1 })
      .limit(300)
      .lean(),
    User.find({ isActive: { $ne: false } }).select('_id name email').sort({ name: 1 }).limit(300).lean(),
    getOrCreateSettings(plantId),
  ]);
  ok(res, {
    plant,
    categories: FINANCE_FOLDER_CATEGORIES,
    instrumentTypes: INSTRUMENT_TYPES,
    statuses: OBLIGATION_STATUSES,
    salesOrders: orders.map((o) => ({
      _id: o._id,
      entityType: 'SalesOrder',
      number: o.number,
      customerName: o.customer?.name || 'Customer',
      title: o.customerPoNumber ? `PO ${o.customerPoNumber}` : o.number,
      currency: o.currency || 'INR',
      status: o.status,
    })),
    projects: projects.map((p) => ({
      _id: p._id,
      entityType: 'NationalProject',
      number: p.number,
      customerName: p.clientName || 'Client',
      title: p.name || p.number,
      currency: 'INR',
      status: p.status,
    })),
    users,
    settings,
  });
}));

router.get('/folders', guard('finance.read'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  const filter = { plant: plantId, archivedAt: null };
  if (req.query.entityType && ['SalesOrder', 'NationalProject'].includes(String(req.query.entityType))) {
    filter.entityType = String(req.query.entityType);
  }
  if (req.query.category && FINANCE_CATEGORY_CODES.includes(String(req.query.category))) {
    filter.category = String(req.query.category);
  }
  const q = String(req.query.q || '').trim();
  if (q) {
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ customerName: rx }, { entityNumber: rx }, { entityTitle: rx }, { categoryLabel: rx }];
  }

  const folders = await FinanceFolder.find(filter)
    .setOptions(SYS_OPTS)
    .sort({ customerName: 1, entityNumber: -1, category: 1 })
    .lean();

  // Build hierarchical tree: Plant -> Customer -> Sales Order / Project -> 7 Categories
  const customerMap = new Map();
  for (const f of folders) {
    let cust = customerMap.get(f.customerKey);
    if (!cust) {
      cust = { customerKey: f.customerKey, customer: f.customer, customerName: f.customerName, documentCount: 0, entities: new Map() };
      customerMap.set(f.customerKey, cust);
    }
    const ek = `${f.entityType}:${S(f.entityId)}`;
    let ent = cust.entities.get(ek);
    if (!ent) {
      ent = {
        entityKey: ek,
        entityType: f.entityType,
        entityId: f.entityId,
        entityNumber: f.entityNumber,
        entityTitle: f.entityTitle,
        documentCount: 0,
        folders: [],
      };
      cust.entities.set(ek, ent);
    }
    ent.folders.push(f);
    ent.documentCount += f.documentCount || 0;
    cust.documentCount += f.documentCount || 0;
  }

  const tree = [...customerMap.values()].map((c) => ({
    ...c,
    entities: [...c.entities.values()],
  }));

  ok(res, { categories: FINANCE_FOLDER_CATEGORIES, totalFolders: folders.length, tree, folders });
}));

/* -------------------------------------------------------------------------- *
 * 2. Finance Vault Documents (Upload, Versions, Secure Preview/Download, AI)
 * -------------------------------------------------------------------------- */

router.get('/documents', guard('finance.read'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  const filter = { plant: plantId };
  if (req.query.includeArchived !== 'true') filter.status = req.query.status && ['ACTIVE', 'SUPERSEDED', 'ARCHIVED'].includes(String(req.query.status)) ? String(req.query.status) : 'ACTIVE';
  if (req.query.folder && mongoose.isValidObjectId(String(req.query.folder))) filter.folder = OID(req.query.folder);
  if (req.query.entityType && ['SalesOrder', 'NationalProject'].includes(String(req.query.entityType))) filter.entityType = String(req.query.entityType);
  if (req.query.entityId && mongoose.isValidObjectId(String(req.query.entityId))) filter.entityId = OID(req.query.entityId);
  if (req.query.category && FINANCE_CATEGORY_CODES.includes(String(req.query.category))) filter.category = String(req.query.category);
  if (req.query.sourceKind) filter.sourceKind = String(req.query.sourceKind);
  if (req.query.customerKey) filter.customerKey = String(req.query.customerKey);
  const q = String(req.query.q || '').trim();
  if (q) {
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [
      { title: rx },
      { referenceNumber: rx },
      { customerName: rx },
      { entityNumber: rx },
      { 'file.name': rx },
      { 'file.sha256': rx },
      { notes: rx },
    ];
  }

  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
  const docs = await FinanceDocument.find(filter)
    .setOptions(SYS_OPTS)
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean();

  ok(res, docs);
}));

router.post('/documents/upload', guard('finance.create'), uploadLimiter, upload.single('file'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  if (!req.file?.buffer?.length) throw badRequest('Attach a file to upload to the Finance Vault.');

  const entityType = String(req.body?.entityType || '').trim();
  const entityId = String(req.body?.entityId || '').trim();
  if (!['SalesOrder', 'NationalProject'].includes(entityType) || !mongoose.isValidObjectId(entityId)) {
    throw badRequest('Select a valid Sales Order or National Project for this Finance document.');
  }

  let customerId = null;
  let customerName = 'Customer';
  let entityNumber = entityId;
  let entityTitle = '';

  if (entityType === 'SalesOrder') {
    const so = await SalesOrder.findOne({ _id: OID(entityId), plant: plantId })
      .setOptions(SYS_OPTS)
      .select('number customer customerPoNumber')
      .populate('customer', 'name code')
      .lean();
    if (!so) throw notFound('Sales Order not found in this plant.');
    customerId = so.customer?._id || null;
    customerName = so.customer?.name || 'Customer';
    entityNumber = so.number;
    entityTitle = so.customerPoNumber ? `PO ${so.customerPoNumber}` : so.number;
  } else {
    const prj = await NationalProject.findOne({ _id: OID(entityId), plant: plantId })
      .setOptions(SYS_OPTS)
      .select('number name clientName salesOrder')
      .lean();
    if (!prj) throw notFound('National Project not found in this plant.');
    customerName = prj.clientName || 'Client';
    entityNumber = prj.number;
    entityTitle = prj.name || prj.number;
  }

  const auto = classifyToFinanceCategory({
    docType: req.body?.subType,
    title: req.body?.title,
    fileName: req.file.originalname,
  });
  const category = FINANCE_CATEGORY_CODES.includes(String(req.body?.category || '').toUpperCase())
    ? String(req.body.category).toUpperCase()
    : auto.category;
  const subType = String(req.body?.subType || auto.subType || 'OTHER').toUpperCase().slice(0, 40);

  let supersedesDoc = null;
  if (req.body?.supersedes && mongoose.isValidObjectId(String(req.body.supersedes))) {
    supersedesDoc = await FinanceDocument.findOne({ _id: OID(req.body.supersedes), plant: plantId }).setOptions(SYS_OPTS).lean();
    if (!supersedesDoc) throw notFound('Previous document version to supersede was not found.');
  }

  const stored = await storeVaultUpload({
    buffer: req.file.buffer,
    originalName: req.file.originalname,
    metadata: { plant: S(plantId), entityType, entityId, category, uploadedBy: S(req.user._id) },
  });

  // Duplicate checksum protection within same folder when not explicitly superseding
  if (!supersedesDoc) {
    const dup = await FinanceDocument.findOne({
      plant: plantId,
      entityType,
      entityId: OID(entityId),
      category,
      status: 'ACTIVE',
      'file.sha256': stored.sha256,
    }).setOptions(SYS_OPTS).select('title version').lean();
    if (dup) {
      await removeVaultOrphan(stored.id, stored.storage);
      throw Object.assign(
        new Error(`An identical file (SHA-256 match) already exists in this folder: "${dup.title}" (v${dup.version}).`),
        { status: 409, statusCode: 409, expose: true, code: 'DUPLICATE_FILE' },
      );
    }
  }

  try {
    const folder = await ensureFinanceFolder({
      plant: plantId,
      customer: customerId,
      customerName,
      entityType,
      entityId,
      entityNumber,
      entityTitle,
      category,
    });

    const documentKey = supersedesDoc?.documentKey || `FV:${S(entityId)}:${category}:${Date.now()}`;
    const version = supersedesDoc ? (supersedesDoc.version || 1) + 1 : 1;

    const created = await FinanceDocument.create({
      plant: plantId,
      folder: folder._id,
      customer: customerId,
      customerKey: folder.customerKey,
      customerName: folder.customerName,
      entityType,
      entityId: OID(entityId),
      entityNumber: folder.entityNumber,
      category,
      subType,
      sourceKind: 'FINANCE_VAULT',
      sourceId: stored.id,
      sourceModel: 'FinanceVault',
      sourceDocType: subType,
      sourceRevision: version,
      documentKey,
      version,
      isLatest: true,
      supersedes: supersedesDoc?._id || null,
      status: 'ACTIVE',
      title: String(req.body?.title || stored.name).trim().slice(0, 200),
      referenceNumber: String(req.body?.referenceNumber || '').trim().slice(0, 80) || null,
      documentDate: req.body?.documentDate ? new Date(req.body.documentDate) : new Date(),
      notes: String(req.body?.notes || '').trim().slice(0, 2000),
      file: {
        name: stored.name,
        originalName: stored.originalName,
        mimeType: stored.mimeType,
        ext: stored.ext,
        bytes: stored.bytes,
        sha256: stored.sha256,
        storage: stored.storage,
        storageId: stored.id,
        publicId: stored.publicId,
        verifiedAt: stored.verifiedAt,
        flags: stored.flags,
      },
      uploadedBy: req.user._id,
      uploadedByName: req.user.name,
      syncedAt: new Date(),
      createdBy: req.user._id,
      updatedBy: req.user._id,
    });

    if (supersedesDoc) {
      await FinanceDocument.updateOne(
        { _id: supersedesDoc._id },
        { $set: { isLatest: false, status: 'SUPERSEDED', supersededBy: created._id } },
        SYS_OPTS,
      );
    }

    const activeCount = await FinanceDocument.countDocuments({ folder: folder._id, status: 'ACTIVE' }).setOptions(SYS_OPTS);
    await FinanceFolder.updateOne({ _id: folder._id }, { $set: { documentCount: activeCount, latestUploadAt: new Date() } }, SYS_OPTS);

    await appendFinanceAudit({
      plant: plantId,
      action: supersedesDoc ? 'VERSION_UPLOAD' : 'UPLOAD',
      entityType: 'FinanceDocument',
      entityId: created._id,
      entityNumber: created.entityNumber,
      actor: req.user,
      ip: req.ip,
      requestId: req.id,
      after: { title: created.title, category, version, sha256: stored.sha256, bytes: stored.bytes, folder: folder.path },
      reason: req.body?.notes || 'Uploaded document directly into Finance Vault',
    });

    ok(res, created, null, 201);
  } catch (err) {
    await removeVaultOrphan(stored.id, stored.storage);
    throw err;
  }
}));

router.get('/documents/:id/versions', guard('finance.read'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  if (!mongoose.isValidObjectId(req.params.id)) throw badRequest('Invalid document id.');
  const doc = await FinanceDocument.findOne({ _id: OID(req.params.id), plant: plantId }).setOptions(SYS_OPTS).lean();
  if (!doc) throw notFound('Finance document not found.');
  const versions = await FinanceDocument.find({ plant: plantId, documentKey: doc.documentKey })
    .setOptions(SYS_OPTS)
    .sort({ version: -1 })
    .lean();
  ok(res, versions);
}));

router.get('/documents/:id/file', guard('finance.read'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  if (!mongoose.isValidObjectId(req.params.id)) throw badRequest('Invalid document id.');
  const doc = await FinanceDocument.findOne({ _id: OID(req.params.id), plant: plantId }).setOptions(SYS_OPTS).lean();
  if (!doc) throw notFound('Finance document not found.');

  const payload = await readFinanceDocumentBytes(doc, { verifyChecksum: true });
  const inline = req.query.inline === '1' && payload.inlineSafe;
  const safeName = payload.fileName.replace(/["\\\r\n]/g, '_');

  await appendFinanceAudit({
    plant: plantId,
    action: inline ? 'PREVIEW' : 'EXPORT',
    entityType: 'FinanceDocument',
    entityId: doc._id,
    entityNumber: doc.entityNumber,
    actor: req.user,
    ip: req.ip,
    requestId: req.id,
    metadata: { mode: inline ? 'inline' : 'download', sha256: payload.sha256, bytes: payload.bytes },
    reason: inline ? 'Previewed Finance vault document' : 'Downloaded checksum-verified Finance vault document',
  }).catch(() => {});

  res.set({
    'Content-Type': payload.mimeType,
    'Content-Length': String(payload.bytes),
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`,
    'X-Content-Type-Options': 'nosniff',
    'X-Finance-SHA256': payload.sha256,
    'Cache-Control': 'private, no-store',
  });
  res.send(payload.buffer);
}));

router.post('/documents/:id/archive', guard('finance.approve'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  const reason = String(req.body?.reason || '').trim();
  if (reason.length < 5) throw badRequest('Provide a reason (at least 5 characters) to archive this document.');
  const doc = await FinanceDocument.findOne({ _id: OID(req.params.id), plant: plantId }).setOptions(SYS_OPTS);
  if (!doc) throw notFound('Finance document not found.');
  await FinanceDocument.updateOne(
    { _id: doc._id },
    { $set: { status: 'ARCHIVED', isLatest: false, archivedAt: new Date(), archivedBy: req.user._id, archiveReason: reason } },
    SYS_OPTS,
  );
  const activeCount = await FinanceDocument.countDocuments({ folder: doc.folder, status: 'ACTIVE' }).setOptions(SYS_OPTS);
  await FinanceFolder.updateOne({ _id: doc.folder }, { $set: { documentCount: activeCount } }, SYS_OPTS);
  await appendFinanceAudit({
    plant: plantId,
    action: 'ARCHIVE',
    entityType: 'FinanceDocument',
    entityId: doc._id,
    entityNumber: doc.entityNumber,
    actor: req.user,
    ip: req.ip,
    requestId: req.id,
    before: { status: doc.status },
    after: { status: 'ARCHIVED' },
    reason,
  });
  ok(res, { archived: true, id: doc._id });
}));

router.post('/documents/:id/extract-ai', guard('finance.create'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  if (!mongoose.isValidObjectId(req.params.id)) throw badRequest('Invalid document id.');
  const doc = await FinanceDocument.findOne({ _id: OID(req.params.id), plant: plantId }).setOptions(SYS_OPTS).lean();
  if (!doc) throw notFound('Finance document not found.');

  const extraction = await extractFromFinanceDocument(doc);
  let draftObligation = null;

  if (req.body?.createDraft === true) {
    draftObligation = await createObligation({
      plantId,
      body: {
        ...extraction.fields,
        instrumentType: extraction.fields.instrumentType || (['ABG', 'PBG', 'EMD', 'RETENTION_BG', 'LC'].includes(doc.subType) ? doc.subType : 'OTHER_BG'),
        currency: extraction.fields.currency || 'INR',
        entityType: doc.entityType,
        entityId: doc.entityId,
        originalDocument: doc._id,
        fromAi: true,
        verificationStatus: 'UNVERIFIED_AI_DRAFT',
        aiExtraction: {
          extractedAt: new Date(),
          provider: extraction.provider,
          model: extraction.model,
          sourceDocument: doc._id,
          confidence: extraction.confidence,
          fields: extraction.fields,
          evidenceQuotes: extraction.evidenceQuotes,
          missingFields: extraction.missingFields,
          warnings: extraction.warnings,
          encryptedRawExcerpt: extraction.encryptedRawExcerpt,
        },
      },
      actor: req.user,
      ip: req.ip,
      requestId: req.id,
    });
  }

  ok(res, {
    documentId: doc._id,
    extraction: {
      provider: extraction.provider,
      model: extraction.model,
      confidence: extraction.confidence,
      fields: extraction.fields,
      evidenceQuotes: extraction.evidenceQuotes,
      missingFields: extraction.missingFields,
      warnings: extraction.warnings,
      requiresHumanVerification: true,
    },
    draftObligation,
  });
}));

/* -------------------------------------------------------------------------- *
 * 3. Bank Guarantees & Financial Obligations + Verification + Amendments
 * -------------------------------------------------------------------------- */

router.get('/obligations', guard('finance.read'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  const filter = { plant: plantId, archivedAt: null };
  if (req.query.instrumentType && INSTRUMENT_TYPES.includes(String(req.query.instrumentType))) filter.instrumentType = String(req.query.instrumentType);
  if (req.query.verificationStatus) filter.verificationStatus = String(req.query.verificationStatus);
  if (req.query.currency) filter.currency = String(req.query.currency).toUpperCase();
  if (req.query.entityType && ['SalesOrder', 'NationalProject'].includes(String(req.query.entityType))) filter.entityType = String(req.query.entityType);
  if (req.query.entityId && mongoose.isValidObjectId(String(req.query.entityId))) filter.entityId = OID(req.query.entityId);
  if (req.query.issuingBank) filter.issuingBank = new RegExp(String(req.query.issuingBank).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const q = String(req.query.q || '').trim();
  if (q) {
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [
      { obligationNumber: rx },
      { guaranteeNumber: rx },
      { issuingBank: rx },
      { beneficiary: rx },
      { customerName: rx },
      { entityNumber: rx },
    ];
  }

  const rows = await FinancialObligation.find(filter)
    .setOptions(SYS_OPTS)
    .sort({ expiryDate: 1, createdAt: -1 })
    .limit(500)
    .lean();

  let list = rows.map((r) => serializeObligation(r));
  if (req.query.status && OBLIGATION_STATUSES.includes(String(req.query.status))) {
    list = list.filter((x) => x.effectiveStatus === String(req.query.status));
  }
  if (req.query.expiringWithinDays) {
    const n = Number(req.query.expiringWithinDays);
    if (Number.isFinite(n)) {
      list = list.filter((x) => x.daysToExpiry !== null && x.daysToExpiry <= n && !['RELEASED', 'INVOKED'].includes(x.effectiveStatus));
    }
  }
  ok(res, list);
}));

router.post('/obligations', guard('finance.create'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  const created = await createObligation({ plantId, body: req.body, actor: req.user, ip: req.ip, requestId: req.id });
  ok(res, created, null, 201);
}));

router.get('/obligations/:id', guard('finance.read'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  if (!mongoose.isValidObjectId(req.params.id)) throw badRequest('Invalid obligation id.');
  const ob = await FinancialObligation.findOne({ _id: OID(req.params.id), plant: plantId }).setOptions(SYS_OPTS).lean();
  if (!ob) throw notFound('Financial obligation not found.');

  const docIds = [ob.originalDocument, ...(ob.supportingDocuments || [])].filter(Boolean);
  const [documents, reminders, auditTrail] = await Promise.all([
    docIds.length ? FinanceDocument.find({ _id: { $in: docIds }, plant: plantId }).setOptions(SYS_OPTS).lean() : [],
    FinanceReminderLog.find({ plant: plantId, obligation: ob._id }).setOptions(SYS_OPTS).sort({ createdAt: -1 }).limit(100).lean(),
    FinanceAuditLog.find({ plant: plantId, entityId: ob._id }).sort({ sequence: -1 }).limit(100).lean(),
  ]);

  ok(res, {
    ...serializeObligation(ob, { includeSensitive: true }),
    documents,
    reminders,
    auditTrail,
  });
}));

router.patch('/obligations/:id', guard('finance.update'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  const updated = await updateObligation({ plantId, obligationId: req.params.id, body: req.body, actor: req.user, ip: req.ip, requestId: req.id });
  ok(res, updated);
}));

router.post('/obligations/:id/verify', guard('finance.approve'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  const verified = await verifyObligation({ plantId, obligationId: req.params.id, body: req.body, actor: req.user, ip: req.ip, requestId: req.id });
  ok(res, verified);
}));

router.post('/obligations/:id/amendments', guard('finance.update'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  const updated = await requestAmendment({ plantId, obligationId: req.params.id, body: req.body, actor: req.user, ip: req.ip, requestId: req.id });
  ok(res, updated, null, 201);
}));

router.post('/obligations/:id/amendments/:amendmentId/decision', guard('finance.approve'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  const result = await decideAmendment({
    plantId,
    obligationId: req.params.id,
    amendmentId: req.params.amendmentId,
    body: req.body,
    actor: req.user,
    ip: req.ip,
    requestId: req.id,
  });
  if (result.recalculatedReminders) {
    // Immediately run a scoped scan so fresh recalculated reminders are created without waiting for the timer.
    await scanFinanceReminders({ plantId }).catch(() => {});
  }
  ok(res, result);
}));

router.post('/obligations/:id/archive', guard('finance.approve'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  const out = await archiveObligation({ plantId, obligationId: req.params.id, reason: req.body?.reason, actor: req.user, ip: req.ip, requestId: req.id });
  ok(res, out);
}));

/* -------------------------------------------------------------------------- *
 * 4. Calendar, Reminders, Settings, Sync, Reconciliation, Audit & Reporting
 * -------------------------------------------------------------------------- */

router.get('/calendar', guard('finance.read'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  const data = await getCalendarTimeline({ plantId, from: req.query.from, to: req.query.to });
  ok(res, data);
}));

router.get('/reminders', guard('finance.read'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  const filter = { plant: plantId };
  if (req.query.includeSuperseded !== 'true') filter.supersededAt = null;
  if (req.query.unacknowledgedOnly === 'true') filter.acknowledgedAt = null;
  if (req.query.severity) filter.severity = String(req.query.severity).toUpperCase();
  if (req.query.track) filter.track = String(req.query.track).toUpperCase();
  const rows = await FinanceReminderLog.find(filter).setOptions(SYS_OPTS).sort({ createdAt: -1 }).limit(300).lean();
  ok(res, rows);
}));

router.post('/reminders/scan', guard('finance.update'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  const result = await scanFinanceReminders({ plantId });
  ok(res, result);
}));

router.post('/reminders/:id/acknowledge', guard('finance.update'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  const out = await acknowledgeReminder({ plantId, reminderId: req.params.id, note: req.body?.note, actor: req.user, ip: req.ip, requestId: req.id });
  ok(res, out);
}));

router.post('/reminders/:id/send-email', guard('finance.update'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  const out = await sendReminderEmailNow({ plantId, reminderId: req.params.id, toOverride: req.body?.to, actor: req.user, ip: req.ip, requestId: req.id });
  ok(res, out);
}));

router.get('/settings', guard('finance.read'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  ok(res, await getOrCreateSettings(plantId));
}));

router.put('/settings', guard('finance.approve'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  const current = await getOrCreateSettings(plantId);
  const patch = {
    defaultReminderDays: parseScheduleDays(req.body?.defaultReminderDays, current.defaultReminderDays),
    claimReminderDays: parseScheduleDays(req.body?.claimReminderDays, current.claimReminderDays),
    renewalReminderDays: parseScheduleDays(req.body?.renewalReminderDays, current.renewalReminderDays),
    contractReminderDays: parseScheduleDays(req.body?.contractReminderDays, current.contractReminderDays),
    expiringSoonDays: Math.max(7, Math.min(180, Number(req.body?.expiringSoonDays ?? current.expiringSoonDays) || 30)),
    escalationThresholdDays: Math.max(1, Math.min(90, Number(req.body?.escalationThresholdDays ?? current.escalationThresholdDays) || 15)),
    escalationAfterDays: Math.max(1, Math.min(30, Number(req.body?.escalationAfterDays ?? current.escalationAfterDays) || 3)),
    autoSyncEnabled: req.body?.autoSyncEnabled !== undefined ? Boolean(req.body.autoSyncEnabled) : current.autoSyncEnabled,
    updatedBy: req.user._id,
  };
  if (req.body?.emailSenderUser !== undefined) {
    patch.emailSenderUser = req.body.emailSenderUser && mongoose.isValidObjectId(String(req.body.emailSenderUser))
      ? OID(req.body.emailSenderUser)
      : null;
  }
  if (Array.isArray(req.body?.defaultEscalationUsers)) {
    patch.defaultEscalationUsers = req.body.defaultEscalationUsers
      .filter((id) => mongoose.isValidObjectId(String(id)))
      .map(OID);
  }
  const updated = await FinanceSettings.findOneAndUpdate(
    { plant: plantId },
    { $set: patch },
    { new: true, upsert: true, ...SYS_OPTS },
  ).lean();
  await appendFinanceAudit({
    plant: plantId,
    action: 'SETTINGS_UPDATE',
    entityType: 'FinanceSettings',
    entityId: updated._id,
    actor: req.user,
    ip: req.ip,
    requestId: req.id,
    before: current,
    after: updated,
    reason: String(req.body?.reason || 'Updated Finance Portal reminder & governance settings').slice(0, 500),
  });
  ok(res, updated);
}));

router.post('/sync', guard('finance.update'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  const dryRun = req.body?.dryRun === true;
  const result = await syncAllHistoricalDocuments({ plantId, dryRun, actor: req.user });
  ok(res, result);
}));

router.get('/reconcile', guard('finance.read'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  const [reconciliation, auditChain] = await Promise.all([
    reconcileFinancePortal({ plantId }),
    verifyFinanceAuditChain(plantId),
  ]);
  ok(res, { ...reconciliation, auditChain });
}));

router.get('/audit', guard('finance.read'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  const limit = Math.min(300, Math.max(1, Number(req.query.limit) || 100));
  const filter = { plant: plantId };
  if (req.query.entityType) filter.entityType = String(req.query.entityType);
  if (req.query.action) filter.action = String(req.query.action).toUpperCase();
  const rows = await FinanceAuditLog.find(filter).sort({ sequence: -1 }).limit(limit).lean();
  ok(res, rows);
}));

router.get('/audit/verify', guard('finance.read'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  ok(res, await verifyFinanceAuditChain(plantId));
}));

router.get('/reports/export.xlsx', guard('finance.export'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  const { buffer, fileName } = await buildFinanceExcelReport({ plantId });
  await appendFinanceAudit({
    plant: plantId,
    action: 'EXPORT',
    entityType: 'FinanceReport',
    actor: req.user,
    ip: req.ip,
    requestId: req.id,
    metadata: { format: 'xlsx', fileName, bytes: buffer.length },
    reason: 'Exported Finance Portal Excel exposure & compliance workbook',
  }).catch(() => {});
  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="${fileName}"`,
    'Cache-Control': 'private, no-store',
  });
  res.send(buffer);
}));

router.get('/reports/exposure.pdf', guard('finance.export'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  const { buffer, fileName } = await buildFinancePdfReport({ plantId, actor: req.user });
  await appendFinanceAudit({
    plant: plantId,
    action: 'EXPORT',
    entityType: 'FinanceReport',
    actor: req.user,
    ip: req.ip,
    requestId: req.id,
    metadata: { format: 'pdf', fileName, bytes: buffer.length },
    reason: 'Exported tamper-protected Finance Portal PDF exposure report',
  }).catch(() => {});
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `${req.query.inline === '1' ? 'inline' : 'attachment'}; filename="${fileName}"`,
    'Cache-Control': 'private, no-store',
  });
  res.send(buffer);
}));

router.post('/recovery/snapshot', guardAll('finance.export', 'admin.read'), asyncHandler(async (req, res) => {
  const plantId = await resolveFinancePlant(req);
  const snapshot = await createFinanceSnapshot({ plantId, actor: req.user });
  await appendFinanceAudit({
    plant: plantId,
    action: 'BACKUP_SNAPSHOT',
    entityType: 'FinanceSnapshot',
    actor: req.user,
    ip: req.ip,
    requestId: req.id,
    metadata: { checksum: snapshot.checksum, counts: snapshot.counts },
    reason: 'Generated checksummed Finance Portal backup snapshot',
  }).catch(() => {});
  ok(res, snapshot);
}));

router.post('/recovery/verify-snapshot', guard('finance.approve'), asyncHandler(async (req, res) => {
  const verification = verifyFinanceSnapshot(req.body?.snapshot || req.body);
  ok(res, verification);
}));

export default router;
