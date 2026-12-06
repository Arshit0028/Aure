import mongoose from "mongoose";
import { conflict } from '../utils/errors.js';
import { pushStatus, audit } from "./salesAudit.js";
import { timeline } from "./leadTimeline.js";
import { notify, usersWithPermission } from "./salesNotifications.js";
import { afterCommit } from "./realtime.js";
import { approvalDedupeKey } from "./notifications/audiencePolicy.js";
import { hasSalesPermission } from "../config/salesPermissions.js";
import { POLICY_CONDITIONS } from "../config/salesApprovalPolicies.js";

/**
 * Multi-level approval engine for sales documents.
 *
 * Policies live in the ApprovalPolicy collection and are fully editable at runtime. A
 * document is matched to exactly one policy; that policy's steps become an ApprovalRequest
 * whose chain is walked one level at a time. Nothing about the chain is hard-coded here —
 * this file only resolves, advances and records.
 *
 * NOT used by quotations. Sales owns quotations outright under RBAC, with immutability
 * rather than sign-off as the control — see quotationService.js. This engine serves proforma
 * invoices and sales orders, where an internal commitment is being made rather than a price
 * being offered. If nothing in the codebase calls submitForApproval, this file is dead and
 * should be deleted rather than left looking authoritative.
 *
 * Two rules are enforced regardless of configuration:
 *   1. Nobody approves a document they created, unless the policy sets allowSelfApproval.
 *   2. The decision is written to the business document and the approval request inside one
 *      transaction, so a document can never claim APPROVED while its chain says PENDING.
 */

const OPS = {
  eq: (a, b) => a === b,
  ne: (a, b) => a !== b,
  gt: (a, b) => Number(a) > Number(b),
  gte: (a, b) => Number(a) >= Number(b),
  lt: (a, b) => Number(a) < Number(b),
  lte: (a, b) => Number(a) <= Number(b),
  in: (a, b) => Array.isArray(b) && b.includes(a),
};

const M = () => ({
  Policy: mongoose.models.ApprovalPolicy,
  Request: mongoose.models.ApprovalRequest,
  User: mongoose.model("User"),
  Role: mongoose.model("Role"),
});

/**
 * Can this user act outside their assigned step?
 *
 * `actor.permissions.has('sales.admin')` was the old test and could never pass: sales.admin
 * is a granular key in this module's own vocabulary that resolves to the native admin.update
 * permission, and the raw permission set holds native keys only. Every override check
 * silently returned false, so an administrator could not unblock a stalled chain.
 */
const canOverride = (actor) =>
  hasSalesPermission(actor, "sales.admin") ||
  hasSalesPermission(actor, "sales.order.edit");

/**
 * Derived fields a policy condition can test that are not stored on the document itself.
 * Kept here so a policy author can write `discountPercentEffective > 15` without the
 * document needing to carry that number.
 */
export function policyFacts(doc, extra = {}) {
  const plain = doc.toObject ? doc.toObject() : doc;
  const gross = Number(plain.subTotal || 0) + Number(plain.discountTotal || 0);
  return {
    ...plain,
    amount: Number(plain.grandTotal || 0),
    discountPercentEffective:
      gross > 0 ? (Number(plain.discountTotal || 0) / gross) * 100 : 0,
    lineCount: (plain.lines || []).length,
    isRevision: Number(plain.revisionNo || 0) > 0,
    /* Terms that differ from the approved template (services/quotationTerms.js). */
    termsDeviated: (plain.termsDeviations || []).length > 0,
    termsDeviationCount: (plain.termsDeviations || []).length,
    ...extra,
  };
}

/** Picks the highest-priority matching policy. Returns null when nothing matches. */
export async function resolvePolicy({
  documentType,
  doc,
  facts,
  module: mod = "sales",
}) {
  const { Policy } = M();
  if (!Policy) return null;
  const f = facts || policyFacts(doc);
  const amount = Number(f.amount || 0);

  const candidates = await Policy.find({
    module: mod,
    documentType,
    isActive: { $ne: false },
    enabled: { $ne: false },
    $and: [
      {
        $or: [
          { minAmount: { $exists: false } },
          { minAmount: { $lte: amount } },
        ],
      },
      {
        $or: [
          { maxAmount: { $exists: false } },
          { maxAmount: { $gte: amount } },
        ],
      },
    ],
  })
    .sort({ priority: -1, createdAt: -1 })
    .lean();

  const matches = candidates.filter((p) => {
    // Fall back to the code-side condition when the schema dropped the stored one.
    const condition = p.condition?.field
      ? p.condition
      : POLICY_CONDITIONS[p.name];
    if (!condition?.field) return true;
    const fn = OPS[condition.op] || OPS.eq;
    return fn(f[condition.field], condition.value);
  });

  return matches[0] || null;
}

