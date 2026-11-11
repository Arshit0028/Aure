import { Router } from 'express';
import { Job } from '../../../models/salesJobWorkflow.js';
import { SalesOrder } from '../../../models/index.js';
import { can, asyncRoute, ok, created } from './guards.js';
import { scopeQuery } from '../../../config/salesPermissions.js';
import { conflict, notFound } from '../../../utils/errors.js';
import { audit } from '../../../services/salesAudit.js';
import { createJobForSalesOrder, getJob, attachEngineering, planMaterials, issueMaterial, createShortfallPR, syncJobFromStock, releaseProduction, syncJobFromWorkOrders } from '../../../services/salesJobWorkflow.js';
import { guard } from '../../../middleware/authz.js';

const router = Router();

router.get('/jobs', can('sales.order.view'), asyncRoute(async (req, res) => {
  const filter = { ...scopeQuery(req.user, 'owner') };
  if (req.query.status) filter.status = req.query.status;
  if (req.query.salesOrder) filter.salesOrder = req.query.salesOrder;
  const rows = await Job.find(filter).sort({ createdAt: -1 }).limit(Math.min(Number(req.query.limit) || 100, 500))
    .populate('salesOrder', 'number status').populate('customer', 'code name').lean();
  ok(res, rows);
}));

router.get('/jobs/:id', can('sales.order.view'), asyncRoute(async (req, res) => {
  const access = await Job.findOne({ _id: req.params.id, ...scopeQuery(req.user, 'owner') }).select('_id').lean();
  if (!access) throw notFound('Job not found');
  ok(res, await getJob(req.params.id));
}));

router.post('/orders/:orderId/create-job', can('sales.order.convert'), asyncRoute(async (req, res) => {
  const order = await SalesOrder.findById(req.params.orderId);
  if (!order) throw notFound('Sales order not found');
  if (order.status !== 'APPROVED' && !order.confirmedAt) throw conflict('Only an approved/confirmed sales order can create a job.');
  const out = await createJobForSalesOrder({ order, actor: req.user });
  await audit({ action: 'CREATE_JOB', entityType: 'SalesOrder', entityId: order._id, entityNumber: order.number, actor: req.user, message: `Job ${out.job.number}` });
  created(res, out.job, { created: out.created });
}));

/* The BOM half of the gate is production's; without a BOM in the request the old guard applies. */
const productionOnly = guard('production.update', 'production.create', { label: 'job BOM attach' });
const attachesBom = (body = {}) => Boolean(body.bomId) || (Array.isArray(body.bomAttachments) && body.bomAttachments.length > 0);
router.patch('/jobs/:id/engineering', (req, res, next) => (attachesBom(req.body)
  ? productionOnly(req, res, next)
  : can('production.update', 'design.update')(req, res, next)), asyncRoute(async (req, res) => {
  const job = await Job.findOne({ _id: req.params.id, ...scopeQuery(req.user, 'owner') });
  if (!job) throw notFound('Job not found');
  const out = await attachEngineering({ job, lineId: req.body.lineId, bomId: req.body.bomId, bomAttachments: req.body.bomAttachments, designPackageId: req.body.designPackageId, designRevisionId: req.body.designRevisionId, designAttachments: req.body.designAttachments, actor: req.user });
  ok(res, out);
}));

/* Material planning and issue are the store's; Sales does not act on Production or Store directly. */
router.post('/jobs/:id/material-plan', can('inventory.update'), asyncRoute(async (req, res) => {
  const job = await Job.findOne({ _id: req.params.id, ...scopeQuery(req.user, 'owner') });
  if (!job) throw notFound('Job not found');
  ok(res, await planMaterials({ job, actor: req.user }));
}));

router.post('/jobs/:id/material-issue', can('inventory.post'), asyncRoute(async (req, res) => {
  const job = await Job.findOne({ _id: req.params.id, ...scopeQuery(req.user, 'owner') });
  if (!job) throw notFound('Job not found');
  ok(res, await issueMaterial({ job, requirementId: req.body.requirementId, lines: req.body.lines, actor: req.user }));
}));

router.post('/jobs/:id/create-pr', can('purchase.create', 'inventory.update'), asyncRoute(async (req, res) => {
  const job = await Job.findOne({ _id: req.params.id, ...scopeQuery(req.user, 'owner') });
  if (!job) throw notFound('Job not found');
  created(res, await createShortfallPR({ job, requirementId: req.body.requirementId, actor: req.user }));
}));

router.post('/jobs/:id/sync-material', can('inventory.read', 'purchase.read'), asyncRoute(async (req, res) => ok(res, await syncJobFromStock(req.params.id, req.user))));

router.post('/jobs/:id/release-production', can('production.post', 'production.update'), asyncRoute(async (req, res) => {
  const job = await Job.findOne({ _id: req.params.id, ...scopeQuery(req.user, 'owner') });
  if (!job) throw notFound('Job not found');
  ok(res, await releaseProduction({ job, actor: req.user }));
}));

router.post('/jobs/:id/sync-production', can('production.read', 'sales.order.view'), asyncRoute(async (req, res) => ok(res, await syncJobFromWorkOrders(req.params.id, req.user))));

export default router;
