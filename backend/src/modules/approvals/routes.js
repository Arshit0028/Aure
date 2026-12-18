import { Router } from 'express';
import { ApprovalRequest } from '../../models/index.js';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, ok, parseQuery, paginate } from '../../utils/http.js';
import { notFound } from '../../utils/errors.js';
import { actOnRequest, pendingForUser, overdueRequests, approverScope, canSeeRequest } from '../../services/approvalEngine.js';

const router = Router();
router.use(authenticate);

const POPULATE = [
  { path: 'requestedBy', select: 'name email' },
  { path: 'steps.role', select: 'code name' },
  { path: 'steps.user', select: 'name email' },
  { path: 'history.by', select: 'name' }
];

/*
 * Approvers see the requests they are named on (and the ones they raised) — never the whole
 * company's queue. Only an administrator (admin.approve) lists everything. See approverScope.
 */
router.get('/', requirePermission('approvals.read'), asyncHandler(async (req, res) => {
  const q = parseQuery(req, { searchable: ['entityNumber'], allowed: ['module', 'entityType', 'entityId', 'status'] });
  const scope = await approverScope(req.user);
  if (scope) q.filter = q.filter.$or ? { $and: [q.filter, scope] } : { ...q.filter, ...scope };
  // Preserve decided history; retired pending WO requests do not belong in the inbox.
  q.filter = { $and: [q.filter, { $nor: [{ entityType: 'WorkOrder', status: 'PENDING' }] }] };
  const result = await paginate(ApprovalRequest, q, POPULATE);
  ok(res, result.data, result.meta);
}));

/** The approver's own queue — only requests where they are the current step. */
router.get('/my-queue', requirePermission('approvals.read'), asyncHandler(async (req, res) => {
  const rows = await pendingForUser(req.user, { module: req.query.module });
  ok(res, rows, { count: rows.length });
}));

router.get('/overdue', requirePermission('approvals.read'), asyncHandler(async (req, res) => {
  const rows = await overdueRequests(req.user);
  ok(res, rows, { count: rows.length });
}));

router.get('/:id', requirePermission('approvals.read'), asyncHandler(async (req, res) => {
  const request = await ApprovalRequest.findById(req.params.id).populate(POPULATE).lean();
  /* Not named on it and cannot read its document: the same answer as a request that does not exist. */
  if (!request || !(await canSeeRequest(req.user, request))) throw notFound('Approval request not found');
  ok(res, request);
}));

/**
 * Generic decision endpoint. Modules also expose their own /decision route so the
 * owning document's status is updated in the same call; this one is for the
 * approvals inbox where the approver acts on the request directly.
 */
/*
 * `approvals.read` used to be an accepted alternative here. It is in BASE — every
 * role in the system holds it, because everyone has an approvals queue screen —
 * so route-level authorization on the decision endpoint was, in effect, "any
 * signed-in user". The engine's own `canActOnStep` still refused anyone who was
 * not the named approver for the current step, so nothing was actually approved
 * by the wrong person; but the gate that was supposed to be first was open, and
 * a route whose guard says "or anyone" is one refactor away from being true.
 */
router.post('/:id/action', requirePermission('approvals.approve'), asyncHandler(async (req, res) => {
  const { action, comment } = req.body;
  const { request, decided } = await actOnRequest({ requestId: req.params.id, action, user: req.user, comment });
  await syncOwningDocument(request);
  ok(res, request, { decided });
}));

/** Mirrors the request outcome onto the business document that owns it. */
async function syncOwningDocument(request) {
  const models = await import('../../models/index.js');
  const Model = models[request.entityType];
  if (!Model) return;
  const doc = await Model.findById(request.entityId);
  if (!doc || !doc.approval) return;
  if (request.entityType === 'PurchaseOrder') {
    if (String(doc.approval.requestId) !== String(request._id)) return;
    doc.$where = {'approval.requestId': request._id};
  }

  doc.approval.status = request.status === 'PENDING' ? 'PENDING' : request.status;
  if (request.status === 'APPROVED') {
    doc.approval.approvedAt = new Date();
    if (doc.status === 'PENDING_APPROVAL') doc.status = 'APPROVED';
    if (request.entityType === 'DesignRevision') { doc.status = 'APPROVED'; doc.frozenAt = new Date(); }
  } else if (request.status === 'REJECTED') {
    doc.approval.rejectedAt = new Date();
    doc.status = 'REJECTED';
  } else if (request.status === 'CHANGES_REQUESTED' || request.status === 'CANCELLED') {
    doc.status = 'DRAFT';
  }
  await doc.save();
  /* An approved BOM or drawing attaches itself to the work orders waiting for it. */
  if (request.status === 'APPROVED') {
    await (await import('../../services/engineeringApproval.js')).afterApproval({ entityType: request.entityType, entityId: request.entityId, actor: request.history?.at(-1)?.by ? { _id: request.history.at(-1).by } : null });
  }
}

export default router;
