import express, { Router } from 'express';
import multer from 'multer';
import mongoose from 'mongoose';
import { authenticate } from '../../middleware/auth.js';
import { guard } from '../../middleware/authz.js';
import cmp from '../../services/comparisons/comparisons.js';
import { badRequest, notFound } from '../../utils/errors.js';

/**
 * Purchase › Comparison sheets (/api/procurement/comparisons).
 *
 *   GET  /                          list (?status=DRAFT|SUBMITTED|AWARDED|CANCELLED|ALL&q=)
 *   GET  /reference                 suppliers, units, GST rates, material groups and item types to choose from
 *   POST /import/preview            multipart `file` — what the workbook holds, matched to the masters
 *   POST /import                    multipart `file` + `payload` (the preview as edited) — creates
 *                                   the new suppliers and items and one comparison per sheet
 *   GET  /:id · PUT /:id            read · edit (draft only)
 *   POST /:id/vendors/:key/supplier · /:id/lines/:lineId/item     create a missing supplier / item
 *   PATCH /:id/lines/:lineId/item-details {hsnSac, tax}           complete an imported item's HSN / GST
 *   POST /:id/approve-suppliers     approve every quoting supplier for its items (comparisons imported before round 66)
 *   POST /:id/award {vendor, reason} · /:id/decision {decision, note} · /:id/purchase-order · /:id/cancel
 *   GET  /:id/source                the original workbook
 */

const json = express.json({ limit: '2mb' });
const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const send = (res, data, meta = null) => res.json({ data, meta, error: null });
const id = (req) => { if (!mongoose.isValidObjectId(req.params.id)) throw notFound('Comparison not found.'); return req.params.id; };
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1 } });
const workbook = (req, res, next) => upload.single('file')(req, res, (err) => {
  if (err) return next(badRequest(err.code === 'LIMIT_FILE_SIZE' ? 'That workbook is larger than 15 MB.' : err.message));
  if (!req.file?.buffer?.length) return next(badRequest('Attach the comparison workbook as `file`.'));
  if (!/\.(xlsx|xlsm|xls)$/i.test(req.file.originalname || '')) return next(badRequest(`"${req.file.originalname}" is not an Excel workbook. Save it as .xlsx and try again.`));
  return next();
});

export const comparisonsRouter = Router();
{
  const r = comparisonsRouter;
  const read = guard('purchase.read', { label: 'Comparison sheets read' });
  const write = guard('purchase.create', 'purchase.update', { label: 'Comparison sheets' });
  const approve = guard('purchase.approve', { label: 'Comparison award approval' });
  r.use(authenticate);
  r.get('/', read, run(async (req, res) => {
    const out = await cmp.listComparisons({ status: req.query.status, q: req.query.q || req.query.search, limit: req.query.limit });
    send(res, out.rows, { counts: out.counts, count: out.rows.length });
  }));
  r.get('/reference', read, run(async (req, res) => send(res, await cmp.reference())));
  r.post('/import/preview', write, workbook, run(async (req, res) => send(res, await cmp.previewImport({ buffer: req.file.buffer, fileName: req.file.originalname }))));
  r.post('/import', write, workbook, run(async (req, res) => {
    let payload;
    try { payload = JSON.parse(req.body?.payload || '{}'); } catch { throw badRequest('The import choices could not be read — reload the preview and try again.'); }
    res.status(201);
    send(res, await cmp.commitImport({ buffer: req.file.buffer, fileName: req.file.originalname, payload, actor: req.user }));
  }));
  r.get('/:id', read, run(async (req, res) => send(res, await cmp.getComparison({ id: id(req), actor: req.user }))));
  r.get('/:id/source', read, run(async (req, res) => {
    const f = await cmp.sourceFile({ id: id(req) });
    res.setHeader('Content-Type', f.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${String(f.name).replace(/[^\w.\- ]+/g, '_')}"`);
    res.end(f.buffer);
  }));
  r.put('/:id', write, json, run(async (req, res) => send(res, await cmp.updateComparison({ id: id(req), body: req.body || {}, actor: req.user }))));
  r.post('/:id/vendors/:key/supplier', write, json, run(async (req, res) => send(res, await cmp.createSupplierFor({ id: id(req), key: req.params.key, body: req.body || {}, actor: req.user }))));
  r.post('/:id/lines/:lineId/item', write, json, run(async (req, res) => send(res, await cmp.createItemFor({ id: id(req), lineId: req.params.lineId, body: req.body || {}, actor: req.user }))));
  r.patch('/:id/lines/:lineId/item-details', write, json, run(async (req, res) => send(res, await cmp.completeItemDetails({ id: id(req), lineId: req.params.lineId, body: req.body || {}, actor: req.user }))));
  r.post('/:id/check-hsn', write, json, run(async (req, res) => send(res, await cmp.checkComparisonHsn({ id: id(req), actor: req.user }))));
  r.post('/:id/approve-suppliers', write, json, run(async (req, res) => send(res, await cmp.approveSuppliers({ id: id(req), actor: req.user }))));
  r.post('/:id/award', write, json, run(async (req, res) => send(res, await cmp.submitAward({ id: id(req), vendor: req.body?.vendor, confirmedIncluded: req.body?.confirmedIncluded, reason: req.body?.reason, termsTemplate: req.body?.termsTemplate, termsVersion: req.body?.termsVersion, actor: req.user }))));
  r.post('/:id/decision', approve, json, run(async (req, res) => send(res, await cmp.decideAward({ id: id(req), decision: req.body?.decision, note: req.body?.note, actor: req.user }))));
  r.post('/:id/purchase-order', guard('purchase.create', { label: 'Purchase order from a comparison' }), json, run(async (req, res) => {
    const out = await cmp.raisePurchaseOrder({ id: id(req), body: req.body || {}, actor: req.user });
    res.status(out.created ? 201 : 200);
    send(res, out);
  }));
  r.post('/:id/cancel', write, json, run(async (req, res) => send(res, await cmp.cancelComparison({ id: id(req), reason: req.body?.reason, actor: req.user }))));
}

export default comparisonsRouter;

