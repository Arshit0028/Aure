import express, { Router } from 'express';
import mongoose from 'mongoose';
import { authenticate } from '../../middleware/auth.js';
import { guard } from '../../middleware/authz.js';
import { STAGES, PHASES, COMMERCIAL_CHECKLIST, TECHNICAL_CHECKLIST } from '../../services/o2c/stages.js';
import policy from '../../services/o2c/policy.js';
import life from '../../services/o2c/lifecycle.js';
import costing from '../../services/o2c/costing.js';
import { amendOrder } from '../../services/o2c/amend.js';
import quality from '../../services/o2c/quality.js';
import logistics from '../../services/o2c/logistics.js';
import finance from '../../services/o2c/finance.js';
import { deriveOrder, deriveMany } from '../../services/o2c/derive.js';
import { OrderLifecycle } from '../../models/orderLifecycle.js';
import { badRequest, notFound } from '../../utils/errors.js';

/**
 * Order-to-cash workflow — /api/o2c
 *
 *   GET  /process                                   the stage codes, phases and review checklists
 *   GET  /policy · PUT /policy                      gate switches (admin, with a reason)
 *   GET  /orders?stage=&department=&attention=&search=&limit=   the board: every open order and where it stands
 *   GET  /orders/:id                                the tracker: every stage, its evidence, the lifecycle record
 *
 *   Sales     POST /orders/:id/commercial-review    { checklist:[{key,result,remark}], remarks }      O2C-106/107
 *             POST /orders/:id/clarifications       { type, subject, question }                       O2C-108/203
 *             POST /orders/:id/clarifications/:cid/send      { via, note }                            O2C-108/203
 *             POST /orders/:id/clarifications/:cid/response  { response, documentId }                 O2C-108/204
 *             POST /orders/:id/clarifications/:cid/close     { note, withdraw }                        raiser's desk
 *             POST /orders/:id/design-handover      { note }                                          O2C-110
 *             POST /orders/:id/amend                { changes, reason, customerReference }            O2C-307
 *   Design    POST /orders/:id/design-handover/acknowledge
 *             POST /orders/:id/technical-review     { checklist, remarks }                            O2C-201/202
 *             POST /orders/:id/freeze               { note }                                          O2C-308
 *             POST /orders/:id/engineering/reopen   { reason }   design approver                       O2C-308
 *             POST /orders/:id/production-handover  { note }                                          O2C-309
 *   Costing   GET  /orders/:id/costing · POST /orders/:id/costing/submit { note, manualCosts }        O2C-301..303
 *   Mgmt      POST /orders/:id/costing/decision     { decision, note, nextStep }  approvals.approve   O2C-304..306
 *   Planning  POST /orders/:id/production-handover/acknowledge
 *             PUT  /orders/:id/plan                 { workOrders:[{workOrder, plannedStart, plannedEnd, sequence, workCenter, note}] }  O2C-401
 *   Quality   GET  /quality/stage-queue             stage inspections open, and operations done but not yet inspected   O2C-502
 *             POST /quality/stage-inspections       { workOrderId, operationSeq }                     O2C-502
 *             GET  /rework?status=OPEN|ALL|…&search=                                                  O2C-504
 *             GET  /rework/:rid
 *             POST /rework/:rid/start · /rework/:rid/complete { actionTaken, rootCause }   production  O2C-504
 *             POST /rework/:rid/cancel              { reason, disposition: SCRAP|USE_AS_IS }  quality approver
 *   Dispatch  POST /shipments/:sid/packing          { packages:[{packageNo, contents, weightKg, dimensions}], note }   O2C-505
 *             GET  /shipments/:sid/clearance · POST { checks:[{key, result, remark}], note }                       O2C-601
 *   Gate      GET  /gate/shipments                  challans waiting to leave (no prices)                           O2C-604
 *             POST /shipments/:sid/gate-out         { vehicleNumber, ewayBillNumber, ewayExemptReason, remarks }    O2C-603/604
 *   Finance   GET  /receivables?bucket=&due=true&search=&customer=   invoices to chase, with ageing                 O2C-703/705
 *             GET  /receivables/invoices/:iid       follow-up history and ageing
 *             POST /receivables/invoices/:iid/follow-ups   { kind, outcome, contactPerson, promisedDate, promisedAmount, nextFollowUpOn, remarks }  O2C-703
 *             POST /receivables/invoices/:iid/reminder     { email, to, letter, nextFollowUpOn }   accounts            O2C-705
 *   Close     GET  /orders/:id/closure · POST /orders/:id/close { note } · POST /orders/:id/short-close { reason } (sales approver)  O2C-707
 */

