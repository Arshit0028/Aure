import express, { Router } from 'express';
import * as mrp from '../../services/mrp.js';
import * as dispatch from '../../services/dispatchFlow.js';

/**
 *   GET  /api/mrp/plan?plant=                 full material plan with pegging
 *   GET  /api/dispatch/checklist               the dispatch checks
 *   POST /api/dispatch/work-orders/:id         dispatch (and close) a released work order
 *   GET  /api/dispatch/work-orders/:id         its shipment, if dispatched
 *   GET  /api/print/shipments/:id              dispatch note PDF
 *   GET  /api/print/gate-passes/:id            RGP / NRGP PDF
 *   GET  /api/print/requisitions/:id           purchase requisition (PR)
 *   GET  /api/print/work-orders/:id            work order
 *   GET  /api/print/grns/:id                   goods receipt note
 *   GET  /api/print/vendor-bills/:id           vendor bill
 *   GET  /api/print/store-requisitions/:id     store material requisition
 */
export function installOperations(app, { authenticate, requirePermission }) {
  const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  const send = (res, data, status = 200) => res.status(status).json({ data, meta: null, error: null });
  const pdf = (res, { buffer, filename }, inline = true) => {
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${filename}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(buffer);
  };
  const err = (tag) => (e, req, res, next) => { // eslint-disable-line no-unused-vars
    const status = Number(e.status || e.statusCode) || 500;
    if (status >= 500 && !e.expose) console.error(`[${tag}]`, req.originalUrl, e);
    res.status(status).json({ data: null, meta: null, error: { message: status < 500 || e.expose ? e.message : 'Something went wrong.', code: e.code || 'ERROR', ...(e.details ? { details: e.details } : {}) } });
  };

  const m = Router();
  m.use(authenticate);
  m.get('/plan', requirePermission('production.read', 'purchase.read'), run(async (req, res) => send(res, await mrp.plan(req.query))));
  m.use(err('mrp'));
  app.use('/api/mrp', m);

  const d = Router();
  d.use(authenticate);
  d.get('/checklist', requirePermission('production.read', 'dispatch.read'), (req, res) => send(res, dispatch.DEFAULT_CHECKLIST));
  d.get('/work-orders/:id', requirePermission('production.read', 'dispatch.read'), run(async (req, res) => send(res, await dispatch.shipmentFor(req.params.id))));
  d.post('/work-orders/:id', requirePermission('dispatch.create', 'dispatch.update', 'production.approve'), express.json({ limit: '64kb' }),
    run(async (req, res) => send(res, await dispatch.dispatchWorkOrder({ workOrderId: req.params.id, body: req.body || {}, actor: req.user }), 201)));
  d.use(err('dispatch'));
  app.use('/api/dispatch', d);

  const p = Router();
  p.use(authenticate);
  p.get('/shipments/:id', requirePermission('dispatch.read', 'production.read', 'sales.read'), run(async (req, res) => pdf(res, await (await import('../../services/pdf/storeDocuments.js')).renderDispatchNotePdf(req.params.id), req.query.download !== '1')));
  p.get('/gate-passes/:id', requirePermission('inventory.read'), run(async (req, res) => pdf(res, await (await import('../../services/pdf/storeDocuments.js')).renderGatePassPdf(req.params.id), req.query.download !== '1')));
  /* Internal documents in the quotation's layout (pdf/internalDocuments.js). */
  const internal = (type, ...perms) => [requirePermission(...perms), run(async (req, res) => pdf(res, await (await import('../../services/pdf/internalDocuments.js')).renderInternal(type, req.params.id), req.query.download !== '1'))];
  p.get('/requisitions/:id', ...internal('MaterialRequest', 'purchase.read', 'inventory.read'));
  p.get('/work-orders/:id', ...internal('WorkOrder', 'production.read', 'inventory.read'));
  p.get('/grns/:id', ...internal('Grn', 'purchase.read', 'inventory.read'));
  p.get('/vendor-bills/:id', ...internal('VendorBill', 'purchase.read', 'accounts.read'));
  p.get('/store-requisitions/:id', ...internal('StoreRequisition', 'inventory.read', 'production.read'));
  p.use(err('print'));
  app.use('/api/print', p);
}
export default installOperations;