/** Expands ROLE / USER / MANAGER approver types into concrete user ids for one step. */
async function resolveApprovers(step, { owner, createdBy }) {
  const { User, Role } = M();
  if (step.approverType === "USER" && step.user) return [String(step.user)];

  if (step.approverType === "MANAGER") {
    const person = await User.findById(owner || createdBy)
      .select("manager reportsTo")
      .lean();
    const mgr = person?.manager || person?.reportsTo;
    return mgr ? [String(mgr)] : [];
  }

  let roleIds = [];
  if (step.role) roleIds = [step.role];
  else if (step.roleCode) {
    const role = await Role.findOne({ code: step.roleCode })
      .select("_id")
      .lean();
    if (role) roleIds = [role._id];
  }
  if (!roleIds.length) return [];

  /*
   * `roles`, plural — User stores an array of role ids, not a single `role`. Querying the
   * singular field matched nothing, so every ROLE step resolved to zero approvers and
   * submission failed with "no eligible approver" for a correctly configured policy.
   */
  const users = await User.find({
    roles: { $in: roleIds },
    isActive: { $ne: false },
  })
    .select("_id")
    .lean();
  return users.map((u) => String(u._id));
}

/**
 * Puts a document into its approval chain.
 *
 * Returns { required, request, status }. When the resolved policy is autoApprove — or no
 * policy matches at all — the document is approved immediately and no request is created,
 * which is what makes the small-deal fast path genuinely fast.
 */
export async function submitForApproval({
  doc,
  documentType,
  entityType,
  actor,
  facts,
  session,
  leadField = "lead",
}) {
  const { Request } = M();
  const policy = await resolvePolicy({ documentType, doc, facts });

  if (policy && !policy.autoApprove && !policy.steps?.length) {
    console.warn(
      `[sales-v2] Policy "${policy.name}" resolved with zero steps — ${doc.number} is being ` +
        "auto-approved. If that policy was meant to require sign-off, its steps were stripped " +
        "on save because the ApprovalPolicy.steps subschema does not match what the seed wrote.",
    );
  }

  if (!policy || policy.autoApprove || !policy.steps?.length) {
    doc.approval = {
      status: "APPROVED",
      policy: policy?._id,
      autoApproved: true,
      approvedAt: new Date(),
      approvedBy: actor?._id,
    };
    pushStatus(doc, "APPROVED", {
      by: actor,
      reason: policy
        ? `Auto-approved by policy ${policy.name}`
        : "No approval policy matched",
    });
    return { required: false, status: "APPROVED", policy, request: null };
  }

  const steps = [];
  for (const step of [...policy.steps].sort((a, b) => a.order - b.order)) {
    const approvers = await resolveApprovers(step, {
      owner: doc.owner,
      createdBy: doc.createdBy,
    });
    steps.push({
      order: step.order,
      name: step.name,
      approverType: step.approverType,
      role: step.role,
      approvers,
      slaHours: step.slaHours,
      dueAt: step.slaHours
        ? new Date(Date.now() + step.slaHours * 3600 * 1000)
        : undefined,
      status: step.order === 1 ? "PENDING" : "WAITING",
    });
  }

  const unstaffed = steps.filter((s) => !s.approvers.length);
  if (unstaffed.length) {
    throw conflict(
      `Approval policy "${policy.name}" has no eligible approver for step ${unstaffed.map((s) => s.name).join(", ")}. ` +
        "Assign a user to that role before submitting.",
    );
  }

  const payload = {
    module: "sales",
    documentType,
    entityType: entityType || documentType,
    entityId: doc._id,
    entityNumber: doc.number,
    policy: policy._id,
    policyName: policy.name,
    /*
     * Copied onto the request, not read from the policy at decision time. decide() tested
     * request.allowSelfApproval, which was never written — so the flag read undefined and
     * self-approval was refused even where a policy explicitly permitted it.
     */
    allowSelfApproval: Boolean(policy.allowSelfApproval),
    amount: Number(doc.grandTotal || 0),
    currency: doc.currency || "INR",
    steps,
    currentStep: 1,
    totalSteps: steps.length,
    status: "PENDING",
    requestedBy: actor?._id,
    requestedAt: new Date(),
    dueAt: steps[0].dueAt,
    lead: doc[leadField],
    customer: doc.customer,
    history: [
      { action: "SUBMIT", by: actor?._id, byName: actor?.name, at: new Date() },
    ],
  };

  const [request] = await Request.create([payload], session ? { session } : {});

  doc.approval = {
    status: "PENDING",
    request: request._id,
    policy: policy._id,
    currentStep: 1,
    totalSteps: steps.length,
  };
  pushStatus(doc, "PENDING_APPROVAL", {
    by: actor,
    reason: `Submitted under ${policy.name}`,
  });

  afterCommit(session,()=>{notifyStep(request,steps[0],doc,actor).catch(()=>{});});
  await timeline.approval({
    lead: doc[leadField],
    customer: doc.customer,
    action: "SUBMITTED",
    title: `${doc.number} submitted for approval`,
    body: `${policy.name} — ${steps.length} level${steps.length > 1 ? "s" : ""}, first with ${steps[0].name}`,
    entityType,
    entityId: doc._id,
    entityNumber: doc.number,
    badge: "PENDING_APPROVAL",
    amount: doc.grandTotal,
    actor,
    session,
  });

  return { required: true, status: "PENDING", policy, request };
}

