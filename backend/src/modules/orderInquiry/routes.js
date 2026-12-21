import express, { Router } from 'express';
import mongoose from 'mongoose';
import { authenticate } from '../../middleware/auth.js';
import { guard } from '../../middleware/authz.js';
import inq from '../../services/orderInquiry.js';
import dw from '../../services/designWork.js';
import { designRegister, workbench } from '../../services/designWorkbench.js';
import { workspaceShopfloors } from '../../services/shopfloors.js';
import { documentExchangeRouter } from '../documentExchange/routes.js';
import { notFound, forbidden } from '../../utils/errors.js';
import { hasSalesPermission } from '../../config/salesPermissions.js';

/**
 * Order inquiries and the design workbench.
 *
 *   Sales   /api/sales/inquiries                     list · create
 *           /api/sales/inquiries/:id                 read · update
 *           /api/sales/inquiries/:id/send-to-design  · /customer-decision · /convert · /close
 *           /api/sales/inquiries/:id/lines/:lineId/bom   a line's BOM: components and quantities, no rates
 *           /api/sales/inquiries/:id/direct-forward  management: straight to Production (reason kept)
 *   Design  /api/design/inquiries                    the design desk's inquiries
 *           /api/design/inquiries/:id/assign · /start · /lines/:lineId · /costing · /send-for-approval · /waive
 *           /api/design/workbench?view=head|me       the Design Head's and the engineer's desks
 *           /api/design/engineers?kind=inquiry|order&id=   who may be assigned, with their load
 *
 * The rules (who may act, the claim on conversion, the customer's approval, redaction of cost) are in
 * services/orderInquiry.js and services/designWork.js.
 */

const json = express.json({ limit: '256kb' });
const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const send = (res, data, meta = null) => res.json({ data, meta, error: null });
const id = (req) => { if (!mongoose.isValidObjectId(req.params.id)) throw notFound('Order inquiry not found.'); return req.params.id; };
const view = (req) => inq.getInquiry({ id: id(req), actor: req.user });
const thenView = (fn) => run(async (req, res) => { await fn(req); send(res, await view(req)); });

export const salesInquiries = Router();
{
  const r = salesInquiries;
  const read = guard('sales.read', { label: 'Order inquiry read' });
  const write = guard('sales.create', 'sales.update', { label: 'Order inquiry' });
  const management = guard('approvals.approve', 'admin.update', { label: 'Forward an inquiry to Production' });
  r.use(authenticate);
  r.get('/', read, run(async (req, res) => {
    const out = await inq.listInquiries({ tab: req.query.tab || 'OPEN', mine: req.query.mine, q: req.query.q || req.query.search, actor: req.user, limit: req.query.limit });
    send(res, out.rows, { counts: out.counts, tabs: out.tabs, count: out.rows.length, productLines: (await workspaceShopfloors()).map(({ key, label }) => ({ key, label })) });
  }));
  r.post('/', write, json, run(async (req, res) => { const doc = await inq.createInquiry({ body: req.body || {}, actor: req.user }); res.status(201); send(res, await inq.getInquiry({ id: doc._id, actor: req.user })); }));
  r.get('/coordination', read, run(async (req, res) => { const out = await inq.coordinationQueue({ actor: req.user }); send(res, out.rows, { truncated: out.truncated }); }));
  r.get('/by-lead/:leadId',read,run(async(req,res)=>send(res,await inq.inquiriesForLead({leadId:req.params.leadId,actor:req.user}))));
  r.get('/:id', read, run(async (req, res) => send(res, await view(req))));
  r.post('/:id/quotation', write, json, run(async (req, res) => {
    if (!hasSalesPermission(req.user, 'sales.quotation.create')) throw forbidden('Quotation creation permission is required.');
    const out = await inq.createInquiryQuotation({ id: id(req), actor: req.user });
    res.status(out.created ? 201 : 200); send(res, out);
  }));
  r.post('/:id/costing-decision', write, json, thenView((req) => inq.recordCostingDecision({ id: id(req), decision: req.body?.decision, note: req.body?.note, actor: req.user })));
  r.post('/:id/document-requests', write, json, thenView((req) => inq.requestDocument({ id: id(req), body: req.body || {}, actor: req.user })));
  r.post('/:id/document-requests/:requestId', write, json, thenView((req) => { if (!['ACCEPT', 'REVISE'].includes(req.body?.action)) throw notFound('Document review action not found.'); return inq.actOnDocumentRequest({ id: id(req), requestId: req.params.requestId, body: req.body, actor: req.user }); }));
  r.put('/:id', write, json, thenView((req) => inq.updateInquiry({ id: id(req), body: req.body || {}, actor: req.user })));
  r.post('/:id/send-to-design', write, json, thenView((req) => inq.sendToDesign({ id: id(req), note: req.body?.note, actor: req.user })));
  r.post('/:id/customer-decision', write, json, thenView((req) => dw.customerDecision({ kind: 'inquiry', id: id(req), decision: req.body?.decision, comments: req.body?.comments, documentId: req.body?.documentId, actor: req.user })));
  r.post('/:id/convert', write, json, run(async (req, res) => {
    const out = await inq.convertToOrder({ id: id(req), body: req.body || {}, actor: req.user });
    res.status(out.created ? 201 : 200);
    send(res, out);
  }));
  r.post('/:id/close', write, json, thenView((req) => inq.closeInquiry({ id: id(req), mode: req.body?.mode, reason: req.body?.reason, actor: req.user })));
  r.get('/:id/lines/:lineId/bom', read, run(async (req, res) => send(res, await inq.bomLines({ id: id(req), lineId: req.params.lineId }))));
  r.post('/:id/direct-forward', management, json, run(async (req, res) => {
    const out = await inq.directForwardInquiry({ id: id(req), body: req.body || {}, reason: req.body?.reason, actor: req.user });
    res.status(out.created ? 201 : 200);
    send(res, out);
  }));
}