const READ = ['sales.read', 'design.read', 'production.read', 'costing.read', 'accounts.read', 'quality.read', 'dispatch.read', 'inventory.read', 'purchase.read', 'admin.read'];
const read = guard(...READ, { label: 'O2C read' });
const sales = guard('sales.update', { label: 'O2C sales step' });
const salesOrDesign = guard('sales.update', 'design.update', { label: 'O2C clarification' });
const design = guard('design.update', { label: 'O2C design step' });
const designApprover = guard('design.approve', 'approvals.approve', { label: 'O2C reopen engineering' });
/* Design does the costing: design.update brings costing.update (utils/permissions.js › IMPLIED). */
const costingDesk = guard('costing.update', { label: 'O2C costing submit' });
const management = guard('approvals.approve', { label: 'O2C management approval' });
const planner = guard('production.update', { label: 'O2C production planning' });
const admin = guard('admin.update', { label: 'O2C policy' });
const qualityRead = guard('quality.read', 'production.read', { label: 'O2C quality read' });
const qualityDesk = guard('quality.update', { label: 'O2C stage inspection' });
const qualityApprover = guard('quality.approve', { label: 'O2C rework disposition' });
const floor = guard('production.update', { label: 'O2C rework' });
const dispatchRead = guard('dispatch.read', 'sales.read', 'gate.read', 'accounts.read', { label: 'O2C dispatch read' });
const dispatchDesk = guard('dispatch.update', { label: 'O2C dispatch step' });
const gateDesk = guard('gate.update', 'dispatch.update', { label: 'O2C gate-out' });
const receivablesRead = guard('accounts.read', 'sales.read', { label: 'O2C receivables' });
const followUpDesk = guard('accounts.update', 'sales.update', { label: 'O2C payment follow-up' });
const reminderDesk = guard('accounts.update', { label: 'O2C payment reminder' });
const closer = guard('sales.update', { label: 'O2C close order' });
const shortCloser = guard('sales.approve', { label: 'O2C short-close order' });

const router = Router();
const json = express.json({ limit: '256kb' });
const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const send = (res, data, meta = null) => res.json({ data, meta, error: null });
const id = (req) => { if (!mongoose.isValidObjectId(req.params.id)) throw notFound('Sales order not found.'); return req.params.id; };
const can = (req) => (p) => Boolean(req.user?.permissionSet?.has(p));

/** The tracker, with the lifecycle record the actions work on. */
async function tracker(soId) {
  const out = await deriveOrder(soId);
  if (!out) throw notFound('Sales order not found.');
  const lc = await OrderLifecycle.findOne({ salesOrder: soId }).lean();
  const customer = out.order.customer ? await mongoose.model('Customer').findById(out.order.customer).select('name code').lean() : null;
  /* The order's PO and technical documents with their customer approval — what Design works from. */
  const documents = (await life.orderDocuments(soId).catch(() => [])).map((d) => ({
    _id: d._id, docType: d.docType, title: d.title, version: d.version || 1, reference: d.reference || null,
    file: { name: d.file?.name || 'document', mimeType: d.file?.mimeType || '', previewable: /^(application\/pdf|image\/)/.test(d.file?.mimeType || '') },
    url: `/api/business-documents/SalesOrder/${soId}/${d._id}/file`,
    approval: d.approval?.status ? { status: d.approval.status, remark: d.approval.remark || '', at: d.approval.at || null, byName: d.approval.byName || '' } : null,
  }));
  return { ...out, order: { ...out.order, customer: customer || out.order.customer }, lifecycle: lc, documents };
}
const thenTracker = (fn) => run(async (req, res) => { await fn(req); send(res, await tracker(id(req))); });

