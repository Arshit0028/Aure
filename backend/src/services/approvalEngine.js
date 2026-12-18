import mongoose from 'mongoose';
import dayjs from 'dayjs';
import { ApprovalPolicy, ApprovalRequest, User, Department } from '../models/index.js';
import { recordAudit } from './audit.js';
import { announceAsync } from './notificationCentre.js';
import { afterCommit } from './realtime.js';
import { decisionEvent } from './notifications/audiencePolicy.js';
import { badRequest, conflict, forbidden, notFound } from '../utils/errors.js';

const TERMINAL = ['APPROVED', 'REJECTED', 'CANCELLED'];

/**
 * Picks the most specific enabled policy for a document.
 * Specificity order: user match > department match > role match > amount band > priority.
 */
export async function resolvePolicy({ module, documentType, amount = 0, departmentId, roleIds = [], userId }) {
  // A WorkOrder is a production plan, not a separate approval document.
  if (documentType === 'WorkOrder') return null;
  const candidates = await ApprovalPolicy.find({
    module, documentType, enabled: true, isActive: true,
    minAmount: { $lte: amount },
    maxAmount: { $gte: amount }
  }).lean();

  if (!candidates.length) return null;

  const score = (p) => {
    let s = p.priority || 0;
    if (p.appliesToUsers?.length && userId && p.appliesToUsers.some((u) => String(u) === String(userId))) s += 100;
    else if (p.appliesToUsers?.length) return -1;
    if (p.department) {
      if (departmentId && String(p.department) === String(departmentId)) s += 50;
      else return -1;
    }
    if (p.role) {
      if (roleIds.some((r) => String(r) === String(p.role))) s += 25;
      else return -1;
    }
    return s;
  };

  const ranked = candidates.map((p) => ({ p, s: score(p) })).filter((x) => x.s >= 0).sort((a, b) => b.s - a.s);
  return ranked.length ? ranked[0].p : null;
}

export async function isApprovalRequired(args) {
  const policy = await resolvePolicy(args);
  return Boolean(policy && policy.steps?.length);
}

/**
 * Creates the approval request and returns the state the caller should persist
 * on its own document. Caller is responsible for writing that state — this keeps
 * the engine free of any per-module knowledge.
 */
export async function submitForApproval({ module, entityType, entityId, entityNumber, amount = 0, requester, attachments = [] }, session = null) {
  if (entityType === 'WorkOrder') return { required: false, state: { status: 'NOT_REQUIRED' }, request: null };
  const existing = await ApprovalRequest.findOne({ entityType, entityId, status: 'PENDING' }).session(session);
  if (existing) throw conflict(`${entityNumber || entityType} is already awaiting approval`);

  const policy = await resolvePolicy({
    module, documentType: entityType, amount,
    departmentId: requester?.department, roleIds: (requester?.roles || []).map((r) => r._id || r), userId: requester?._id
  });

  if (!policy || !policy.steps?.length) {
    return { required: false, state: { status: 'NOT_REQUIRED' }, request: null };
  }

  const steps = [...policy.steps].sort((a, b) => a.order - b.order).map((s, idx) => ({
    order: s.order ?? idx + 1,
    name: s.name || `Level ${idx + 1}`,
    approverType: s.approverType,
    role: s.role, user: s.user, department: s.department,
    slaHours: s.slaHours,
    dueAt: idx === 0 ? dayjs().add(s.slaHours || 24, 'hour').toDate() : undefined,
    status: 'PENDING'
  }));

  const payload = {
    module, entityType, entityId, entityNumber, amount,
    policy: policy._id,
    requestedBy: requester?._id,
    currentStep: steps[0].order,
    status: 'PENDING',
    steps,
    attachments,
    history: [{ action: 'SUBMIT', step: steps[0].order, by: requester?._id, byName: requester?.name, comment: 'Submitted for approval' }]
  };

  const [request] = await ApprovalRequest.create([payload], session ? { session } : {});
  await recordAudit({
    action: 'SUBMIT', module, entityType, entityId, entityNumber,
    actor: requester, message: `Submitted for approval under policy ${policy.name || policy._id}`
  }, session);

  /* The approver has to know it is waiting on them — the step's own approvers, nobody else. */
  const approvers = await stepApprovers(request);
  afterCommit(session, () => announceAsync('Approval.requested', request, { actor: requester, approvers }));

  return {
    required: true,
    request,
    state: { status: 'PENDING', requestId: request._id }
  };
}

