import mongoose from 'mongoose';
import { OrderLifecycle } from '../../models/orderLifecycle.js';
import { getPolicy } from './policy.js';
import { ensureLifecycle } from './lifecycle.js';
import { conflict } from '../../utils/errors.js';

/**
 * The order-to-cash gates, called from the existing code paths they guard. Each returns plain
 * reasons; the assert* forms refuse with 409 and the reasons in `details.blockers`.
 *
 *   confirmBlockers / assertConfirmable   O2C-106..109  PO reviewed and clear before the order is confirmed
 *   releaseBlockers / assertReleasable    O2C-304..401  costing approved, drawings & BOM frozen, handed over
 *                                                       and planned before a work order reaches the floor
 *   assertEngineeringOpen / isFrozen      O2C-308       no BOM / drawing change on a frozen work order
 *   assertCanOpenWorkOrder                O2C-308       no new (uncosted) work order on a frozen order
 *
 * Only orders enrolled in the workflow are held (OrderLifecycle.enforced — an order still unconfirmed
 * when it was enrolled). Orders confirmed before go-live, and work orders made for stock, pass.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');

const refuse = (message, blockers, code) => Object.assign(conflict(message, { blockers }), code ? { code } : {});

export async function confirmBlockers(order) {
  if (!order || order.confirmedAt || order.status === 'CANCELLED') return [];
  const policy = await getPolicy();
  if (!policy.commercialReviewToConfirm) return [];
  /* If the company does not require a customer PO / LOI to confirm an order (the switch on the
     Sales orders page), there is no customer PO to review, so the O2C-106 commercial-review gate
     does not apply either — one switch then lets an order be confirmed with no document on file. */
  const { getOrderPolicy } = await import('../orderPolicy.js');
  if (!(await getOrderPolicy()).requireCommitmentToConfirm) return [];
  const lc = await ensureLifecycle(order);
  if (!lc.enforced) return [];
  const out = [];
  const r = lc.commercialReview || {};
  if (r.status !== 'CLEARED') {
    out.push({
      code: r.round ? 'PO_NOT_CLEAR' : 'COMMERCIAL_REVIEW_REQUIRED',
      message: r.round
        ? `The last commercial review of ${order.number} found the PO not clear — get the clarification or revised PO from the customer and review it again (O2C-108).`
        : `Review the customer PO's commercial terms, scope and delivery on ${order.number} before confirming it (O2C-106).`,
    });
  }
  const open = (lc.clarifications || []).filter((c) => c.type === 'COMMERCIAL' && ['OPEN', 'SENT', 'ANSWERED'].includes(c.status));
  if (open.length) out.push({ code: 'CLARIFICATION_OPEN', message: `Commercial clarification${open.length > 1 ? 's' : ''} ${open.map((c) => c.number).join(', ')} still open on ${order.number}.` });
  return out;
}

export async function assertConfirmable(order) {
  const b = await confirmBlockers(order);
  if (b.length) throw refuse(b.map((x) => x.message).join(' '), b.map((x) => x.message), b[0].code);
}

async function lifecycleFor(soId) {
  if (!soId) return null;
  const existing = await OrderLifecycle.findOne({ salesOrder: soId });
  if (existing) return existing;
  const so = await M('SalesOrder').findById(soId).select('number customer confirmedAt').lean();
  return so ? ensureLifecycle(so) : null;
}

/** The temporary route is for confirmed, open orders in the current authorized scope only.
 * No approval, freeze, drawing or handover is fabricated. The BOM and drawing checks at the
 * physical release/movement endpoints remain in force. */
export async function parallelDesignForOrder(soId, policy) {
  if (!soId) return false;
  const p = policy || await getPolicy();
  if (!p.parallelDesignActive) return false;
  const so = await M('SalesOrder').findOne({ _id: S(soId), confirmedAt: { $ne: null }, deletedAt: null, status: { $nin: ['CANCELLED','CLOSED'] } }).select('_id confirmedAt').lean();
  return Boolean(so?.confirmedAt);
}

