import express, { Router } from 'express';
import multer from 'multer';
import * as svc from '../../services/bomEngineering.js';

/**
 *   POST  /api/bom-engineering/boms                         create a standard BOM (DRAFT): blank, copyFrom, or from an upload preview
 *   PUT   /api/bom-engineering/boms/:id                     edit a DRAFT / REJECTED BOM
 *   POST  /api/bom-engineering/upload-preview               Excel → matched components (nothing saved)
 *   GET   /api/bom-engineering/work-orders/:id/bom          the WO's BOM against the standard, changes, pending proposal
 *   POST  /api/bom-engineering/work-orders/:id/bom          propose a WO BOM change { components:[{item, requiredQty}], reason, source }
 *   POST  /api/bom-engineering/changes/:id/decision         { approve: true|false, note }
 *   POST  /api/bom-engineering/work-orders/:id/promote      WO BOM → next DRAFT standard version { reason }
 *   GET   /api/bom-engineering/template                    blank Excel import format (?workOrder= | ?product=)
 *   GET   /api/bom-engineering/work-orders/:id/profit       revenue, planned and actual cost, profit — profit.read only
 *   GET   /api/bom-engineering/profit?status=OPEN|DONE|ALL  the same for every work order — profit.read only
 *   GET   /api/bom-engineering/profit/sales-orders/:id/costing  one order's cost by bucket, estimated vs actual,
 *                                                          its documents and missing data — profit.read only
 */
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 10 } }).single('file');
const aiBomUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1, fields: 10 } }).single('file');