export const designInquiries = Router();
{
  const r = designInquiries;
  const read = guard('design.read', { label: 'Design inquiries read' });
  const design = guard('design.update', { label: 'Design work on an inquiry' });
  const head = guard('design.approve', 'approvals.approve', 'admin.update', { label: 'Design Head' });
  r.use(authenticate);
  r.get('/', read, run(async (req, res) => {
    const out = await inq.designInquiries({ tab: req.query.tab || undefined, q: req.query.q || req.query.search, engineer: req.query.engineer, actor: req.user });
    send(res, out.rows, { counts: out.counts, tabs: out.tabs, scope: out.scope, count: out.rows.length });
  }));
  r.get('/:id', read, run(async (req, res) => { await dw.assertCanSee({ kind: 'inquiry', id: id(req), actor: req.user }); send(res, await view(req)); }));
  r.post('/:id/assign', (req,res,next)=>dw.canAssignDesign(req.user)?next():head(req,res,next), json, thenView((req) => dw.assign({ kind: 'inquiry', id: id(req), engineerId: req.body?.engineer, dueDate: req.body?.dueDate, note: req.body?.note, actor: req.user })));
  r.post('/:id/document-requests/:requestId', design, json, thenView((req) => inq.actOnDocumentRequest({ id: id(req), requestId: req.params.requestId, body: { ...req.body, action: 'SUBMIT' }, actor: req.user })));
  r.post('/:id/start', design, json, thenView((req) => dw.start({ kind: 'inquiry', id: id(req), actor: req.user })));
  r.get('/:id/lines/:lineId/boms', read, run(async (req, res) => send(res, await inq.bomChoices({ id: id(req), lineId: req.params.lineId }))));
  r.put('/:id/lines/:lineId', design, json, thenView((req) => inq.setLineDesign({ id: id(req), lineId: req.params.lineId, body: req.body || {}, actor: req.user })));
  r.post('/:id/costing', design, json, run(async (req, res) => {
    const out = await inq.requestCosting({ id: id(req), lineIds: req.body?.lineIds, note: req.body?.note, actor: req.user });
    send(res, await view(req), { requested: out.requested, alreadyCosting: out.alreadyCosting });
  }));
  r.post('/:id/send-for-approval', design, json, thenView((req) => dw.sendForApproval({ kind: 'inquiry', id: id(req), documentIds: req.body?.documentIds, note: req.body?.note, actor: req.user })));
  r.post('/:id/waive', head, json, thenView((req) => dw.waiveApproval({ kind: 'inquiry', id: id(req), reason: req.body?.reason, actor: req.user })));
}

export const designBench = Router();
{
  const r = designBench;
  const read = guard('design.read', { label: 'Design workbench' });
  const head = guard('design.approve', 'approvals.approve', 'admin.update', { label: 'Design Head' });
  /* Shares /api/design with the design module's router: authenticate per route, not for the prefix. */
  r.get('/sales-orders', authenticate, read, run(async (req, res) => {
    send(res, await designRegister(req.user, req.query));
  }));
  r.get('/workbench', authenticate, read, run(async (req, res) => {
    const { seeOf } = await import('../orderFlow/routes.js');
    send(res, await workbench({ user: req.user, view: req.query.view === 'head' ? 'head' : 'me', see: seeOf(req) }));
  }));
  r.get('/engineers', authenticate, (req,res,next)=>dw.canAssignDesign(req.user)?next():head(req,res,next), run(async (req, res) => {
    const kind = req.query.kind === 'order' ? 'order' : 'inquiry';
    if (!mongoose.isValidObjectId(String(req.query.id || ''))) throw notFound('Say which record: ?kind=inquiry|order&id=…');
    send(res, await dw.engineersFor({ kind, id: req.query.id }));
  }));
}

export function installOrderInquiry(app) {
  app.use('/api/document-exchange', documentExchangeRouter);
  app.use('/api/sales/inquiries', salesInquiries);
  app.use('/api/design/inquiries', designInquiries);
  app.use('/api/design', designBench);
}

export default { installOrderInquiry, salesInquiries, designInquiries, designBench };

