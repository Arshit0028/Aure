import { Router } from 'express';
import mongoose from 'mongoose';
import fileService from '../../../services/salesFiles.js';
import { timeline } from '../../../services/leadTimeline.js';
import { audit } from '../../../services/salesAudit.js';
import { can, asyncRoute, ok, created, badRequest, notFound, forbidden } from './guards.js';
import pkg from '../../../services/quotationPackage.js';
import annexures from '../../../services/annexureService.js';

/**
 * Attachments for any sales document, in one place.
 *
 * The `kind` and `includeInPdf` flags decide what happens at send time: an ANNEXURE with
 * includeInPdf is merged into the quotation PDF itself, other files ride along as separate
 * email attachments, and everything else is internal-only.
 */

const router = Router();

const ATTACHABLE = {
  Lead: { model: 'Lead', perm: 'sales.lead.edit' },
  Quotation: { model: 'Quotation', perm: 'sales.quotation.edit' },
  ProformaInvoice: { model: 'ProformaInvoice', perm: 'sales.proforma.edit' },
  SalesOrder: { model: 'SalesOrder', perm: 'sales.order.edit' },
  FollowUp: { model: 'FollowUp', perm: 'sales.followup.edit' }
};

async function resolveTarget(req) {
  const { entityType, entityId } = req.params;
  const config = ATTACHABLE[entityType];
  if (!config) throw badRequest(`${entityType} does not take attachments.`);
  if (!mongoose.isValidObjectId(entityId)) throw badRequest('That is not a valid record id.');

  const Model = mongoose.models[config.model] || mongoose.model(config.model);
  const doc = await Model.findById(entityId);
  if (!doc) throw notFound(`No ${entityType} with that id.`);
  return { doc, config };
}