async function canActOnStep(step, user) {
  if (!step) return false;
  const perms = user.permissionSet || new Set();
  if (perms.has('admin.approve')) return true;
  if (step.approverType === 'USER') return String(step.user) === String(user._id);
  if (step.approverType === 'ROLE') return (user.roles || []).some((r) => String(r._id || r) === String(step.role));
  if (step.approverType === 'DEPARTMENT_HEAD') return isDepartmentHead(step.department, user);
  return false;
}

/*
 * A "department head" step used to accept anyone in the department, so a
 * requester's own colleague — or the requester — could clear it. When the
 * department names its head, only that person decides. A department with no
 * head on record keeps the old behaviour (any member), so no queue stalls
 * while heads are being filled in on the Departments screen.
 */
async function isDepartmentHead(departmentId, user) {
  if (!departmentId) return false;
  const dept = await Department.findById(departmentId).select('head').lean();
  if (dept?.head) return String(dept.head) === String(user._id);
  const member = await User.findOne({ _id: user._id, department: departmentId }).lean();
  return Boolean(member);
}

/**
 * Applies APPROVE / REJECT / REQUEST_CHANGES / CANCEL / ADMIN_OVERRIDE.
 * Returns { request, decided, state } — `state` is what the business document
 * should store in its `approval` sub-document.
 */
export async function actOnRequest({ requestId, action, user, comment, isAdminOverride = false }, session = null) {
  const request = await ApprovalRequest.findById(requestId).session(session);
  if (!request) throw notFound('Approval request not found');
  if (request.entityType === 'WorkOrder') throw conflict('Separate work order approvals are retired. Use the production planning and release actions.');
  if (TERMINAL.includes(request.status)) throw conflict(`This request is already ${request.status.toLowerCase()}`);

  const step = request.steps.find((s) => s.order === request.currentStep);

  if (action === 'CANCEL') {
    if (String(request.requestedBy) !== String(user._id) && !user.permissionSet?.has('admin.approve')) {
      throw forbidden('Only the requester or an admin can cancel this request');
    }
    request.status = 'CANCELLED';
    request.closedAt = new Date();
  } else if (action === 'ADMIN_OVERRIDE' || isAdminOverride) {
    if (!user.permissionSet?.has('admin.approve')) throw forbidden('Admin override requires admin.approve');
    const policy = await ApprovalPolicy.findById(request.policy).lean();
    if (policy && policy.allowAdminOverride === false) throw forbidden('This policy forbids admin override');
    request.steps.forEach((s) => { if (s.status === 'PENDING') { s.status = 'APPROVED'; s.actedBy = user._id; s.actedAt = new Date(); s.comment = comment || 'Admin override'; } });
    request.status = 'APPROVED';
    request.closedAt = new Date();
  } else {
    if (!(await canActOnStep(step, user))) throw forbidden('You are not an approver for the current step');
    /*
     * Maker ≠ checker (round 68): the person who sent a document for approval does not
     * approve it, whatever role they hold — a planner who submits and approves their own
     * work order has an approval gate in name only. A policy may allow it explicitly
     * (allowSelfApproval), and an administrator's override is recorded as such.
     */
    if (String(request.requestedBy) === String(user._id) && !user.permissionSet?.has('admin.approve')) {
      const policy = await ApprovalPolicy.findById(request.policy).select('allowSelfApproval').lean();
      if (!policy?.allowSelfApproval) throw Object.assign(forbidden('You sent this for approval — someone else must decide it.'), { code: 'SELF_APPROVAL' });
    }
    step.actedBy = user._id;
    step.actedAt = new Date();
    step.comment = comment;

    if (action === 'APPROVE') {
      step.status = 'APPROVED';
      const next = request.steps.find((s) => s.order > step.order && s.status === 'PENDING');
      if (next) {
        request.currentStep = next.order;
        next.dueAt = dayjs().add(next.slaHours || 24, 'hour').toDate();
      } else {
        request.status = 'APPROVED';
        request.closedAt = new Date();
      }
    } else if (action === 'REJECT') {
      step.status = 'REJECTED';
      request.status = 'REJECTED';
      request.closedAt = new Date();
    } else if (action === 'REQUEST_CHANGES') {
      step.status = 'CHANGES_REQUESTED';
      request.status = 'CHANGES_REQUESTED';
      request.closedAt = new Date();
    } else {
      throw badRequest(`Unknown approval action: ${action}`);
    }
  }

  request.history.push({ action, step: request.currentStep, by: user._id, byName: user.name, comment, at: new Date() });
  // A terms change can supersede a PO request while an approver is reviewing it.
  if (request.entityType === 'PurchaseOrder') request.$where = {status:'PENDING'};
  await request.save({ session });

  await recordAudit({
    action: action === 'ADMIN_OVERRIDE' ? 'OVERRIDE' : action,
    module: request.module, entityType: request.entityType, entityId: request.entityId,
    entityNumber: request.entityNumber, actor: user, message: comment || `${action} on step ${request.currentStep}`
  }, session);

  const state = {
    status: request.status === 'PENDING' ? 'PENDING' : request.status === 'APPROVED' ? 'APPROVED' : request.status === 'REJECTED' ? 'REJECTED' : request.status === 'CHANGES_REQUESTED' ? 'CHANGES_REQUESTED' : 'NOT_REQUIRED',
    requestId: request._id,
    ...(request.status === 'APPROVED' ? { approvedBy: user._id, approvedAt: new Date() } : {}),
    ...(request.status === 'REJECTED' ? { rejectedBy: user._id, rejectedAt: new Date() } : {})
  };

  /*
   * Tell somebody.
   *
   * The engine recorded every decision in the audit trail and notified nobody
   * — so an approver acted and the person waiting on it found out by opening
   * the screen again. Approvals are the one place in this system where work
   * stops until a named person does something, which makes them the place
   * silence costs most.
   *
   * A decision goes to the requester, because they are the one held up.
   * Management is copied on the outcome, not on every step of a multi-step
   * chain — the first of three sign-offs is not news to a plant head.
   */
  const nextApprovers = request.status === 'PENDING' ? await stepApprovers(request) : [];
  afterCommit(session, () => announceAsync(decisionEvent(request.status), request, { actor: user, comment, action, approvers: nextApprovers }));

  return { request, decided: TERMINAL.includes(request.status), state };
}