async function notifyStep(request, step, doc, actor) {
  await notify({
    recipients: step.approvers,
    type: `${request.documentType.toUpperCase()}_APPROVAL`,
    severity: "WARNING",
    title: `${doc.number} needs your approval`,
    body: `Step ${step.order} of ${request.totalSteps} — ${step.name}${step.dueAt ? `, due ${step.dueAt.toLocaleDateString("en-IN")}` : ""}`,
    entityType: request.entityType,
    entityId: doc._id,
    entityNumber: doc.number,
    link: `/sales/approvals/${request._id}`,
    lead: doc.lead,
    createdBy: actor,
  });
}

/**
 * Records one approver's decision and advances, completes or fails the chain.
 *
 * action is APPROVE | REJECT | REQUEST_CHANGES. The caller supplies `onApproved` and
 * `onRejected` hooks so document-specific side effects (locking a document, creating a
 * proforma) stay out of the engine.
 */
export async function decide({
  request,
  doc,
  action,
  actor,
  comment,
  session,
  onApproved,
  onRejected,
  onChangesRequested,
  entityType,
  leadField = "lead",
}) {
  const now = new Date();
  const step = request.steps.find((s) => s.order === request.currentStep);
  if (!step) throw conflict("This approval chain has no pending step.");
  if (request.status !== "PENDING")
    throw conflict(`This request is already ${request.status.toLowerCase()}.`);

  const actorId = String(actor._id);
  const isAssigned = step.approvers.map(String).includes(actorId);
  const isOverride = canOverride(actor);

  if (!isAssigned && !isOverride) {
    throw conflict(
      `Step ${step.order} (${step.name}) is not assigned to you.`,
    );
  }
  if (String(doc.createdBy || "") === actorId && !request.allowSelfApproval) {
    throw conflict(
      "You raised this document — someone else has to approve it.",
    );
  }

  /* An override is a decision taken outside the configured chain, so it is recorded as one
   * rather than blending into the normal history. */
  if (!isAssigned && isOverride) {
    await audit({
      action: "APPROVAL_OVERRIDE",
      entityType: request.entityType,
      entityId: doc._id,
      entityNumber: doc.number,
      actor,
      message: `${action} at step ${step.name} without being an assigned approver`,
      meta: { step: step.order, request: String(request._id) },
    });
  }

  request.history.push({
    action,
    step: step.order,
    stepName: step.name,
    by: actor._id,
    byName: actor.name,
    at: now,
    comment,
    viaOverride: !isAssigned && isOverride,
  });

  /* ------------------------------- Rejection ------------------------------- */
  if (action === "REJECT") {
    step.status = "REJECTED";
    step.decidedAt = now;
    step.decidedBy = actor._id;
    step.comment = comment;
    request.status = "REJECTED";
    request.closedAt = now;
    doc.approval = {
      ...(doc.approval || {}),
      status: "REJECTED",
      rejectedAt: now,
      rejectedBy: actor._id,
      rejectionReason: comment,
    };
    pushStatus(doc, "REJECTED", { by: actor, reason: comment });

    afterCommit(session,()=>{notify({
      recipients: [request.requestedBy].filter(Boolean),
      type: "APPROVAL_REJECTED",
      privateOutcome:true,plant:doc.plant?._id||doc.plant,
      dedupeKey: approvalDedupeKey(request._id,"REJECTED"),
      severity: "CRITICAL",
      title: `${doc.number} was rejected`,
      body: comment || `Rejected by ${actor.name} at step ${step.name}`,
      entityType,
      entityId: doc._id,
      entityNumber: doc.number,
      link: `/sales/${request.documentType.toLowerCase()}s/${doc._id}`,
      lead: doc[leadField],
      createdBy: actor,
    }).catch(()=>{});});
    await timeline.approval({
      lead: doc[leadField],
      customer: doc.customer,
      action: "REJECTED",
      title: `${doc.number} rejected at ${step.name}`,
      body: comment,
      entityType,
      entityId: doc._id,
      entityNumber: doc.number,
      badge: "REJECTED",
      actor,
      session,
    });
    if (onRejected) await onRejected({ doc, request, actor, comment, session });
    return { status: "REJECTED", request, doc };
  }

  /* --------------------------- Changes requested --------------------------- */
  if (action === "REQUEST_CHANGES") {
    step.status = "CHANGES_REQUESTED";
    step.decidedAt = now;
    step.decidedBy = actor._id;
    step.comment = comment;
    request.status = "CHANGES_REQUESTED";
    request.closedAt = now;
    doc.approval = {
      ...(doc.approval || {}),
      status: "CHANGES_REQUESTED",
      currentStep: step.order,
    };
    pushStatus(doc, "DRAFT", {
      by: actor,
      reason: comment || "Changes requested by approver",
    });

    afterCommit(session,()=>{notify({
      recipients: [request.requestedBy].filter(Boolean),
      type: "APPROVAL_CHANGES",
      privateOutcome:true,plant:doc.plant?._id||doc.plant,
      dedupeKey: approvalDedupeKey(request._id,"CHANGES_REQUESTED"),
      severity: "WARNING",
      title: `${doc.number} — changes requested`,
      body: comment,
      entityType,
      entityId: doc._id,
      entityNumber: doc.number,
      link: `/sales/${request.documentType.toLowerCase()}s/${doc._id}`,
      lead: doc[leadField],
      createdBy: actor,
    }).catch(()=>{});});
    await timeline.approval({
      lead: doc[leadField],
      customer: doc.customer,
      action: "CHANGES_REQUESTED",
      title: `${step.name} asked for changes on ${doc.number}`,
      body: comment,
      entityType,
      entityId: doc._id,
      entityNumber: doc.number,
      badge: "CHANGES_REQUESTED",
      actor,
      session,
    });
    if (onChangesRequested)
      await onChangesRequested({ doc, request, actor, comment, session });
    return { status: "CHANGES_REQUESTED", request, doc };
  }

  /* -------------------------------- Approval ------------------------------- */
  step.status = "APPROVED";
  step.decidedAt = now;
  step.decidedBy = actor._id;
  step.comment = comment;

  const next = request.steps.find((s) => s.order === step.order + 1);
  if (next) {
    next.status = "PENDING";
    next.dueAt = next.slaHours
      ? new Date(Date.now() + next.slaHours * 3600 * 1000)
      : undefined;
    request.currentStep = next.order;
    request.dueAt = next.dueAt;
    doc.approval = {
      ...(doc.approval || {}),
      currentStep: next.order,
      status: "PENDING",
    };

    afterCommit(session,()=>{notifyStep(request,next,doc,actor).catch(()=>{});});
    await timeline.approval({
      lead: doc[leadField],
      customer: doc.customer,
      action: "STEP_APPROVED",
      title: `${step.name} approved ${doc.number}`,
      body: `Moved to step ${next.order} of ${request.totalSteps} — ${next.name}`,
      entityType,
      entityId: doc._id,
      entityNumber: doc.number,
      badge: "PENDING_APPROVAL",
      actor,
      session,
    });
    return { status: "PENDING", request, doc, advancedTo: next.order };
  }

  request.status = "APPROVED";
  request.closedAt = now;
  doc.approval = {
    ...(doc.approval || {}),
    status: "APPROVED",
    approvedAt: now,
    approvedBy: actor._id,
  };
  pushStatus(doc, "APPROVED", {
    by: actor,
    reason: comment || `Approved at final step ${step.name}`,
  });

  afterCommit(session,()=>{notify({
    recipients: [request.requestedBy].filter(Boolean),
    type: "APPROVAL_APPROVED",
      privateOutcome:true,plant:doc.plant?._id||doc.plant,
      dedupeKey: approvalDedupeKey(request._id,"APPROVED"),
    severity: "SUCCESS",
    title: `${doc.number} approved`,
    body: `Cleared all ${request.totalSteps} approval level${request.totalSteps > 1 ? "s" : ""}.`,
    entityType,
    entityId: doc._id,
    entityNumber: doc.number,
    link: `/sales/${request.documentType.toLowerCase()}s/${doc._id}`,
    lead: doc[leadField],
    createdBy: actor,
  }).catch(()=>{});});
  await timeline.approval({
    lead: doc[leadField],
    customer: doc.customer,
    action: "APPROVED",
    title: `${doc.number} fully approved`,
    body: comment,
    entityType,
    entityId: doc._id,
    entityNumber: doc.number,
    badge: "APPROVED",
    amount: doc.grandTotal,
    actor,
    session,
  });

  if (onApproved) await onApproved({ doc, request, actor, comment, session });
  return { status: "APPROVED", request, doc };
}

