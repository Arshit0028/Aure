import { Router } from 'express';
import mongoose from 'mongoose';
import leads from './leads.routes.js';
import followups from './followups.routes.js';
import quotations from './quotations.routes.js';
import proforma from './proforma.routes.js';
import orders from './orders.routes.js';
import handoffs from './handoffs.routes.js';
import attachments from './attachments.routes.js';
import dashboard from './dashboard.routes.js';
import portal from './portal.routes.js';
import jobWorkflow from './jobWorkflow.routes.js';
import { CompanyProfile, TermsTemplate } from '../../../models/salesCrm.js';
import { SALES_PERMISSIONS, SALES_ROLE_PRESETS } from '../../../config/salesPermissions.js';
import { can, asyncRoute, ok, HttpError } from './guards.js';
import terms from '../../../services/salesTerms.js';

/**
 * Mounts the sales v2 API.
 *
 * Two routers come out of this file because they have different auth needs:
 *   publicRouter — tracking pixels and the customer decision page, mounted before auth
 *   default      — everything else, mounted behind the existing authenticate middleware
 */

export const publicRouter = portal;

/* ------------------------------------------------------------------ *
 * Body sanitiser
 * ------------------------------------------------------------------ */

/**
 * Turns empty strings into absent fields for anything typed as an ObjectId or a date.
 *
 * Browsers submit `""` from an untouched select or date input, and Mongoose answers with
 * `Cast to ObjectId failed for value ""` — an error that names the field but not the cause.
 * An empty reference means "not set", so it is dropped once here rather than guarded against
 * in forty handlers.
 *
 * Defined in this file rather than imported so the router has no dependency on anything but
 * itself for this: the sanitiser is used in exactly one place, and a shared helper with a
 * single consumer is a file to keep in sync for no benefit.
 */
const OMIT_WHEN_EMPTY = new Set([
  'lead', 'customer', 'owner', 'item', 'uom', 'warehouse', 'termsTemplate', 'bankAccount',
  'quotation', 'rootQuotation', 'proformaInvoice', 'salesOrder', 'customerResponse',
  'department', 'plant', 'contact', 'assignedTo', 'approver', 'role', 'emailLog',
  'revisionOf', 'supersededBy', 'invoice', 'workOrder', 'reservation',
  'date', 'validUntil', 'deliveryDate', 'customerPoDate', 'poDate', 'paidAt',
  'nextFollowUpAt', 'scheduledAt', 'completedAt', 'requiredBy', 'expectedDeliveryDate'
]);

function scrub(value) {
  if (Array.isArray(value)) return value.map(scrub);
  if (!value || typeof value !== 'object' || value instanceof Date) return value;

  const out = {};
  for (const [key, v] of Object.entries(value)) {
    if (OMIT_WHEN_EMPTY.has(key) && (v === '' || v === null)) continue;
    out[key] = scrub(v);
  }
  return out;
}

const sanitizeBody = (req, res, next) => {
  if (req.body && typeof req.body === 'object') req.body = scrub(req.body);
  next();
};

const router = Router();

// Runs before every sales route: empty references and dates are dropped, not cast.
router.use(sanitizeBody);

router.use('/leads', leads);
router.use('/followups', followups);
router.use('/quotations', quotations);
router.use('/proforma', proforma);
router.use('/orders', orders);
router.use('/handoffs', handoffs);
router.use('/', jobWorkflow);
router.use('/attachments', attachments);
router.use('/', dashboard);

/* ------------------------------ Configuration ----------------------------- */

router.get('/config/company-profile', can('sales.template.view'), asyncRoute(async (req, res) => {
  ok(res, await CompanyProfile.findOne({}).lean());
}));

/* The order-confirmation policy is a control, not a letterhead setting: its own route, admin only, logged. */
router.get('/config/order-policy', can('sales.order.view'), asyncRoute(async (req, res) => {
  ok(res, await (await import('../../../services/orderPolicy.js')).getOrderPolicy());
}));
router.put('/config/order-policy', asyncRoute(async (req, res) => {
  const held = req.user?.permissionSet;
  const { hasSalesPermission } = await import('../../../config/salesPermissions.js');
  if (!(held?.has?.('admin.update') || hasSalesPermission(req.user, 'sales.admin'))) {
    throw Object.assign(new Error('Only an administrator or the sales admin can change the order confirmation policy.'), { status: 403, statusCode: 403, expose: true, code: 'FORBIDDEN' });
  }
  ok(res, await (await import('../../../services/orderPolicy.js')).setOrderPolicy(req.body || {}, req.user));
}));