/** Server-side gate. Business services call this before any state transition that needs sign-off. */
export async function assertApproved({ entityType, entityId }, session = null) {
  if (entityType === 'WorkOrder') return { ok: true, reason: 'standalone work order approval not required' };
  const request = await ApprovalRequest.findOne({ entityType, entityId }).sort({ createdAt: -1 }).session(session).lean();
  if (!request) return { ok: true, reason: 'no approval requested' };
  if (request.status !== 'APPROVED') {
    throw conflict(`${entityType} ${request.entityNumber || ''} is ${request.status.toLowerCase()} — approval is not complete`);
  }
  return { ok: true, request };
}

export async function pendingForUser(user, { module } = {}) {
  const roleIds = (user.roles || []).map((r) => new mongoose.Types.ObjectId(String(r._id || r)));
  const filter = { status: 'PENDING', entityType: { $ne: 'WorkOrder' } };
  if (module) filter.module = module;
  const requests = await ApprovalRequest.find(filter).populate('requestedBy', 'name email').sort({ createdAt: -1 }).lean();
  const isAdmin = user.permissionSet?.has('admin.approve');
  const deptIds = [...new Set(requests.flatMap((r) => r.steps.filter((s) => s.approverType === 'DEPARTMENT_HEAD' && s.department).map((s) => String(s.department))))];
  const heads = new Map(deptIds.length
    ? (await Department.find({ _id: { $in: deptIds } }).select('head').lean()).filter((d) => d.head).map((d) => [String(d._id), d.head])
    : []);
  return requests.filter((r) => {
    const step = r.steps.find((s) => s.order === r.currentStep);
    if (!step) return false;
    if (isAdmin) return true;
    if (step.approverType === 'USER') return String(step.user) === String(user._id);
    if (step.approverType === 'ROLE') return roleIds.some((id) => String(id) === String(step.role));
    if (step.approverType === 'DEPARTMENT_HEAD') {
      const head = heads.get(String(step.department));
      if (head) return String(head) === String(user._id);
      return String(step.department) === String(user.department?._id || user.department);
    }
    return false;
  });
}

