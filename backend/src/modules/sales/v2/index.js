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

router.put('/config/company-profile', can('sales.template.edit'), asyncRoute(async (req, res) => {
  const profile = await CompanyProfile.findOneAndUpdate(
    { key: 'DEFAULT' },
    { $set: { ...req.body, updatedBy: req.user._id } },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );
  ok(res, profile);
}));

router.get('/config/terms-templates', can('sales.template.view'), asyncRoute(async (req, res) => {
  ok(res, await TermsTemplate.find({ isActive: { $ne: false } }).sort('name').lean());
}));

router.post('/config/terms-templates', can('sales.template.edit'), asyncRoute(async (req, res) => {
  const doc = await TermsTemplate.create({ ...req.body, createdBy: req.user._id });
  res.status(201).json({ success: true, data: doc });
}));

router.put('/config/terms-templates/:id', can('sales.template.edit'), asyncRoute(async (req, res) => {
  ok(res, await TermsTemplate.findByIdAndUpdate(req.params.id, { $set: req.body }, { new: true }));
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

router.post('/config/approval-policies', can('sales.template.edit'), asyncRoute(async (req, res) => {
  const Policy = mongoose.models.ApprovalPolicy;
  const doc = await Policy.create({ ...req.body, module: 'sales', createdBy: req.user._id });
  res.status(201).json({ success: true, data: doc });
}));

router.put('/config/approval-policies/:id', can('sales.template.edit'), asyncRoute(async (req, res) => {
  const Policy = mongoose.models.ApprovalPolicy;
  ok(res, await Policy.findByIdAndUpdate(req.params.id, { $set: req.body }, { new: true }));
}));

router.delete('/config/approval-policies/:id', can('sales.template.edit'), asyncRoute(async (req, res) => {
  const Policy = mongoose.models.ApprovalPolicy;
  await Policy.findByIdAndUpdate(req.params.id, { $set: { isActive: false } });
  ok(res, { deactivated: true });
}));

/* -------------------------------- Audit log ------------------------------- */

/** Read-only audit view for one document, rendered on every detail screen. */
router.get('/audit/:entityType/:entityId', can('sales.report.view'), asyncRoute(async (req, res) => {
  const AuditLog = mongoose.models.AuditEvent || mongoose.models.AuditLog || mongoose.models.Audit;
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
