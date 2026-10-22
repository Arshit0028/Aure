import mongoose from 'mongoose';
import { recordAudit } from './audit.js';

/**
 * The company's rules for confirming a sales order, and the one check every confirmation path
 * goes through.
 *
 * An order is always saved first (no PO, no documents needed) and stays a draft — "pending
 * documents" while the customer's PO or letter of intent is not on file. Confirming it is what
 * releases it to engineering, store, purchase and production, so it is held until:
 *
 *   the customer's commitment is on file — when the company requires it (the default; the
 *     sales admin can switch it off, logged; SALES_PO_GATE=off still overrides for migrations);
 *   an approval policy that covers the order has approved it — when the company switches
 *     that on (off by default, as before: orders are confirmed without being sent for
 *     approval). Switched on, an order a sales approval policy covers (Admin › Approval
 *     policies) can no longer be confirmed without having been sent and approved.
 *
 * An order sent for approval and waiting, or refused, is always held (unchanged).
 * Who may confirm is unchanged (sales.order.convert).
 */

const M = (n) => mongoose.models[n];
const E = (status, message, code) => Object.assign(new Error(message), { status, statusCode: status, expose: true, code });

export async function getOrderPolicy() {
  const envOff = String(process.env.SALES_PO_GATE || 'require').toLowerCase() === 'off';
  const profile = M('SalesCompanyProfile') ? await M('SalesCompanyProfile').findOne({}).select('orderPolicy').populate('orderPolicy.updatedBy', 'name').lean() : null;
  const p = profile?.orderPolicy || {};
  return {
    requireCommitmentToConfirm: envOff ? false : p.requireCommitmentToConfirm !== false,
    requireApprovalToConfirm: p.requireApprovalToConfirm === true,
    overriddenByServer: envOff,
    updatedAt: p.updatedAt || null,
    updatedBy: p.updatedBy?.name || null,
    note: p.note || '',
  };
}

export async function setOrderPolicy({ requireCommitmentToConfirm, requireApprovalToConfirm, note } = {}, actor) {
  const before = await getOrderPolicy();
  const next = {
    requireCommitmentToConfirm: requireCommitmentToConfirm ?? before.requireCommitmentToConfirm,
    requireApprovalToConfirm: requireApprovalToConfirm ?? before.requireApprovalToConfirm,
  };
  if (typeof next.requireCommitmentToConfirm !== 'boolean' || typeof next.requireApprovalToConfirm !== 'boolean') {
    throw E(400, 'Say whether a customer PO/LOI and an approval are required to confirm an order (true or false).', 'BAD_REQUEST');
  }
  const why = String(note || '').trim().slice(0, 300);
  if (why.length < 5) throw E(400, 'Give the reason for the change — it is kept with the policy and in the audit log.', 'BAD_REQUEST');
  const word = (b) => (b ? 'required' : 'not required');
  const changes = [
    before.requireCommitmentToConfirm !== next.requireCommitmentToConfirm && `customer PO/LOI ${word(before.requireCommitmentToConfirm)} → ${word(next.requireCommitmentToConfirm)}`,
    before.requireApprovalToConfirm !== next.requireApprovalToConfirm && `approval ${word(before.requireApprovalToConfirm)} → ${word(next.requireApprovalToConfirm)}`,
  ].filter(Boolean);
  await M('SalesCompanyProfile').updateOne(
    { key: 'DEFAULT' },
    { $set: { orderPolicy: { ...next, note: why, updatedBy: actor?._id, updatedAt: new Date() } }, $setOnInsert: { legalName: 'Company' } },
    { upsert: true },
  );
  await recordAudit({
    action: 'UPDATE', module: 'sales', entityType: 'SalesOrderPolicy', entityNumber: 'Order confirmation policy', actor,
    before: { requireCommitmentToConfirm: before.requireCommitmentToConfirm, requireApprovalToConfirm: before.requireApprovalToConfirm }, after: next,
    message: `Order confirmation policy: ${changes.join('; ') || 'no change'} — ${why}`,
  });
  return getOrderPolicy();
}

/**
 * Everything standing between an order and confirmation, as plain reasons.
 * { canConfirm, blockers: [{ code, message }], documents, approval, policy }
 */
