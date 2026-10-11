import { Router } from 'express';
import express from 'express';
import path from 'node:path';
import { FileAsset } from '../../models/index.js';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { upload } from '../../middleware/upload.js';
import { asyncHandler, ok, created, parseQuery, paginate } from '../../utils/http.js';
import { badRequest, notFound } from '../../utils/errors.js';
import { uploadFile, destroyFile, signedUploadParams, LOCAL_UPLOAD_DIR } from '../../services/fileService.js';


/* local-files-hardened */
/*
 * Files from the local upload folder are served before authentication, so
 * nothing in it may run in the browser: images and PDFs are shown with a
 * no-script policy, everything else is forced to download.
 */
const INLINE_SAFE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf']);
function hardenStoredFile(res, filePath) {
  const dot = String(filePath).lastIndexOf('.');
  const ext = dot >= 0 ? String(filePath).slice(dot).toLowerCase() : '';
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  if (INLINE_SAFE_EXT.has(ext)) {
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; object-src 'self'");
    return;
  }
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', 'attachment');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
}

const router = Router();

// Serves the local fallback driver's files. Cloudinary URLs bypass this entirely.
router.use('/local', express.static(LOCAL_UPLOAD_DIR, { index: false, dotfiles: 'deny', setHeaders: hardenStoredFile }));

router.use(authenticate);

router.post('/', requirePermission('files.create'), upload.array('files', 10), asyncHandler(async (req, res) => {
  const files = req.files?.length ? req.files : (req.file ? [req.file] : []);
  if (!files.length) throw badRequest('Attach at least one file');
  const { category, entityType, entityId, notes } = req.body;
  const assets = [];
  for (const file of files) {
    assets.push(await uploadFile({ file, category, entityType, entityId: entityId || undefined, user: req.user, notes }));
  }
  created(res, assets, { count: assets.length });
}));

router.get('/', requirePermission('files.read'), asyncHandler(async (req, res) => {
  const q = parseQuery(req, { searchable: ['originalName', 'notes'], allowed: ['category', 'entityType', 'entityId', 'uploadedBy'] });
  const result = await paginate(FileAsset, q, [{ path: 'uploadedBy', select: 'name' }]);
  ok(res, result.data, result.meta);
}));

router.get('/signature', requirePermission('files.create'), asyncHandler(async (req, res) =>
  ok(res, signedUploadParams({ category: req.query.category }))));

router.get('/:id', requirePermission('files.read'), asyncHandler(async (req, res) => {
  const asset = await FileAsset.findById(req.params.id).populate('uploadedBy', 'name').lean();
  if (!asset) throw notFound('File not found');
  ok(res, asset);
}));

router.patch('/:id/link', requirePermission('files.create'), asyncHandler(async (req, res) => {
  const asset = await FileAsset.findById(req.params.id);
  if (!asset) throw notFound('File not found');
  asset.entityType = req.body.entityType;
  asset.entityId = req.body.entityId;
  await asset.save();
  ok(res, asset);
}));

router.delete('/:id', requirePermission('files.delete', 'admin.delete'), asyncHandler(async (req, res) => {
  await destroyFile(req.params.id, req.user);
  ok(res, { deleted: true });
}));

export default router;