export async function overdueRequests(user) {
  const scope = user ? await approverScope(user) : null;
  return ApprovalRequest.find({ status: 'PENDING', entityType: { $ne: 'WorkOrder' }, ...(scope || {}) }).lean().then((rows) =>
    rows.filter((r) => {
      const step = r.steps.find((s) => s.order === r.currentStep);
      return step?.dueAt && step.dueAt < new Date();
    }));
}

/*
 * Who sees which approval requests.
 *
 * An approver sees the requests they are named on — as the user of a step, through the role of
 * a step, or as the head of a step's department — and the requests they raised. Nothing else:
 * Setup › Approval configuration assigns approvers per document type, and that assignment is
 * what the inbox, the list, the overdue view and a single request read from. Only an
 * administrator (admin.approve) sees every request.
 *
 * A step for a department head names the department; its head decides, and a department with no
 * head on record falls back to its members (the same rule canActOnStep uses).
 */
const oidOf = (v) => new mongoose.Types.ObjectId(String(v?._id || v));

export async function approverScope(user) {
  if (!user) return { _id: null };
  if (user.permissionSet?.has?.('admin.approve')) return null;
  const uid = oidOf(user._id);
  const roleIds = (user.roles || []).filter(Boolean).map(oidOf);
  const deptIds = (await Department.find({ head: uid }).select('_id').lean()).map((d) => d._id);
  const own = user.department?._id || user.department;
  if (own && mongoose.isValidObjectId(String(own))) {
    const d = await Department.findById(own).select('head').lean();
    if (d && !d.head) deptIds.push(d._id);
  }
  return {
    $or: [
      { requestedBy: uid },
      { steps: { $elemMatch: { approverType: 'USER', user: uid } } },
      ...(roleIds.length ? [{ steps: { $elemMatch: { approverType: 'ROLE', role: { $in: roleIds } } } }] : []),
      ...(deptIds.length ? [{ steps: { $elemMatch: { approverType: 'DEPARTMENT_HEAD', department: { $in: deptIds } } } }] : []),
    ],
  };
}

/** Pure: is this request one the user is named on (or raised)? Mirrors approverScope for a loaded request. */
export function namedOn(request, user, { headOf = [] } = {}) {
  const uid = String(user?._id || '');
  if (!uid) return false;
  if (String(request.requestedBy?._id || request.requestedBy || '') === uid) return true;
  const roles = new Set((user.roles || []).map((r) => String(r?._id || r)));
  const heads = new Set(headOf.map(String));
  return (request.steps || []).some((s) => (s.approverType === 'USER' && String(s.user?._id || s.user || '') === uid)
    || (s.approverType === 'ROLE' && roles.has(String(s.role?._id || s.role || '')))
    || (s.approverType === 'DEPARTMENT_HEAD' && heads.has(String(s.department?._id || s.department || ''))));
}

/**
 * Whether the user may read one request: an administrator; someone named on it (approver or
 * requester); or someone who may read the document it belongs to — the approval trail shows on
 * the document's own page for everyone who can open that document.
 */
export async function canSeeRequest(user, request) {
  if (!user || !request) return false;
  if (user.permissionSet?.has?.('admin.approve')) return true;
  const scope = await approverScope(user);
  if (scope && await ApprovalRequest.exists({ _id: request._id, ...scope })) return true;
  const read = `${request.module}.read`;
  return Boolean(user.permissionSet?.has?.(read));
}

/** The users who may decide the current step — the people an approval request is addressed to. */
export async function stepApprovers(request) {
  const step = (request?.steps || []).find((s) => s.order === request.currentStep);
  if (!step) return [];
  if (step.approverType === 'USER') return step.user ? [String(step.user?._id || step.user)] : [];
  if (step.approverType === 'ROLE' && step.role) {
    const users = await User.find({ roles: oidOf(step.role), isActive: { $ne: false }, deletedAt: null }).select('_id').lean();
    return users.map((u) => String(u._id));
  }
  if (step.approverType === 'DEPARTMENT_HEAD' && step.department) {
    const dept = await Department.findById(step.department).select('head').lean();
    if (dept?.head) return [String(dept.head)];
    const users = await User.find({ department: oidOf(step.department), isActive: { $ne: false }, deletedAt: null }).select('_id').lean();
    return users.map((u) => String(u._id));
  }
  return [];
}