export async function confirmationCheck(order) {
  const policy = await getOrderPolicy();
  const blockers = [];
  if (order.confirmedAt) return { canConfirm: false, confirmed: true, blockers: [], policy };
  if (order.status === 'CANCELLED') blockers.push({ code: 'CANCELLED', message: `${order.number} is cancelled.` });

  const { commitmentStatus } = await import('./documents/businessDocuments.js');
  const docs = await commitmentStatus({ entityId: order._id });
  const documents = { required: policy.requireCommitmentToConfirm, hasCommitment: docs.hasCommitment, headerMatchesPo: docs.headerMatchesPo, onFile: docs.documents };
  if (policy.requireCommitmentToConfirm) {
    if (!docs.hasCommitment) blockers.push({ code: 'CUSTOMER_PO_REQUIRED', message: `Attach the customer's purchase order (or letter of intent) to ${order.number} before confirming it — use Customer documents on the order.` });
    else if (docs.headerMatchesPo === false) blockers.push({ code: 'PO_HEADER_MISMATCH', message: `${order.number} says PO ${docs.header.number || '—'}, but the attached PO is ${docs.documents.find((d) => d.docType === 'CUSTOMER_PO')?.reference || '—'}. Correct whichever is wrong.` });
  }

  const state = order.approval?.status || 'NOT_REQUIRED';
  const approval = { status: state, policy: null, required: false };
  if (state === 'PENDING') blockers.push({ code: 'APPROVAL_PENDING', message: `${order.number} is waiting for approval — it can be confirmed once it is approved.` });
  else if (state === 'REJECTED' || state === 'CHANGES_REQUESTED') blockers.push({ code: 'APPROVAL_REFUSED', message: `${order.number} was ${state === 'REJECTED' ? 'rejected' : 'sent back for changes'} by the approver — it cannot be confirmed as it is.` });
  else if (state !== 'APPROVED' && policy.requireApprovalToConfirm) {
    const { resolvePolicy } = await import('./salesApprovals.js');
    const p = await resolvePolicy({ documentType: 'SalesOrder', doc: order });
    if (p && !p.autoApprove && p.steps?.length) {
      approval.required = true;
      approval.policy = p.name || 'approval policy';
      blockers.push({ code: 'APPROVAL_REQUIRED', message: `${order.number} needs approval under "${approval.policy}" before it is confirmed — send it for approval.` });
    }
  }
  /* Order-to-cash: the commercial review of the PO (O2C-106..108). */
  const { confirmBlockers } = await import('./o2c/gates.js');
  blockers.push(...await confirmBlockers(order));
  return { canConfirm: blockers.length === 0, confirmed: false, blockers, documents, approval, policy, pendingDocuments: !docs.hasCommitment };
}

/** Of these (unconfirmed) orders, the ones with no customer PO / LOI on file. */
export async function withoutCommitment(orderIds = []) {
  if (!orderIds.length) return new Set();
  const { COMMITMENT_TYPES } = await import('./documents/businessDocuments.js');
  const having = await M('BusinessDocument').distinct('entityId', { entityType: 'SalesOrder', entityId: { $in: orderIds }, status: 'ACTIVE', docType: { $in: COMMITMENT_TYPES } });
  const has = new Set(having.map(String));
  return new Set(orderIds.map(String).filter((id) => !has.has(id)));
}

/** A filter for "pending documents": not confirmed, not cancelled, no PO / LOI on file. */
export async function pendingDocumentsFilter() {
  const { COMMITMENT_TYPES } = await import('./documents/businessDocuments.js');
  const having = await M('BusinessDocument').distinct('entityId', { entityType: 'SalesOrder', status: 'ACTIVE', docType: { $in: COMMITMENT_TYPES } });
  return { confirmedAt: null, status: { $ne: 'CANCELLED' }, _id: { $nin: having } };
}

/**
 * A customer PO / LOI already filed on the order's lead is filed on the order too — when the
 * order is punched from the quotation, so it does not wait for documents the plant already
 * has. Best effort: anything that cannot be carried is left for the person to attach.
 */
export async function carryCommitmentFromLead(order, actor) {
  if (!order?.lead) return 0;
  const bd = await import('./documents/businessDocuments.js');
  const suggestions = await bd.leadSuggestions({ entityType: 'SalesOrder', entityId: order._id }).catch(() => []);
  let carried = 0;
  for (const d of suggestions.filter((x) => bd.COMMITMENT_TYPES.includes(x.docType))) {
    try { await bd.carryForward({ entityType: 'SalesOrder', entityId: order._id, sourceId: d._id, fields: { syncHeader: true }, actor }); carried += 1; } catch { /* left to attach by hand */ }
  }
  return carried;
}

export default { getOrderPolicy, setOrderPolicy, confirmationCheck, withoutCommitment, pendingDocumentsFilter, carryCommitmentFromLead };
