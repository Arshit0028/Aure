import { submitForApproval, actOnRequest, isApprovalRequired } from './approvalEngine.js';
import { recordAudit } from './audit.js';
import { conflict, badRequest } from '../utils/errors.js';

/**
 * Shared submit → approve → release plumbing so every module behaves the same way
 * and approval state is only ever written by the server.
 */
export async function submitDocument({ doc, model, module, entityType, amountField = 'grandTotal', user }, session = null) {
  if (!['DRAFT', 'REJECTED'].includes(doc.status)) {
    throw conflict(`${doc.number || entityType} is ${doc.status.toLowerCase()} and cannot be submitted again`);
  }

  const { required, state, request } = await submitForApproval({
    module, entityType, entityId: doc._id, entityNumber: doc.number,
    amount: doc[amountField] || 0, requester: user, attachments: doc.attachments
  }, session);

  doc.approval = { ...(doc.approval || {}), ...state };
  doc.status = required ? 'PENDING_APPROVAL' : 'APPROVED';
  doc.updatedBy = user._id;
  await doc.save({ session });

  if (!required) {
    await recordAudit({
      action: 'APPROVE', module, entityType, entityId: doc._id, entityNumber: doc.number,
      actor: user, message: 'No approval policy matched — auto-approved'
    }, session);
  }

  return { doc, required, request };
}

/** Applies an approval decision back onto the owning business document. */
export async function decideDocument({ doc, module, entityType, action, user, comment, requestId }, session = null) {
  if (entityType === 'PurchaseOrder') {
    if ((doc.termsChangedAt || requestId) && String(requestId) !== String(doc.approval?.requestId))
      throw conflict('The purchase order terms or approval changed. Reload and review the latest PDF.');
    doc.$where = { 'approval.requestId': doc.approval?.requestId };
  }
  if (!doc.approval?.requestId) throw badRequest('This document has no open approval request');
  const { request, state } = await actOnRequest({ requestId: doc.approval.requestId, action, user, comment }, session);

  doc.approval = { ...(doc.approval || {}), ...state };
  if (request.status === 'APPROVED') doc.status = 'APPROVED';
  else if (request.status === 'REJECTED') doc.status = 'REJECTED';
  else if (request.status === 'CHANGES_REQUESTED') doc.status = 'DRAFT';
  else if (request.status === 'CANCELLED') doc.status = 'DRAFT';
  doc.updatedBy = user._id;
  await doc.save({ session });

  return { doc, request };
}

export async function approvalNeeded({ module, entityType, amount, user }) {
  return isApprovalRequired({
    module, documentType: entityType, amount,
    departmentId: user?.department?._id || user?.department,
    roleIds: (user?.roles || []).map((r) => r._id || r),
    userId: user?._id
  });
}

/** Guard used by every "post" endpoint: an unapproved document never moves stock or money. */
export function assertReadyToPost(doc, label = 'document') {
  if (doc.status === 'CANCELLED') throw conflict(`This ${label} is cancelled`);
  if (doc.status === 'PENDING_APPROVAL') throw conflict(`${doc.number || label} is still awaiting approval`);
  if (doc.status === 'REJECTED') throw conflict(`${doc.number || label} was rejected — revise and resubmit`);
  if (['POSTED', 'COMPLETED', 'CLOSED'].includes(doc.status)) throw conflict(`${doc.number || label} is already ${doc.status.toLowerCase()}`);
  return true;
}
