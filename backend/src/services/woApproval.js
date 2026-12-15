import { ApprovalRequest } from '../models/index.js';
import { recordAudit } from './audit.js';

// Only pre-release lifecycle states; never revive a rejected/cancelled or finished WO.
export const canReleaseWorkOrderStatus = status => ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'].includes(status);

/** Close obsolete pending requests for this already scoped WO, inside the release transaction. */
export async function retireWorkOrderApproval(wo, actor, session) {
  const now = new Date();
  const comment = 'Separate WO approval retired; engineering, material and production controls remain.';
  const result = await ApprovalRequest.updateMany(
    { entityType: 'WorkOrder', entityId: wo._id, status: 'PENDING' },
    { $set: { status: 'CANCELLED', closedAt: now }, $push: { history: { action: 'CANCEL', by: actor?._id, byName: actor?.name, comment, at: now } } },
    { session }
  );
  if (wo.approval?.status === 'PENDING' || wo.status === 'PENDING_APPROVAL') {
    // Keep the old request ID for history, but do not claim that a person approved it.
    if (wo.approval) wo.approval.status = 'NOT_REQUIRED';
    else wo.approval = { status: 'NOT_REQUIRED' };
  }
  if (result.modifiedCount) await recordAudit({
    action: 'UPDATE', module: 'production', entityType: 'WorkOrder', entityId: wo._id,
    entityNumber: wo.number, actor, message: comment,
  }, session);
  return result.modifiedCount;
}