router.put('/config/company-profile', can('sales.template.edit'), asyncRoute(async (req, res) => {
  // eslint-disable-next-line no-unused-vars
  const { _id, key, createdBy, createdAt, updatedAt, __v, orderPolicy, ...changes } = req.body || {};
  const profile = await CompanyProfile.findOneAndUpdate(
    { key: 'DEFAULT' },
    { $set: { ...changes, updatedBy: req.user._id } },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );
  ok(res, profile);
}));

router.get('/config/terms-templates', can('sales.template.view'), asyncRoute(async (req, res) => {
  ok(res, await TermsTemplate.find({ isActive: { $ne: false } }).sort('name').lean());
}));

/*
 * Approval state is owned by /approve and versioning by /revise. A plain write
 * that could set `status: "APPROVED"`, or rewrite an approved template in place,
 * skipped the sign-off this lifecycle exists for.
 */
const TEMPLATE_LIFECYCLE = ['_id', 'status', 'approvedBy', 'approvedAt', 'version', 'supersedes', 'isDefault', 'createdBy', 'createdAt', 'updatedAt', '__v'];
const templateChanges = (body = {}) => Object.fromEntries(Object.entries(body).filter(([k]) => !TEMPLATE_LIFECYCLE.includes(k)));

router.post('/config/terms-templates', can('sales.template.edit'), asyncRoute(async (req, res) => {
  const doc = await TermsTemplate.create({ ...templateChanges(req.body), createdBy: req.user._id });
  res.status(201).json({ success: true, data: doc });
}));

router.put('/config/terms-templates/:id', can('sales.template.edit'), asyncRoute(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new HttpError(404, 'That terms template does not exist.');
  const current = await TermsTemplate.findById(req.params.id).select('status code version').lean();
  if (!current) throw new HttpError(404, 'That terms template does not exist.');
  if (current.status === 'APPROVED') {
    throw new HttpError(409, `${current.code || 'This template'} v${current.version || 1} is approved and cannot be edited directly — revise it instead.`);
  }
  ok(res, await TermsTemplate.findByIdAndUpdate(req.params.id, { $set: templateChanges(req.body) }, { new: true, runValidators: true }));
}));

/* ------------------------- Terms template lifecycle ------------------------ */

/*
 * An approved template is never edited in place. Documents issued under it
 * claim it said something, and editing rewrites that claim — so a change is a
 * new version carrying its own approval, and every quotation keeps the frozen
 * copy it went out with.
 */
router.post('/config/terms-templates/:id/revise', can('sales.template.edit'), asyncRoute(async (req, res) => {
  const next = await terms.reviseTemplate({
    id: req.params.id,
    changes: req.body.changes || {},
    changeReason: req.body.changeReason,
    actor: req.user
  });
  res.status(201).json({ success: true, data: next });
}));

router.post('/config/terms-templates/:id/approve', can('sales.template.approve', 'sales.admin'), asyncRoute(async (req, res) => {
  ok(res, await terms.approveTemplate({
    id: req.params.id,
    makeDefault: req.body.makeDefault !== false,
    actor: req.user
  }));
}));

/** Which template would apply to a given customer, before anything is issued. */
router.get('/config/terms-templates/resolve', can('sales.template.view'), asyncRoute(async (req, res) => {
  ok(res, await terms.resolveTemplate({
    customer: req.query.customer,
    documentType: req.query.documentType || 'Quotation'
  }));
}));

/** The permission matrix, so the admin screen renders from the source of truth. */
router.get('/config/permissions', can('sales.template.view'), asyncRoute(async (req, res) => {
  ok(res, { permissions: SALES_PERMISSIONS, rolePresets: SALES_ROLE_PRESETS });
}));

/* --------------------------- Approval policy CRUD -------------------------- */

router.get('/config/approval-policies', can('sales.template.view'), asyncRoute(async (req, res) => {
  const Policy = mongoose.models.ApprovalPolicy;
  ok(res, await Policy.find({ module: 'sales' }).sort({ documentType: 1, priority: -1 }).lean());
}));

