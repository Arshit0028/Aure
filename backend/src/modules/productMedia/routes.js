import { Router } from 'express';
import multer from 'multer';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, ok, created } from '../../utils/http.js';
import media from '../../services/productMedia.js';
import {MEDIA_SLOTS} from '../../models/productMedia.js';

/**
 * Product media.
 *
 *   /api/masters/products/:id/media           GET list · POST /:slot upload
 *   /api/masters/products/:id/media/:assetId  DELETE remove · POST …/primary
 *   /api/media/product/:blobId                the file itself (for <img> and links)
 */

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } }).single('file');
const receive = (req, res) => new Promise((resolve, reject) => {
  upload(req, res, (err) => {
    if (!err) return resolve();
    err.status = 400;
    if (err.code === 'LIMIT_FILE_SIZE') err.message = 'That file is over 10 MB.';
    reject(err);
  });
});

export const productMediaRouter = Router({ mergeParams: true });

productMediaRouter.get('/', authenticate, requirePermission('inventory.read', 'sales.read'),
  asyncHandler(async (req, res) => {const all=await media.listMedia(req.params.id);ok(res,Object.fromEntries(Object.entries(all).filter(([slot])=>!MEDIA_SLOTS[slot]?.private)));}));

productMediaRouter.post('/:slot', authenticate, requirePermission('inventory.update'),
  asyncHandler(async (req, res) => {
    await receive(req, res);
    created(res, await media.uploadMedia(req.params.id, req.params.slot, req.file, req.user));
  }));

productMediaRouter.post('/:assetId/primary', authenticate, requirePermission('inventory.update'),
  asyncHandler(async (req, res) => ok(res, await media.setPrimaryImage(req.params.id, req.params.assetId, req.user))));

productMediaRouter.delete('/:assetId', authenticate, requirePermission('inventory.update'),
  asyncHandler(async (req, res) => ok(res, await media.removeMedia(req.params.id, req.params.assetId, req.user))));

export const mediaFileRouter = Router();

// authz:exempt — catalogue images and product documents, read by <img> tags and
// PDF renderers that cannot send a bearer token. Addressed by unguessable id.
mediaFileRouter.get('/product/:blobId', asyncHandler(async (req, res) => {
  const blob = await media.readBlob(req.params.blobId);
  if (!blob || MEDIA_SLOTS[blob.slot]?.private) return res.status(404).end();
  const etag = `"${blob.sha256}"`;
  if (req.headers['if-none-match'] === etag) return res.status(304).end();
  const data = Buffer.isBuffer(blob.data) ? blob.data : Buffer.from(blob.data.buffer || blob.data);
  const safeName = String(blob.fileName).replace(/"/g, '');
  res.setHeader('Content-Type', blob.mimeType);
  res.setHeader('Content-Length', data.length);
  res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${safeName}"`);
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(data);
}));

export default { productMediaRouter, mediaFileRouter };