router.use(authenticate);

router.get('/process', read, run(async (req, res) => send(res, { phases: PHASES, stages: STAGES, commercialChecklist: COMMERCIAL_CHECKLIST, technicalChecklist: TECHNICAL_CHECKLIST })));
router.get('/policy', read, run(async (req, res) => send(res, await policy.getPolicy())));
router.put('/policy', admin, json, run(async (req, res) => send(res, await policy.setPolicy(req.body || {}, req.user))));

router.get('/orders', read, run(async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 60, 1), 200);
  const q = { deletedAt: null };
  if (req.query.include !== 'closed') q.status = { $nin: ['CANCELLED', 'CLOSED'] };
  if (req.query.search) {
    const rx = new RegExp(String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    q.$or = [{ number: rx }, { customerPoNumber: rx }];
  }
  const sos = await mongoose.model('SalesOrder').find(q).sort({ date: -1, createdAt: -1 }).limit(limit).select('_id').lean();
  let rows = await deriveMany(sos.map((s) => s._id));
  const custIds = [...new Set(rows.map((r) => String(r.order.customer)).filter(Boolean))];
  const customers = new Map((await mongoose.model('Customer').find({ _id: { $in: custIds } }).select('name code').lean()).map((c) => [String(c._id), c]));
  rows = rows.map((r) => ({ ...r, order: { ...r.order, customer: customers.get(String(r.order.customer)) || null }, stages: undefined }));
  if (req.query.stage) rows = rows.filter((r) => r.current.code === req.query.stage || r.current.code.startsWith(`${req.query.stage}`));
  if (req.query.department) {
    /* Costing became the design department's job: an old "Costing" filter (bookmark) means Design. */
    const dep = String(req.query.department).toLowerCase() === 'costing' ? 'design' : String(req.query.department).toLowerCase();
    rows = rows.filter((r) => String(r.current.department).toLowerCase().includes(dep));
  }
  if (req.query.attention === 'true') rows = rows.filter((r) => r.attention.length);
  const counts = {};
  for (const r of rows) counts[r.current.code] = (counts[r.current.code] || 0) + 1;
  send(res, rows, { count: rows.length, byStage: counts });
}));

router.get('/orders/:id', read, run(async (req, res) => send(res, await tracker(id(req)))));

/* Sales */
router.post('/orders/:id/commercial-review', sales, json, thenTracker((req) => life.commercialReview({ soId: id(req), checklist: req.body?.checklist, remarks: req.body?.remarks, actor: req.user })));
router.post('/orders/:id/clarifications', salesOrDesign, json, thenTracker((req) => life.raiseClarification({ soId: id(req), type: req.body?.type, subject: req.body?.subject, question: req.body?.question, actor: req.user, can: can(req) })));
router.post('/orders/:id/clarifications/:cid/send', sales, json, thenTracker((req) => life.sendClarification({ soId: id(req), clarificationId: req.params.cid, via: req.body?.via, note: req.body?.note, actor: req.user })));
router.post('/orders/:id/clarifications/:cid/response', sales, json, thenTracker((req) => life.recordClarificationResponse({ soId: id(req), clarificationId: req.params.cid, response: req.body?.response, documentId: req.body?.documentId, actor: req.user })));
router.post('/orders/:id/clarifications/:cid/close', salesOrDesign, json, thenTracker((req) => life.closeClarification({ soId: id(req), clarificationId: req.params.cid, note: req.body?.note, withdraw: req.body?.withdraw === true, actor: req.user, can: can(req) })));
router.post('/orders/:id/design-handover', sales, json, thenTracker((req) => life.handOverToDesign({ soId: id(req), note: req.body?.note, actor: req.user })));
router.post('/orders/:id/amend', sales, json, run(async (req, res) => {
  if (!req.body || typeof req.body.changes !== 'object') throw badRequest('Send the changes to make: { changes: { lines:[{lineId, quantity, rate, discountPercent}], deliveryDate, paymentTerms, … }, reason }.');
  await amendOrder({ soId: id(req), changes: req.body.changes, reason: req.body.reason, customerReference: req.body.customerReference, actor: req.user });
  send(res, await tracker(id(req)));
}));