/*
 * Approval policies decide who must sign off a salesperson's discount. They
 * were writable with `sales.template.edit` — i.e. `sales.update`, which every
 * sales executive holds — so the person the gate exists to check could switch
 * it off. Writes now need the approver tier (sales.approve, or an
 * administrator), the same gate as approving a terms template, and only ever
 * touch sales policies: an id from another module is "not found".
 */
const POLICY_WRITE = can('sales.template.approve', 'sales.admin');
const policyChanges = (body = {}) => {
  const { _id, module, createdBy, createdAt, updatedAt, __v, ...rest } = body;
  return rest;
};
const salesPolicy = async (id) => {
  const Policy = mongoose.models.ApprovalPolicy;
  if (!mongoose.isValidObjectId(id) || !(await Policy.exists({ _id: id, module: 'sales' }))) {
    throw new HttpError(404, 'No sales approval policy with that id.');
  }
  return Policy;
};

router.post('/config/approval-policies', POLICY_WRITE, asyncRoute(async (req, res) => {
  const Policy = mongoose.models.ApprovalPolicy;
  const doc = await Policy.create({ ...policyChanges(req.body), module: 'sales', createdBy: req.user._id });
  res.status(201).json({ success: true, data: doc });
}));

router.put('/config/approval-policies/:id', POLICY_WRITE, asyncRoute(async (req, res) => {
  const Policy = await salesPolicy(req.params.id);
  ok(res, await Policy.findOneAndUpdate({ _id: req.params.id, module: 'sales' }, { $set: { ...policyChanges(req.body), updatedBy: req.user._id } }, { new: true, runValidators: true }));
}));

router.delete('/config/approval-policies/:id', POLICY_WRITE, asyncRoute(async (req, res) => {
  const Policy = await salesPolicy(req.params.id);
  await Policy.updateOne({ _id: req.params.id, module: 'sales' }, { $set: { isActive: false, updatedBy: req.user._id } });
  ok(res, { deactivated: true });
}));

/* -------------------------------- Audit log ------------------------------- */

/** Read-only audit view for one document, rendered on every detail screen. */
/*
 * Sales records only. `sales.report.view` is granted through `reports.read`,
 * which nearly every desk holds; with any entityType accepted this read the
 * audit trail of users, roles and HR records too.
 */
const SALES_AUDIT_TYPES = new Set(['Lead', 'Customer', 'FollowUp', 'Quotation', 'ProformaInvoice', 'SalesOrder', 'Handoff', 'Job', 'SalesInvoice', 'Shipment']);

router.get('/audit/:entityType/:entityId', can('sales.report.view'), asyncRoute(async (req, res) => {
  const AuditLog = mongoose.models.AuditEvent || mongoose.models.AuditLog || mongoose.models.Audit;
  if (!SALES_AUDIT_TYPES.has(req.params.entityType)) throw new HttpError(404, 'There is no sales audit trail for that kind of record.');
  if (!mongoose.isValidObjectId(req.params.entityId)) throw new HttpError(400, 'That is not a valid record id.');
  if (!AuditLog) return ok(res, []);
  const rows = await AuditLog.find({ entityType: req.params.entityType, entityId: req.params.entityId })
    .sort({ at: -1, createdAt: -1 })
    .limit(Math.min(Number(req.query.limit) || 100, 500))
    .populate('actor', 'name email')
    .lean();
  ok(res, rows);
}));

/**
 * Error translator. Service-layer code throws plain Errors with sentences meant for a human;
 * this turns them into the right status code without each route having to care.
 */
router.use((err, req, res, next) => {
  if (res.headersSent) return next(err);

  const status = err.status
    || (err.name === 'ValidationError' ? 400 : null)
    || (/is locked|cannot be edited|already |not been accepted|still waiting|awaiting approval|is cancelled|superseded/i.test(err.message) ? 409 : null)
    || (/not assigned to you|someone else has to approve|belongs to another/i.test(err.message) ? 403 : null)
    || 500;

  if (status >= 500) console.error('[sales-v2]', req.method, req.originalUrl, err);

  res.status(status).json({
    success: false,
    error: {
      message: status >= 500 ? 'Something went wrong at our end. The team has been notified.' : err.message,
      code: err.code,
      details: err.details
    }
  });
});

export default router;
