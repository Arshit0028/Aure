import { books } from './books.js';
import express, { Router } from 'express';
import multer from 'multer';
import * as svc from '../../services/costingRequests.js';
import { normalizeSheet, computeSheet } from '../../services/costSheet/engine.js';
import { readCostWorkbook } from '../../services/costSheet/importWorkbook.js';
import desk from '../../services/costSheet/desk.js';

/**
 * Costing & pricing — /api/costing
 *
 *   GET  /requests?status=OPEN|DONE|CLOSED|ALL&mine=1&product=&customer=&q=
 *   POST /requests                          sales: { product | productName, quantity, customer, requiredBy, targetPrice, priority, notes }
 *   GET  /requests/:id                      with every quotation / order line that used it
 *   POST /requests/:id/take                 costing desk takes it
 *   POST /requests/:id/versions             { basis: BOM|MANUAL, heads:[{key, amount}], markupPct, minimumPrice, validUntil, notes }
 *   POST /requests/:id/send                 { applyToProduct } — approve the version and send it to sales
 *   POST /requests/:id/reject               { reason }
 *   POST /requests/:id/revise               sales: { reason }
 *   POST /requests/:id/cancel               sales: { reason }
 *   POST /requests/:id/comments             { text }
 *   GET  /offers?product=&customer=         costed prices a quotation line can use
 *   GET  /products/:id/price-summary        what the product is quoted and sold at
 *
 * Cost sheets (round 67 — the costing workbook's panel sheets and Summary), costing desk only:
 *   POST /sheet/compute                     { sheet, pricing } → the sheet's figures (the screen computes the same live)
 *   POST /sheet/import                      multipart `file`: a costing workbook → its panels as cost sheets, with the reconciliation
 *   GET  /sheet-sources?q=                  earlier cost sheets to start from
 *   GET  /requests/:id/sheet?version=       one version's cost sheet
 *   GET  /inquiries?tab=OPEN|DONE|ALL&q=    order inquiries with lines on the desk
 *   GET  /inquiries/:id/summary             an inquiry's lines at their costing — the workbook's Summary
 */

