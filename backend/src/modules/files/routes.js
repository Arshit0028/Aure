import { Router } from 'express';
import express from 'express';
import path from 'node:path';
import { FileAsset } from '../../models/index.js';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { upload } from '../../middleware/upload.js';
import { asyncHandler, ok, created, parseQuery, paginate } from '../../utils/http.js';
import { badRequest, notFound, forbidden } from '../../utils/errors.js';
import { uploadFile, destroyFile, signedUploadParams, readFileAsset, LOCAL_UPLOAD_DIR } from '../../services/fileService.js';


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
export const localFiles = express.static(LOCAL_UPLOAD_DIR, { index: false, dotfiles: 'deny', setHeaders: hardenStoredFile });
router.use('/local', localFiles);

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

/*
 * `files.read` is in every role's base grant and file records are not plant
 * scoped, so an unfiltered list was every uploaded file in the company — vendor
 * bills, drawings, HR paperwork — to every login. Screens always list one
 * record's files (entityType + entityId); everyone else needs admin.read.
 */
router.get('/', requirePermission('files.read'), asyncHandler(async (req, res) => {
  const scoped = typeof req.query.entityType === 'string' && req.query.entityType
    && typeof req.query.entityId === 'string' && req.query.entityId;
  if (!scoped && !req.user.permissionSet?.has('admin.read')) {
    throw badRequest('List the files of one record: pass entityType and entityId.');
  }
  const q = parseQuery(req, { searchable: ['originalName', 'notes'], allowed: ['category', 'entityType', 'entityId', 'uploadedBy'] });
  const result = await paginate(FileAsset, q, [{ path: 'uploadedBy', select: 'name' }]);
  ok(res, result.data, result.meta);
}));

router.get('/signature', requirePermission('files.create'), asyncHandler(async (req, res) =>
  ok(res, signedUploadParams({ category: req.query.category }))));

/*
 * Authenticated proxy download/preview for stored FileAssets (design drawings, PDFs, CAD, etc.).
 * Ensures proper Content-Type (e.g. application/pdf), real filename extension, and automatic
 * server-signed Cloudinary fallback when public raw/PDF delivery is blocked.
 */
const INLINE_SAFE_MIME = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif']);
router.get('/:id/download', requirePermission('files.read', 'design.read', 'production.read'), asyncHandler(async (req, res) => {
  const { buffer, mimeType, filename } = await readFileAsset(req.params.id);
  const wantInline = req.query.inline === '1' || req.query.inline === 'true';
  const disposition = wantInline && INLINE_SAFE_MIME.has(mimeType) ? 'inline' : 'attachment';
  const asciiName = filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  res.setHeader('Content-Type', mimeType);
  res.setHeader('Content-Length', String(buffer.length));
  res.setHeader('Content-Disposition', `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  if (disposition === 'inline') {
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; object-src 'self'");
  }
  res.send(buffer);
}));

router.get('/:id', requirePermission('files.read'), asyncHandler(async (req, res) => {
  const asset = await FileAsset.findById(req.params.id).populate('uploadedBy', 'name').lean();
  if (!asset) throw notFound('File not found');
  ok(res, asset);
}));

router.patch('/:id/link', requirePermission('files.create'), asyncHandler(async (req, res) => {
  const asset = await FileAsset.findById(req.params.id);
  if (!asset) throw notFound('File not found');
  /* Re-filing someone else's upload onto another record is how a document gets planted on a PO. */
  if (String(asset.uploadedBy || '') !== String(req.user._id) && !req.user.permissionSet?.has('admin.update')) {
    throw forbidden('Only the person who uploaded this file, or an administrator, can move it to another record.');
  }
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
