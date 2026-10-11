import { Router } from 'express';
import multer from 'multer';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, ok, created } from '../../utils/http.js';
import settings from '../../services/companySettings.js';
import terms from '../../services/termsLibrary.js';
import plants from '../../services/plantDocuments.js';
import numbering from '../../services/plantNumbering.js';
import { BRAND_ASSET_MAX_BYTES } from '../../models/documentCentre.js';

/**
 * /api/settings — company settings, brand assets, terms library.
 */
const router = Router();

/* Memory storage: assets go into the database, never onto local disk. */
const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: BRAND_ASSET_MAX_BYTES, files: 1 },
}).single('file');

const runUpload = (req, res) =>
  new Promise((resolve, reject) => {
    imageUpload(req, res, (err) => {
      if (!err) return resolve();
      err.status = 400;
      if (err.code === 'LIMIT_FILE_SIZE') err.message = 'That image is over 1 MB. Export a smaller PNG or JPEG.';
      reject(err);
    });
  });

/* ----------------------------- company ---------------------------------- */

router.get('/company', authenticate, requirePermission('admin.read'),
  asyncHandler(async (req, res) => ok(res, await settings.getCompanySettings())));

router.put('/company', authenticate, requirePermission('admin.update'),
  asyncHandler(async (req, res) => ok(res, await settings.updateCompanySettings(req.body || {}, req.user))));

router.post('/company/assets/:kind', authenticate, requirePermission('admin.update'),
  asyncHandler(async (req, res) => {
    await runUpload(req, res);
    ok(res, await settings.uploadBrandAsset({ kind: req.params.kind, file: req.file, actor: req.user }));
  }));

router.delete('/company/assets/:kind', authenticate, requirePermission('admin.update'),
  asyncHandler(async (req, res) => ok(res, await settings.removeBrandAsset({ kind: req.params.kind, actor: req.user }))));

// authz:exempt — a logo or signature image printed on every document the company sends out;
// served unauthenticated so <img> tags and existing PDF renderers that fetch logoUrl can load it.
router.get('/company/assets/:kind',
  asyncHandler(async (req, res) => {
    const asset = await settings.readBrandAsset(req.params.kind);
    if (!asset) return res.status(404).end();
    const etag = `"${asset.sha256}"`;
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    const data = Buffer.isBuffer(asset.data) ? asset.data : Buffer.from(asset.data.buffer || asset.data);
    res.setHeader('Content-Type', asset.mimeType);
    res.setHeader('Content-Length', data.length);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.end(data);
  }));

/* ------------------------- plant documents ------------------------------ */
/*
 * One document profile per plant: header identity, GSTIN, bank, signatory,
 * layout, logo / signature / stamp. Every PDF resolves its header from the
 * plant it belongs to and nothing else (services/plantDocuments.js).
 */

router.get('/plants', authenticate, requirePermission('admin.read'),
  asyncHandler(async (req, res) => ok(res, await plants.listPlants())));

router.get('/plants/:plantId/profile', authenticate, requirePermission('admin.read'),
  asyncHandler(async (req, res) => ok(res, await plants.getProfile(req.params.plantId))));

router.put('/plants/:plantId/profile', authenticate, requirePermission('admin.update'),
  asyncHandler(async (req, res) => ok(res, await plants.saveProfile(req.params.plantId, req.body || {}, req.user))));

router.post('/plants/:plantId/profile/initialise', authenticate, requirePermission('admin.update'),
  asyncHandler(async (req, res) => created(res, await plants.initialiseFromCompany(req.params.plantId, req.user))));

router.post('/plants/:plantId/assets/:kind', authenticate, requirePermission('admin.update'),
  asyncHandler(async (req, res) => {
    await runUpload(req, res);
    ok(res, await plants.uploadAsset(req.params.plantId, req.params.kind, req.file, req.user));
  }));

router.delete('/plants/:plantId/assets/:kind', authenticate, requirePermission('admin.update'),
  asyncHandler(async (req, res) => ok(res, await plants.removeAsset(req.params.plantId, req.params.kind, req.user))));

// authz:exempt — a plant's logo/signature image as printed on its outgoing documents; served for <img> previews.
router.get('/plants/:plantId/assets/:kind',
  asyncHandler(async (req, res) => {
    const asset = await plants.readAsset(req.params.plantId, req.params.kind);
    if (!asset) return res.status(404).end();
    const etag = `"${asset.sha256}"`;
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    const data = Buffer.isBuffer(asset.data) ? asset.data : Buffer.from(asset.data.buffer || asset.data);
    res.setHeader('Content-Type', asset.mimeType);
    res.setHeader('Content-Length', data.length);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.end(data);
  }));

/* Per-plant number series (GST: one consecutive series per GSTIN per FY). */
router.get('/plants/:plantId/numbering', authenticate, requirePermission('admin.read'),
  asyncHandler(async (req, res) => ok(res, await numbering.numberingStatus(req.params.plantId))));

router.put('/plants/:plantId/numbering', authenticate, requirePermission('admin.update'),
  asyncHandler(async (req, res) => ok(res, await numbering.saveSeries(req.params.plantId, req.body?.numbering || {}, req.user))));

router.post('/plants/:plantId/numbering/:kind/next', authenticate, requirePermission('admin.update'),
  asyncHandler(async (req, res) =>
    ok(res, await numbering.setNextNumber(req.params.plantId, String(req.params.kind).toUpperCase(), req.body?.next, req.user))));

/* ------------------------------ terms ----------------------------------- */

router.get('/terms/modules', authenticate, requirePermission('admin.read', 'accounts.read', 'purchase.read', 'sales.read', 'inventory.read', 'production.read'),
  asyncHandler(async (req, res) => ok(res, terms.DOCUMENT_KINDS)));

router.get('/terms', authenticate, requirePermission('admin.read', 'accounts.read', 'purchase.read', 'sales.read', 'inventory.read', 'production.read'),
  asyncHandler(async (req, res) =>
    ok(res, await terms.listTemplates({
      module: req.query.module ? String(req.query.module).toUpperCase() : undefined,
      includeInactive: req.query.includeInactive === 'true',
    }))));

router.get('/terms/:id', authenticate, requirePermission('admin.read', 'accounts.read', 'purchase.read', 'sales.read', 'inventory.read', 'production.read'),
  asyncHandler(async (req, res) => ok(res, await terms.getTemplate(req.params.id))));

router.post('/terms', authenticate, requirePermission('admin.update'),
  asyncHandler(async (req, res) => created(res, await terms.createTemplate(req.body || {}, req.user))));

router.patch('/terms/:id', authenticate, requirePermission('admin.update'),
  asyncHandler(async (req, res) => ok(res, await terms.updateTemplate(req.params.id, req.body || {}, req.user))));

/* Retire, never delete: raised documents carry a snapshot that names it. */
router.delete('/terms/:id', authenticate, requirePermission('admin.update'),
  asyncHandler(async (req, res) => ok(res, await terms.retireTemplate(req.params.id, req.user))));

export default router;
