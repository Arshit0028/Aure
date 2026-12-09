import express, { Router } from 'express';
import * as mrp from '../../services/mrp.js';
import * as dispatch from '../../services/dispatchFlow.js';

/**
 *   GET  /api/mrp/plan?plant=                 full material plan with pegging
 *   GET  /api/dispatch/checklist               the dispatch checks
 *   POST /api/dispatch/work-orders/:id         dispatch (and close) a released work order
 *   GET  /api/dispatch/work-orders/:id         its shipment, if dispatched
 *   GET  /api/dispatch/desk/orders             sales orders with something left to dispatch (?ready=true&q=)
 *   GET  /api/dispatch/desk/orders/:id         per line: ordered, produced, QC-approved, released, dispatched, planned, available, remaining
 *   POST /api/dispatch/desk/orders/:id/shipments   plan a (partial) shipment {lines:[{salesOrderLine,quantity}], requestKey, transport…}
 *   GET  /api/dispatch/desk/shipments          list (?status=&q=&salesOrder=)
 *   GET|PATCH /api/dispatch/desk/shipments/:id view (with audit history) | edit a plan
 *   POST /api/dispatch/desk/shipments/:id/{submit,post,tracking,documents,deliver,cancel}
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
  /* Every printed document leaves locked and registered (services/pdf/protect.js). */
  const pdf = async (res, { buffer, filename, number }, inline = true, req = null, kind = null) => {
    const { protectPdf } = await import('../../services/pdf/protect.js');
    const out = await protectPdf(buffer, { kind, number: number || String(filename || '').replace(/\.pdf$/i, ''), actor: req?.user });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${filename}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(out);
  };
  const err = (tag) => (e, req, res, next) => { // eslint-disable-line no-unused-vars
    const status = Number(e.status || e.statusCode) || (/^(CastError|BSONError)$/.test(e.name) ? 400 : 500);
    if (status >= 500 && !e.expose) console.error(`[${tag}]`, req.originalUrl, e);
    res.status(status).json({ data: null, meta: null, error: { message: status < 500 || e.expose ? e.message : `Something went wrong while handling ${req.method} ${req.baseUrl}${req.path}. Quote reference ${req.id || 'in the server log'} to support.`, code: e.code || 'ERROR', ...(e.details ? { details: e.details } : {}), ...(status >= 500 && req.id ? { requestId: req.id } : {}) } });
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

  /* Dispatch desk — sales-order dispatch, partial and repeated (services/soDispatch.js). */
  const desk = (fn) => run(async (req, res) => send(res, await fn(req), req.method === 'POST' ? 201 : 200));
  const READ = requirePermission('dispatch.read', 'sales.read', 'production.read');
  const WRITE = requirePermission('dispatch.create', 'dispatch.update');
  const json = express.json({ limit: '64kb' });
  const sod = () => import('../../services/soDispatch.js');
  d.get('/desk/orders', READ, desk(async (req) => (await sod()).eligibleOrders({ q: req.query.q, readyOnly: req.query.ready, limit: req.query.limit })));
  d.get('/desk/orders/:id', READ, desk(async (req) => (await sod()).orderPosition(req.params.id)));
  d.post('/desk/orders/:id/shipments', WRITE, json, desk(async (req) => (await sod()).planShipment({ salesOrder: req.params.id, body: req.body || {}, actor: req.user })));
  d.get('/desk/shipments', READ, desk(async (req) => (await sod()).listShipments(req.query)));
  /* Round 109: where each shipment is, the record of every step, reminders (services/shipmentProcess.js). */
  const proc = () => import('../../services/shipmentProcess.js');
  d.get('/desk/reminder-settings', READ, desk(async () => (await proc()).reminderSettingsView()));
  d.put('/desk/reminder-settings', requirePermission('dispatch.approve', 'admin.update'), json,
    run(async (req, res) => send(res, await (await proc()).saveReminderSettings({ value: req.body?.settings || {}, reason: req.body?.reason, actor: req.user }))));
  d.get('/desk/shipments/:id/process', requirePermission('dispatch.read', 'sales.read', 'production.read', 'accounts.read'), desk(async (req) => (await proc()).processView(req.params.id)));
  d.post('/desk/shipments/:id/remind', requirePermission('dispatch.update', 'dispatch.approve', 'admin.update'),
    run(async (req, res) => send(res, await (await proc()).sendStepReminders({ shipmentId: req.params.id, force: true, actor: req.user }))));
  d.get('/desk/shipments/:id', READ, desk(async (req) => (await sod()).shipmentView(req.params.id)));
  d.patch('/desk/shipments/:id', WRITE, json, desk(async (req) => (await sod()).updatePlan({ id: req.params.id, body: req.body || {}, actor: req.user })));
  d.post('/desk/shipments/:id/submit', WRITE, desk(async (req) => (await sod()).submitShipment({ id: req.params.id, actor: req.user })));
  d.post('/desk/shipments/:id/post', WRITE, json, desk(async (req) => (await sod()).postShipment({ id: req.params.id, body: req.body || {}, actor: req.user })));
  d.post('/desk/shipments/:id/tracking', WRITE, json, desk(async (req) => (await sod()).addTracking({ id: req.params.id, body: req.body || {}, actor: req.user })));
  d.post('/desk/shipments/:id/documents', WRITE, json, desk(async (req) => (await sod()).addDocuments({ id: req.params.id, body: req.body || {}, actor: req.user })));
  d.post('/desk/shipments/:id/deliver', WRITE, json, desk(async (req) => (await sod()).confirmDelivery({ id: req.params.id, body: req.body || {}, actor: req.user })));
  /* Round 122 — mail the customer that the goods left (`dispatched`, challan + invoice PDF) or arrived
     (`delivered`), from the sender's own Gmail (services/mail/documentMail.js). GET drafts; POST sends. */
  const SHIP_MAIL = { dispatched: 'SHIPMENT_DISPATCHED', delivered: 'SHIPMENT_DELIVERED' };
  const shipMailKind = (req) => {
    const k = SHIP_MAIL[req.params.kind];
    if (!k) throw Object.assign(new Error('There is no such mail for a shipment.'), { status: 404, expose: true });
    return k;
  };
  const dmail = async () => (await import('../../services/mail/documentMail.js')).default;
  const MAILER = requirePermission('dispatch.create', 'dispatch.update', 'sales.update');
  d.get('/desk/shipments/:id/mail/:kind', MAILER, desk(async (req) => (await dmail()).composeShipment(shipMailKind(req), req.params.id, req.user)));
  d.post('/desk/shipments/:id/mail/:kind', MAILER, json, run(async (req, res) => send(res, await (await dmail()).sendShipment({ kind: shipMailKind(req), id: req.params.id, body: req.body || {}, actor: req.user }))));
  d.post('/desk/shipments/:id/cancel', WRITE, json, desk(async (req) => (await sod()).cancelShipment({ id: req.params.id, body: req.body || {}, actor: req.user })));
  d.use(err('dispatch'));
  app.use('/api/dispatch', d);

  const p = Router();
  p.use(authenticate);
  p.get('/shipments/:id', requirePermission('dispatch.read', 'production.read', 'sales.read'), run(async (req, res) => pdf(res, await (await import('../../services/pdf/storeDocuments.js')).renderDispatchNotePdf(req.params.id), req.query.download !== '1', req, 'DELIVERY_CHALLAN')));
  p.get('/gate-passes/:id', requirePermission('inventory.read', 'accounts.read'), run(async (req, res) => pdf(res, await (await import('../../services/pdf/storeDocuments.js')).renderGatePassPdf(req.params.id), req.query.download !== '1', req, 'GATE_PASS')));
  /* Finance delivery challans (services/deliveryChallans.js); ?copies=1 prints the original only. */
  p.get('/delivery-challans/:id', requirePermission('accounts.read', 'dispatch.read', 'inventory.read', 'sales.read'), run(async (req, res) => pdf(res, await (await import('../../services/pdf/storeDocuments.js')).renderDeliveryChallanPdf(req.params.id, { copies: req.query.copies }), req.query.download !== '1', req, 'DELIVERY_CHALLAN')));
  /* Internal documents in the quotation's layout (pdf/internalDocuments.js). */
  const KIND = { MaterialRequest: 'REQUISITION', WorkOrder: 'WORK_ORDER', Grn: 'GRN', VendorBill: 'VENDOR_BILL', StoreRequisition: 'STORE_REQUISITION', MroIssue: 'MRO_ISSUE' };
  const internal = (type, ...perms) => [requirePermission(...perms), run(async (req, res) => pdf(res, await (await import('../../services/pdf/internalDocuments.js')).renderInternal(type, req.params.id), req.query.download !== '1', req, KIND[type] || type))];
  p.get('/requisitions/:id', ...internal('MaterialRequest', 'purchase.read', 'inventory.read'));
  p.get('/work-orders/:id', ...internal('WorkOrder', 'production.read', 'inventory.read'));
  p.get('/grns/:id', ...internal('Grn', 'purchase.read', 'inventory.read'));
  p.get('/vendor-bills/:id', ...internal('VendorBill', 'purchase.read', 'accounts.read'));
  p.get('/store-requisitions/:id', ...internal('StoreRequisition', 'inventory.read', 'production.read'));
  p.get('/mro-issues/:id', ...internal('MroIssue', 'inventory.read', 'maintenance.read'));
  p.use(err('print'));
  app.use('/api/print', p);
}
export default installOperations;