/** What stands between this work order and the floor under the order-to-cash workflow. */
export async function releaseBlockers(wo, { plan = true } = {}) {
  if (!wo?.salesOrder) return [];
  const policy = await getPolicy();
  if (!policy.managementApprovalBeforeRelease && !policy.planBeforeProduction) return [];
  const lc = await lifecycleFor(S(wo.salesOrder));
  if (!lc?.enforced) return [];
  const so = lc.soNumber || 'the order';
  const out = [];
  /* Management forwarded the order straight to Production (Design unavailable, reason on the order):
     its decision stands for the costing approval and the freeze. Planning still applies. */
  if (lc.directForward?.at) {
    if (!lc.productionHandover?.at) out.push(`${so} is not with Production yet — it goes there when it is confirmed.`);
  } else if (policy.managementApprovalBeforeRelease && !(await parallelDesignForOrder(wo.salesOrder, policy))) {
    if (lc.costing?.status !== 'APPROVED') out.push(`Management has not approved ${so}'s costing and margin yet (O2C-304).`);
    else if (!lc.freeze?.at) out.push(`${so}'s drawings and BOM are not frozen yet (O2C-308).`);
    else if (!wo.engineeringFrozen?.at) out.push(`${wo.number} was not part of ${so}'s approved and frozen engineering — reopen engineering and cost it.`);
    if (lc.freeze?.at && !lc.productionHandover?.at) out.push(`Design has not handed ${so} over to Production yet (O2C-309).`);
  }
  if (plan && policy.planBeforeProduction && !(wo.plannedAt && wo.plannedStart && wo.plannedEnd)) {
    out.push(`${wo.number} has not been planned and scheduled yet (O2C-401) — give it a planned start and end on the order's production plan.`);
  }
  return out;
}

export async function assertReleasable(woOrId, opts = {}) {
  const wo = woOrId?.number ? woOrId : await M('WorkOrder').findById(woOrId).select('number salesOrder engineeringFrozen plannedAt plannedStart plannedEnd').lean();
  if (!wo) return;
  const b = await releaseBlockers(wo, opts);
  if (b.length) throw refuse(`${wo.number} cannot go to the floor yet: ${b.join(' ')}`, b, 'O2C_NOT_RELEASED');
}

export const isFrozen = (wo) => Boolean(wo?.engineeringFrozen?.at);

/** Refuses a BOM or drawing change on a work order whose order's engineering is frozen. */
const MOVED = ['MATERIAL_CHECK', 'MATERIAL_SHORTAGE', 'MATERIAL_READY', 'IN_PRODUCTION', 'COMPLETED', 'INSPECTION', 'QC_PASSED', 'INVOICING'];

/**
 * `changeOrder`: the work order's own engineering change (proposed and approved by two people) is
 * the route for a frozen work order already in production; before that, the order is reopened.
 */
export async function assertEngineeringOpen(woOrId, { changeOrder = false, session = null } = {}) {
  const wo = woOrId?.number && woOrId.engineeringFrozen !== undefined && woOrId.productionStage !== undefined
    ? woOrId : await M('WorkOrder').findById(S(woOrId)).select('number salesOrderNumber engineeringFrozen productionStage').session(session).lean();
  if (changeOrder && MOVED.includes(wo?.productionStage)) return;
  if (wo && isFrozen(wo)) {
    throw refuse(`${wo.number}'s drawings and BOM are frozen for ${wo.salesOrderNumber || 'its sales order'} (approved costing). Reopen the order's engineering, with a reason, to change them.`, [], 'ENGINEERING_FROZEN');
  }
}

/** No new work order on an order whose engineering is frozen: it would reach the floor uncosted. */
export async function assertCanOpenWorkOrder(soId) {
  const lc = await OrderLifecycle.findOne({ salesOrder: soId }).select('enforced freeze.at soNumber costing.status').lean();
  if (lc?.enforced && (lc.freeze?.at || lc.costing?.status === 'APPROVED')) {
    throw refuse(`${lc.soNumber}'s costing is approved and its engineering frozen — reopen engineering to add a work order, so it is costed and approved with the rest.`, [], 'ENGINEERING_FROZEN');
  }
}

export default { confirmBlockers, assertConfirmable, releaseBlockers, assertReleasable, isFrozen, assertEngineeringOpen, assertCanOpenWorkOrder };