/* Design */
router.post('/orders/:id/design-handover/acknowledge', design, json, thenTracker((req) => life.acknowledgeDesignHandover({ soId: id(req), note: req.body?.note, actor: req.user })));
router.post('/orders/:id/technical-review', design, json, thenTracker((req) => life.technicalReview({ soId: id(req), checklist: req.body?.checklist, remarks: req.body?.remarks, actor: req.user })));
router.post('/orders/:id/freeze', design, json, thenTracker((req) => life.freezeEngineering({ soId: id(req), note: req.body?.note, actor: req.user })));
router.post('/orders/:id/engineering/reopen', designApprover, json, thenTracker((req) => life.reopenEngineering({ soId: id(req), reason: req.body?.reason, actor: req.user })));
router.post('/orders/:id/production-handover', design, json, thenTracker((req) => life.handOverToProduction({ soId: id(req), note: req.body?.note, actor: req.user })));

/* Costing and management */
router.get('/orders/:id/costing', read, run(async (req, res) => send(res, await costing.preview(id(req)))));
router.post('/orders/:id/costing/submit', costingDesk, json, run(async (req, res) => send(res, await costing.submit({ soId: id(req), note: req.body?.note, manualCosts: req.body?.manualCosts, actor: req.user }))));
router.post('/orders/:id/costing/decision', management, json, run(async (req, res) => send(res, await costing.decide({ soId: id(req), decision: req.body?.decision, note: req.body?.note, nextStep: req.body?.nextStep, actor: req.user }))));

/* Production */
router.post('/orders/:id/production-handover/acknowledge', planner, json, thenTracker((req) => life.acknowledgeProductionHandover({ soId: id(req), note: req.body?.note, actor: req.user })));
router.put('/orders/:id/plan', planner, json, thenTracker((req) => life.planProduction({ soId: id(req), workOrders: req.body?.workOrders, note: req.body?.note, actor: req.user })));

/* Stage inspection and rework */
router.get('/quality/stage-queue', qualityRead, run(async (req, res) => send(res, await quality.stageQueue({ limit: Math.min(Number(req.query.limit) || 100, 300) }))));
router.post('/quality/stage-inspections', qualityDesk, json, run(async (req, res) => {
  const out = await quality.openStageInspection({ workOrderId: req.body?.workOrderId, operationSeq: req.body?.operationSeq, actor: req.user });
  res.status(out.created ? 201 : 200);
  send(res, { _id: out.inspection._id, number: out.inspection.number, created: out.created, alreadyPassed: Boolean(out.alreadyPassed) });
}));
router.get('/rework', qualityRead, run(async (req, res) => {
  const rows = await quality.reworkList({ status: req.query.status || 'OPEN', search: req.query.search, limit: req.query.limit });
  send(res, rows, { count: rows.length });
}));
const rid = (req) => { if (!mongoose.isValidObjectId(req.params.rid)) throw notFound('Rework order not found.'); return req.params.rid; };
router.get('/rework/:rid', qualityRead, run(async (req, res) => {
  const rw = await mongoose.model('ReworkOrder').findById(rid(req)).populate('item', 'sku name').lean();
  if (!rw) throw notFound('Rework order not found.');
  send(res, rw);
}));
router.post('/rework/:rid/start', floor, json, run(async (req, res) => send(res, await quality.startRework({ id: rid(req), actor: req.user }))));
router.post('/rework/:rid/complete', floor, json, run(async (req, res) => send(res, await quality.completeRework({ id: rid(req), actionTaken: req.body?.actionTaken, rootCause: req.body?.rootCause, actor: req.user }))));
router.post('/rework/:rid/cancel', qualityApprover, json, run(async (req, res) => send(res, await quality.cancelRework({ id: rid(req), reason: req.body?.reason, disposition: req.body?.disposition, actor: req.user }))));