/* download-route-first */
/* Before '/:entityType/:entityId', which would otherwise read "download" as an entity type. */
/** Streams an attachment through the app so file permissions follow document permissions. */
router.get('/download/:fileId', can('sales.attachment.view'), asyncRoute(async (req, res) => {
    /* download-owner-check */
    {
      /* The file must belong to a sales record this user can see. Queries go
         through the plant-scoped models: another plant's file is not found. */
      const fid = String(req.params.fileId || '');
      if (!mongoose.isValidObjectId(fid)) throw notFound('That file is no longer available.');
      let owned = false;
      for (const cfg of Object.values(ATTACHABLE)) {
        const M = mongoose.models[cfg.model];
        if (M && await M.exists({ 'attachments.file': fid })) { owned = true; break; }
      }
      if (!owned) {
        const FA = mongoose.models.FileAsset;
        const meta = FA ? await FA.findById(fid).select('entityType entityId').lean() : null;
        const cfg = meta && Object.hasOwn(ATTACHABLE, meta.entityType) ? ATTACHABLE[meta.entityType] : null;
        const M = cfg && mongoose.models[cfg.model];
        owned = Boolean(M && meta.entityId && await M.exists({ _id: meta.entityId }));
      }
      if (!owned) throw notFound('That file is no longer available.');
    }

  const asset = await fileService.get(req.params.fileId);
  if (!asset) throw notFound('That file is no longer available.');
  const buffer = await fileService.readBuffer(req.params.fileId);
  res.setHeader('Content-Type', asset.mimeType || 'application/octet-stream');
  const safeName = String(asset.filename || 'download').replace(/["\\\r\n]/g, '_');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(buffer);
}));

router.get('/:entityType/:entityId', can('sales.attachment.view'), asyncRoute(async (req, res) => {
  const { doc } = await resolveTarget(req);
  const list = doc.attachments || [];

  /*
   * The URL has to come with them.
   *
   * This returned the raw sub-documents, where `file` is an ObjectId. The
   * screen rendered a row per attachment with nothing to click — the files
   * were uploaded and stored correctly, and the link simply never left the
   * server. Same omission as the design package's populate.
   *
   * Resolved in one query rather than a populate, because `doc` here is a
   * hydrated document from a resolver that does not know which array it is
   * about to be asked for.
   */
  const ids = list.map((a) => a.file).filter(Boolean);
  const assets = ids.length
    ? await FileAsset.find({ _id: { $in: ids } })
        .select('originalName secureUrl mimeType bytes createdAt')
        .lean()
    : [];
  const byId = new Map(assets.map((a) => [String(a._id), a]));

  ok(res, list.map((a) => {
    const plain = a.toObject ? a.toObject() : a;
    const asset = byId.get(String(plain.file));
    return {
      ...plain,
      url: asset?.secureUrl || null,
      name: plain.name || asset?.originalName,
      size: plain.size ?? asset?.bytes,
      mimeType: plain.mimeType || asset?.mimeType,
    };
  }));
}));

/**
 * Registers an already-uploaded file against a document. Upload goes through the existing
 * /api/files endpoint first — this route only records the association and its intent.
 */
router.post('/:entityType/:entityId', can('sales.attachment.create'), asyncRoute(async (req, res) => {
  const { doc, config } = await resolveTarget(req);
  const { file, name, mimeType, size, kind = 'OTHER', includeInPdf = false, sortOrder } = req.body;
  if (!file) throw badRequest('Upload the file first, then send its id here.');
  /* registration-owner-check */
  {
    /* Only a file this user uploaded, or one stored for this very record. */
    if (!mongoose.isValidObjectId(String(file))) throw badRequest('That is not a valid file id.');
    const FA = mongoose.models.FileAsset;
    const asset = FA ? await FA.findById(file).select('uploadedBy entityType entityId').lean() : null;
    if (!asset) throw notFound('That file is no longer available.');
    const mine = String(asset.uploadedBy || '') === String(req.user?._id || '');
    const sameRecord = asset.entityType === req.params.entityType && String(asset.entityId || '') === String(req.params.entityId);
    if (!mine && !sameRecord) throw forbidden('Only files you uploaded yourself can be attached here.');
  }

  if (doc.isLocked && kind === 'ANNEXURE' && includeInPdf) {
    throw forbidden(`${doc.number} is locked — an annexure added now would not match the PDF the customer already has. Raise a revision.`);
  }

  doc.attachments = doc.attachments || [];
  doc.attachments.push({
    file, name, mimeType, size, kind, includeInPdf,
    sortOrder: sortOrder ?? doc.attachments.length,
    uploadedBy: req.user._id,
    uploadedAt: new Date()
  });
  await doc.save();

  const added = doc.attachments[doc.attachments.length - 1];
  await timeline.attachment({
    lead: doc.lead || (req.params.entityType === 'Lead' ? doc._id : undefined),
    customer: doc.customer,
    action: 'ADDED',
    title: `${name} attached to ${doc.number || req.params.entityType}`,
    body: kind === 'ANNEXURE' && includeInPdf ? 'Will be merged into the outgoing PDF' : kind,
    entityType: req.params.entityType, entityId: doc._id, entityNumber: doc.number,
    badge: kind, actor: req.user
  });
  await audit({ action: 'ATTACH', entityType: req.params.entityType, entityId: doc._id, entityNumber: doc.number, actor: req.user, message: name, req });

  if (req.params.entityType === 'SalesOrder') {
    import('../../finance/syncService.js')
      .then((m) => m.syncSalesAttachmentToFinance(doc, added, { actor: req.user }))
      .catch((err) => console.warn('[finance-sync] SalesOrder attachment sync skipped:', err?.message));
  }

  created(res, added);
}));

router.patch('/:entityType/:entityId/:attachmentId', can('sales.attachment.create'), asyncRoute(async (req, res) => {
  const { doc } = await resolveTarget(req);
  const attachment = doc.attachments?.id(req.params.attachmentId);
  if (!attachment) throw notFound('No such attachment on this record.');

  for (const key of ['name', 'kind', 'category', 'visibility', 'includeInPdf', 'sortOrder']) {
    if (req.body[key] !== undefined) attachment[key] = req.body[key];
  }
  await doc.save();
  ok(res, attachment);
}));

router.delete('/:entityType/:entityId/:attachmentId', can('sales.attachment.delete'), asyncRoute(async (req, res) => {
  const { doc } = await resolveTarget(req);
  const attachment = doc.attachments?.id(req.params.attachmentId);
  if (!attachment) throw notFound('No such attachment on this record.');

  if (doc.isLocked && attachment.includeInPdf) {
    throw forbidden(`${doc.number} is locked — its annexures are part of what the customer received and cannot be removed.`);
  }

  const name = attachment.name;
  attachment.deleteOne();
  await doc.save();

  await audit({ action: 'DETACH', entityType: req.params.entityType, entityId: doc._id, entityNumber: doc.number, actor: req.user, message: name, req });
  ok(res, { removed: true, name });
}));


/* ========================================================================== *
 * Quotation package
 *
 * Attachments default to INTERNAL. Every path here filters on `visibility`
 * before it does anything else — a spreadsheet cannot tell you whether it is a
 * bill of materials the customer should see or the margin calculation behind
 * it, so a person decides and the default is the safe answer.
 * ========================================================================== */

/** What would go out, for the confirmation screen before anyone presses send. */
router.get('/:entityType/:entityId/package', can('sales.attachment.view'), asyncRoute(async (req, res) => {
  const { doc } = await resolveTarget(req);
  ok(res, pkg.describePackage(doc));
}));

/**
 * The package itself.
 *
 * `merge` folds PDFs and images into one document; `zip` keeps them separate.
 * Both exist because neither suits every case — a customer reading on a phone
 * wants one PDF, a purchasing department feeding a tender wants the datasheets
 * as datasheets.
 */
router.get('/:entityType/:entityId/package/download', can('sales.attachment.view'), asyncRoute(async (req, res) => {
  const { doc } = await resolveTarget(req);
  const mode = req.query.mode === 'merge' ? 'merge' : 'zip';
  const categories = req.query.categories ? String(req.query.categories).split(',') : undefined;

  let basePdf = null;
  if (req.params.entityType === 'Quotation') {
    const built = await annexures.buildQuotationPdf({ quotation: doc, includeAnnexures: false });
    basePdf = built?.buffer || built;
  }

  const { protectPdf } = await import('../../../services/pdf/protect.js');
  const meta = { number: doc.number, plant: doc.plant, actor: req.user, channel: 'PACKAGE' };
  if (mode === 'merge') {
    const out = await pkg.mergePackage({ basePdf, doc, categories });
    /* The merged package is our document: it leaves locked and registered. */
    out.buffer = await protectPdf(out.buffer, { ...meta, kind: req.params.entityType === 'Quotation' ? 'QUOTATION_PACKAGE' : String(req.params.entityType).toUpperCase() });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${doc.number || 'package'}.pdf"`);
    res.setHeader('Content-Length', out.buffer.length);
    /* Named so the caller knows what did not make it in rather than wondering. */
    if (out.notMergeable.length) res.setHeader('X-Not-Merged', out.notMergeable.join('; '));
    return res.end(out.buffer);
  }

  /* In a zip only our own document is locked; the attached files go in as they were uploaded. */
  if (basePdf) basePdf = await protectPdf(basePdf, { ...meta, kind: 'QUOTATION' });
  const out = await pkg.zipPackage({ basePdf, doc, number: doc.number, categories });
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${doc.number || 'package'}.zip"`);
  res.setHeader('Content-Length', out.buffer.length);
  res.end(out.buffer);
}));

export default router;
