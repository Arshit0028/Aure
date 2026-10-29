import { Router } from 'express';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { verifyPdf } from '../../services/pdf/protect.js';

/**
 * /api/document-verify — is this PDF exactly what the ERP issued?
 *
 *   POST /   multipart: file (PDF, ≤ 25 MB), issueId? (the "Verify ID" printed in the footer)
 *
 * Public on purpose: the supplier holding a PO or the customer holding a quotation can check it
 * without an account. Only the file's SHA-256 is compared with the register of issued documents —
 * nothing in the upload is parsed, opened or stored. The answer names the document type, number and
 * issue date only (never who issued it or any amount). 20 checks a minute per address.
 */
const router = Router();
const limiter = rateLimit({
  windowMs: 60 * 1000,
  limit: Number(process.env.VERIFY_RATE_LIMIT) || 20,
  keyGenerator: (req) => `verify:${req.ip}`,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { data: null, meta: null, error: { code: 'RATE_LIMIT', message: 'Too many checks from this network — try again in a minute.' } },
});
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024, files: 1, fields: 3 } }).single('file');

router.post('/', limiter, (req, res, next) => upload(req, res, (err) => {
  if (err) return res.status(400).json({ data: null, meta: null, error: { code: 'BAD_FILE', message: err.code === 'LIMIT_FILE_SIZE' ? 'That file is larger than 25 MB.' : 'Send one PDF file.' } });
  return next();
}), async (req, res, next) => {
  try {
    const file = req.file;
    if (!file?.buffer?.length) return res.status(400).json({ data: null, meta: null, error: { code: 'NO_FILE', message: 'Choose the PDF to check.' } });
    if (file.buffer.subarray(0, 5).toString('latin1') !== '%PDF-') return res.status(400).json({ data: null, meta: null, error: { code: 'NOT_PDF', message: 'That is not a PDF file.' } });
    const out = await verifyPdf(file.buffer, { issueId: req.body?.issueId });
    return res.json({ data: out, meta: null, error: null });
  } catch (err) { return next(err); }
});

export default router;
