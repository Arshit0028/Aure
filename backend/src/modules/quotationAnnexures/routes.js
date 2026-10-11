import { Router } from 'express';
import multer from 'multer';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, ok, created } from '../../utils/http.js';
import ann from '../../services/quotationAnnexures.js';
import { ANNEXURE_MAX_BYTES } from '../../models/quotationAnnexure.js';

/**
 * /api/sales/quotations/:id/annexures — PDF / Excel files printed into the
 * quotation as annexures D, E, …
 *
 * Mounted in app.js before the sales v2 router, which owns /api/sales/*.
 */
const router = Router({ mergeParams: true });
const READ = ['sales.read'];
const WRITE = ['sales.update', 'sales.create'];

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: ANNEXURE_MAX_BYTES, files: 1 } }).single('file');
const receive = (req, res) => new Promise((resolve, reject) => {
  upload(req, res, (err) => {
    if (!err) return resolve();
    err.status = 400;
    if (err.code === 'LIMIT_FILE_SIZE') err.message = 'Annexures are limited to 15 MB.';
    reject(err);
  });
});

router.get('/', authenticate, requirePermission(...READ),
  asyncHandler(async (req, res) => ok(res, await ann.listAnnexures(req.params.id))));

router.post('/', authenticate, requirePermission(...WRITE), asyncHandler(async (req, res) => {
  await receive(req, res);
  created(res, await ann.addAnnexure(req.params.id, { file: req.file, title: req.body?.title }, req.user));
}));

router.patch('/:annexureId', authenticate, requirePermission(...WRITE),
  asyncHandler(async (req, res) => ok(res, await ann.updateAnnexure(req.params.id, req.params.annexureId, req.body || {}, req.user))));

router.delete('/:annexureId', authenticate, requirePermission(...WRITE),
  asyncHandler(async (req, res) => ok(res, await ann.removeAnnexure(req.params.id, req.params.annexureId, req.user))));

/* The attached file itself, for checking what was attached. */
router.get('/:annexureId/file', authenticate, requirePermission(...READ), asyncHandler(async (req, res) => {
  const a = await ann.readAnnexureFile(req.params.id, req.params.annexureId);
  const data = Buffer.isBuffer(a.data) ? a.data : Buffer.from(a.data.buffer || a.data);
  res.setHeader('Content-Type', a.kind === 'pdf' ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Length', data.length);
  res.setHeader('Content-Disposition', `attachment; filename="${String(a.fileName).replace(/"/g, '')}"`);
  res.end(data);
}));

export default router;