export function createBomEngineeringRouter({ authenticate, requirePermission, service = svc }) {
  const r = Router();
  const json = express.json({ limit: '2mb' });
  const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  const send = (res, data, status = 200) => res.status(status).json({ data, meta: null, error: null });
  const can = (...p) => requirePermission(...p);
  r.use(authenticate);

  r.post('/boms', can('production.create', 'design.create'), json, run(async (req, res) => send(res, await service.createBom({ body: req.body, actor: req.user }), 201)));
  r.put('/boms/:id', can('production.create', 'design.update'), json, run(async (req, res) => send(res, await service.updateBom({ id: req.params.id, body: req.body, actor: req.user }))));
  r.post('/upload-preview', can('production.create', 'design.create', 'design.update'), run(async (req, res) => {
    await new Promise((ok, no) => upload(req, res, (e) => (e ? no(Object.assign(e, { status: 400, expose: true })) : ok())));
    if (!req.file) throw Object.assign(new Error('Attach the BOM workbook in the "file" field.'), { status: 400, expose: true });
    if (req.body?.inspectOnly === 'true') {
      const { inspectBomLayout } = await import('../../services/bomIngest.js');
      return send(res, await inspectBomLayout(req.file.buffer, req.body?.sheet));
    }
    let mapping;
    if (req.body?.mapping) {
      try { mapping = JSON.parse(req.body.mapping); }
      catch { throw Object.assign(new Error('Invalid column mapping.'), { status:400, expose:true }); }
    }
    send(res, await service.previewUpload({ buffer: req.file.buffer, filename: req.file.originalname, quantity: Number(req.body?.quantity) || 1, sheet: req.body?.sheet, mapping }));
  }));

  /* Free-format AI BOM import (any Excel, CSV, or PDF) -> auto-matches plant Item Master & merges duplicates. */
  r.post('/work-orders/:id/ai-bom-preview', can('production.create', 'design.create', 'design.update'), run(async (req, res) => {
    await new Promise((ok, no) => aiBomUpload(req, res, (e) => (e ? no(Object.assign(e, { status: 400, expose: true })) : ok())));
    if (!req.file) throw Object.assign(new Error('Attach a BOM file (Excel, CSV, or PDF) in the "file" field.'), { status: 400, expose: true });
    const { previewAiWoBom } = await import('../../services/aiWorkOrderBom.js');
    let sheets;
    if (req.body?.sheets) {
      try { sheets = JSON.parse(req.body.sheets); }
      catch { throw Object.assign(new Error('Invalid sheet selection.'), { status: 400, expose: true }); }
    }
    send(res, await previewAiWoBom({
      sheets,
      woId: req.params.id,
      buffer: req.file.buffer,
      filename: req.file.originalname,
      qtyMode: req.body?.qtyMode === 'TOTAL' ? 'TOTAL' : 'PER_UNIT',
      actor: req.user,
    }));
  }));

  /* One-step attach AI-matched BOM to WO and automatically sync OrderPackage. */
  r.post('/work-orders/:id/ai-bom-attach', can('production.create', 'design.create', 'design.update'), json, run(async (req, res) => {
    const { attachAiWoBom } = await import('../../services/aiWorkOrderBom.js');
    send(res, await attachAiWoBom({
      woId: req.params.id,
      components: req.body?.components,
      autoCreateMissing: req.body?.autoCreateMissing === true,
      filename: req.body?.filename,
      reason: req.body?.reason,
      actor: req.user,
    }), 201);
  }));

  r.get('/work-orders/:id/bom', can('production.read', 'design.read'), run(async (req, res) => send(res, await service.woBomView(req.params.id))));

  /* Excel round trip: export, edit, import through /upload-preview. */
  const xlsx = (res, { buffer, filename }) => {
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(buffer);
  };
  /* Blank import format with an Item codes reference sheet (?workOrder= or ?product= to label it). */
  r.get('/template', can('production.read', 'design.read'), run(async (req, res) => xlsx(res, await (await import('../../services/bomExcel.js')).formatTemplate({ productId: req.query.product, workOrderId: req.query.workOrder }))));
  r.get('/boms/:id/export', can('production.read', 'design.read'), run(async (req, res) => xlsx(res, await (await import('../../services/bomExcel.js')).exportBom(req.params.id))));
  r.get('/work-orders/:id/bom/export', can('production.read', 'design.read'), run(async (req, res) => xlsx(res, await (await import('../../services/bomExcel.js')).exportWorkOrderBom(req.params.id))));
  /* Production decides the material on a work order; approval of the change is unchanged. */
  r.post('/work-orders/:id/bom', can('production.create'), json, run(async (req, res) => send(res, await service.proposeWoBom({ woId: req.params.id, components: req.body?.components, reason: req.body?.reason, source: req.body?.source, actor: req.user }), 201)));
  r.post('/changes/:id/decision', can('production.approve', 'design.approve'), json, run(async (req, res) => send(res, await service.decideWoBom({ changeId: req.params.id, approve: req.body?.approve === true, note: req.body?.note, actor: req.user }))));
  r.post('/work-orders/:id/promote', can('production.create', 'design.create'), json, run(async (req, res) => send(res, await service.promoteToStandard({ woId: req.params.id, reason: req.body?.reason, actor: req.user }), 201)));

  r.get('/work-orders/:id/profit', can('profit.read'), run(async (req, res) => send(res, await service.woProfit(req.params.id))));
  r.get('/profit', can('profit.read'), run(async (req, res) => send(res, await service.profitReport(req.query))));
  /* Profit by sales order: the order's invoices against the cost of all its work orders. */
  r.get('/profit/sales-orders', can('profit.read'), run(async (req, res) => send(res, await (await import('../../services/soProfit.js')).soProfitReport(req.query))));
  r.get('/profit/sales-orders/:id', can('profit.read'), run(async (req, res) => send(res, await (await import('../../services/soProfit.js')).soProfit(req.params.id))));
  r.get('/profit/sales-orders/:id/costing', can('profit.read'), run(async (req, res) => send(res, await (await import('../../services/orderCosting.js')).orderCosting(req.params.id))));

  // eslint-disable-next-line no-unused-vars
  r.use((err, req, res, next) => {
    const status = Number(err.status || err.statusCode) || (/^(CastError|BSONError)$/.test(err.name) ? 400 : 500);
    if (status >= 500 && !err.expose) console.error('[bom-engineering]', req.method, req.originalUrl, err);
    res.status(status).json({ data: null, meta: null, error: { message: status < 500 || err.expose ? err.message : 'Something went wrong.', code: err.code || 'ERROR', ...(err.details ? { details: err.details } : {}) } });
  });
  return r;
}
export default createBomEngineeringRouter;