export function createCostingRouter({ authenticate, requirePermission, service = svc }) {
  const r = Router();
  const json = express.json({ limit: '128kb' });
  /* A cost sheet of a large panel runs to a few hundred lines. */
  const sheetJson = express.json({ limit: '2mb' });
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1 } });
  const workbook = (req, res, next) => upload.single('file')(req, res, (err) => {
    const fail = (m) => next(Object.assign(new Error(m), { status: 400, expose: true, code: 'BAD_WORKBOOK' }));
    if (err) return fail(err.code === 'LIMIT_FILE_SIZE' ? 'That workbook is larger than 15 MB.' : err.message);
    if (!req.file?.buffer?.length) return fail('Attach the costing workbook as `file`.');
    if (!/\.(xlsx|xlsm|xls)$/i.test(req.file.originalname || '')) return fail(`"${req.file.originalname}" is not an Excel workbook. Save it as .xlsx and try again.`);
    return next();
  });
  const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  const send = (res, data, status = 200) => res.status(status).json({ data, meta: null, error: null });
  const can = (...p) => requirePermission(...p);
  r.use(authenticate);
  r.use('/pricing', books(can));

  /* Sales sees the recommended and floor price; cost, markup and margin are for
     the costing desk and, for margins, admin and finance (profit.read). */
  const held = (req, p) => Boolean(req.user?.permissionSet?.has?.(p));
  const seesCost = (req) => held(req, 'costing.update') || held(req, 'costing.approve') || held(req, 'profit.read');
  const redactRequest = (req, d) => (seesCost(req) || !d ? d : {
    ...d,
    versions: (d.versions || []).filter((v) => v.sent).map(({ heads, unitCost, markupPct, confidenceNote, sheet, sheetSummary, sheetSource, ...v }) => v),
    sent: d.sent ? { ...d.sent, unitCost: undefined } : d.sent,
    /* The desk's "Costing saved" line spells out the cost; Sales keeps the line, not the figures. */
    ...(d.history ? { history: d.history.map((h) => (h.action === 'COSTED_DRAFT' ? { ...h, text: null } : h)) } : {}),
  });

  r.get('/requests', can('costing.read'), run(async (req, res) => send(res, (await service.listRequests({ ...req.query, actor: req.user })).map((d) => redactRequest(req, d)))));
  r.post('/requests', can('costing.create'), json, run(async (req, res) => send(res, await service.createRequest({ body: req.body, actor: req.user }), 201)));
  r.get('/requests/:id', can('costing.read'), run(async (req, res) => send(res, redactRequest(req, await service.getRequest(req.params.id)))));
  r.post('/requests/:id/take', can('costing.update'), run(async (req, res) => send(res, await service.takeRequest({ id: req.params.id, actor: req.user }))));
  r.post('/requests/:id/versions', can('costing.update'), sheetJson, run(async (req, res) => send(res, await service.saveVersion({ id: req.params.id, body: req.body, actor: req.user }))));
  r.post('/requests/:id/send', can('costing.approve'), json, run(async (req, res) => send(res, await service.sendToSales({ id: req.params.id, applyToProduct: req.body?.applyToProduct === true, actor: req.user }))));
  r.post('/requests/:id/reject', can('costing.update'), json, run(async (req, res) => send(res, await service.rejectRequest({ id: req.params.id, reason: req.body?.reason, actor: req.user }))));
  r.post('/requests/:id/revise', can('costing.create'), json, run(async (req, res) => send(res, await service.requestRevision({ id: req.params.id, reason: req.body?.reason, actor: req.user }))));
  r.post('/requests/:id/cancel', can('costing.create'), json, run(async (req, res) => send(res, await service.cancelRequest({ id: req.params.id, reason: req.body?.reason, actor: req.user }))));
  r.post('/requests/:id/comments', can('costing.read'), json, run(async (req, res) => send(res, await service.addComment({ id: req.params.id, text: req.body?.text, actor: req.user }))));
  /* Cost sheets: the desk, and those who may see cost (the same set the redaction above uses). */
  const desk_ = (req, res, next) => (seesCost(req) ? next() : next(Object.assign(new Error('Cost sheets are for the costing desk.'), { status: 403, expose: true, code: 'FORBIDDEN' })));
  r.post('/sheet/compute', desk_, sheetJson, run(async (req, res) => {
    let sheet;
    try { sheet = normalizeSheet(req.body?.sheet || {}); } catch (e) { throw Object.assign(e, { status: 400, expose: true }); }
    send(res, { sheet, result: computeSheet(sheet, req.body?.pricing || {}) });
  }));
  r.post('/sheet/import', can('costing.update'), workbook, run(async (req, res) => send(res, readCostWorkbook(req.file.buffer, req.file.originalname))));
  r.get('/sheet-sources', desk_, run(async (req, res) => send(res, await desk.sheetSources({ q: req.query.q }))));
  r.get('/requests/:id/sheet', desk_, run(async (req, res) => send(res, await desk.sheetOf({ id: req.params.id, version: req.query.version }))));
  r.get('/inquiries', desk_, run(async (req, res) => send(res, await desk.inquiriesToCost({ tab: req.query.tab || 'OPEN', q: req.query.q }))));
  r.get('/inquiries/:id/summary', desk_, run(async (req, res) => send(res, await desk.inquirySummary(req.params.id))));
  r.get('/offers', can('sales.read', 'costing.read'), run(async (req, res) => send(res, await service.offersFor(req.query))));
  r.get('/products/:id/price-summary', can('sales.read', 'costing.read', 'inventory.read'), run(async (req, res) => {
    const s = await service.priceSummary(req.params.id);
    if (!held(req, 'profit.read')) { s.marginOnOrdersPct = undefined; s.product = { ...s.product, standardCost: undefined }; if (s.latestCosting && !seesCost(req)) s.latestCosting = { ...s.latestCosting, unitCost: undefined }; }
    send(res, s);
  }));

  // eslint-disable-next-line no-unused-vars
  r.use((err, req, res, next) => {
    const status = Number(err.status || err.statusCode) || (/^(CastError|BSONError)$/.test(err.name) ? 400 : 500);
    if (status >= 500 && !err.expose) console.error('[costing]', req.method, req.originalUrl, err);
    res.status(status).json({ data: null, meta: null, error: { message: status < 500 || err.expose ? err.message : 'Something went wrong.', code: err.code || 'ERROR' } });
  });
  return r;
}
export default createCostingRouter;