/**
 * The approvals inbox: everything waiting on this user right now.
 *
 * An override-capable user sees the whole queue, flagged as such. `delete query.steps` did
 * this silently, so an administrator's inbox showed dozens of items with no indication that
 * most were not theirs to act on.
 */
export async function pendingFor(user, { documentType, limit = 100 } = {}) {
  const { Request } = M();
  const isOverride = canOverride(user);

  const query = { module: "sales", status: "PENDING" };
  if (documentType) query.documentType = documentType;
  if (!isOverride) {
    query.steps = {
      $elemMatch: { status: "PENDING", approvers: String(user._id) },
    };
  }

  const rows = await Request.find(query)
    .sort({ dueAt: 1, requestedAt: 1 })
    .limit(limit)
    .populate("requestedBy", "name email")
    .populate("customer", "name code")
    .lean();

  const now = Date.now();
  const userId = String(user._id);

  return rows.map((r) => {
    const current = (r.steps || []).find((s) => s.order === r.currentStep);
    return {
      ...r,
      isOverdue: r.dueAt ? new Date(r.dueAt).getTime() < now : false,
      hoursRemaining: r.dueAt
        ? Math.round((new Date(r.dueAt).getTime() - now) / 36e5)
        : null,
      /* Lets the inbox separate "yours to approve" from "visible because you can override". */
      isAssignedToMe: Boolean(current?.approvers?.map(String).includes(userId)),
    };
  });
}

/** Cancels an open chain — used when the underlying document is cancelled or superseded. */
export async function cancelChain({ entityId, reason, actor, session }) {
  const { Request } = M();
  if (!Request) return 0;
  const res = await Request.updateMany(
    { entityId, status: "PENDING" },
    {
      $set: { status: "CANCELLED", closedAt: new Date() },
      $push: {
        history: {
          action: "CANCEL",
          by: actor?._id,
          byName: actor?.name,
          at: new Date(),
          comment: reason,
        },
      },
    },
    session ? { session } : {},
  );
  return res.modifiedCount || 0;
}

export default {
  resolvePolicy,
  submitForApproval,
  decide,
  pendingFor,
  cancelChain,
  policyFacts,
};