/* Packing, clearance, gate-out */
const sid = (req) => { if (!mongoose.isValidObjectId(req.params.sid)) throw notFound('Shipment not found.'); return req.params.sid; };
router.post('/shipments/:sid/packing', dispatchDesk, json, run(async (req, res) => send(res, await logistics.recordPacking({ shipmentId: sid(req), packages: req.body?.packages, note: req.body?.note, actor: req.user }))));
router.get('/shipments/:sid/clearance', dispatchRead, run(async (req, res) => send(res, await logistics.clearanceView(sid(req)))));
router.post('/shipments/:sid/clearance', dispatchDesk, json, run(async (req, res) => send(res, await logistics.clearShipment({ shipmentId: sid(req), checks: req.body?.checks, note: req.body?.note, actor: req.user }))));
router.get('/gate/shipments', guard('gate.read', 'dispatch.read', { label: 'O2C gate read' }), run(async (req, res) => {
  const rows = await logistics.gateQueue({ limit: req.query.limit });
  send(res, rows, { count: rows.length });
}));
router.post('/shipments/:sid/gate-out', gateDesk, json, run(async (req, res) => send(res, await logistics.gateOut({ shipmentId: sid(req), vehicleNumber: req.body?.vehicleNumber, ewayBillNumber: req.body?.ewayBillNumber, ewayExemptReason: req.body?.ewayExemptReason, remarks: req.body?.remarks, actor: req.user }))));

/* Receivables follow-up and closure */
const iid = (req) => { if (!mongoose.isValidObjectId(req.params.iid)) throw notFound('Invoice not found.'); return req.params.iid; };
router.get('/receivables', receivablesRead, run(async (req, res) => {
  const out = await finance.followUpQueue({ bucket: req.query.bucket, customer: req.query.customer, search: req.query.search, due: req.query.due, limit: req.query.limit });
  send(res, out.rows, { count: out.rows.length, totals: out.totals, buckets: out.buckets, outstanding: out.outstanding, dueToday: out.dueToday });
}));
router.get('/receivables/invoices/:iid', receivablesRead, run(async (req, res) => send(res, await finance.invoiceFollowUps(iid(req)))));
router.post('/receivables/invoices/:iid/follow-ups', followUpDesk, json, run(async (req, res) => { res.status(201); send(res, await finance.recordFollowUp({ invoiceId: iid(req), body: req.body || {}, actor: req.user })); }));
router.post('/receivables/invoices/:iid/reminder', reminderDesk, json, run(async (req, res) => { res.status(201); send(res, await finance.sendReminder({ invoiceId: iid(req), body: req.body || {}, actor: req.user })); }));
router.get('/orders/:id/closure', read, run(async (req, res) => send(res, await finance.closureView(id(req)))));
router.post('/orders/:id/close', closer, json, run(async (req, res) => { await finance.closeOrder({ soId: id(req), mode: 'CLOSE', reason: req.body?.note, actor: req.user, can: can(req) }); send(res, await tracker(id(req))); }));
router.post('/orders/:id/short-close', shortCloser, json, run(async (req, res) => { await finance.closeOrder({ soId: id(req), mode: 'SHORT_CLOSE', reason: req.body?.reason, actor: req.user, can: can(req) }); send(res, await tracker(id(req))); }));

export default router;
