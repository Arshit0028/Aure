import { PurchaseOrder, ApprovalRequest } from '../models/index.js';
import { withTransaction } from '../config/db.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';
import { orderTerms } from './purchaseOrders.js';
import { actOnRequest, stepApprovers } from './approvalEngine.js';
import { afterCommit } from './realtime.js';
import { announceAsync } from './notificationCentre.js';
import { recordAudit } from './audit.js';

// Validate the complete schedule before mutating any line. A repeated SKU may
// have several prices or accessories, so bind each CAT number to a PO line ID.
export function orderCopy(po, copy) {
  if (!copy || copy.number !== po.number || copy.subTotal !== po.subTotal ||
      copy.grandTotal !== po.grandTotal || !Array.isArray(copy.lines) || copy.lines.length !== po.lines.length)
    throw conflict('This file does not match the order and totals under review.');
  const valid = (v, max) => typeof v === 'string' && v.length <= max;
  if (!Array.isArray(copy.clauses) || !copy.clauses.length || copy.clauses.length > 100 ||
      copy.clauses.some(c => !valid(c?.heading,120) || !valid(c?.text,2000) || !c.text.trim()))
    throw badRequest('Review the clause headings and text.');
  const numbers = po.lines.map((line,i) => {
    const row = copy.lines[i];
    if (!row || row.id !== String(line._id) || row.quantity !== line.quantity || row.rate !== line.rate)
      throw conflict('Line ' + (i+1) + ' changed. Reload the PO.');
    if (!valid(row.catalogueNo,120) || /[\r\n]/.test(row.catalogueNo))
      throw badRequest('Invalid CAT number on line ' + (i+1));
    return row.catalogueNo.trim();
  });
  return {title:'Order-specific terms', version:0, numbers,
    clauses:copy.clauses.map(c => ({heading:c.heading.trim(), text:c.text.trim()}))};
}

export function checkTermsChange(po, body) {
  if (!po) throw notFound('Purchase order not found.');
  if (!['DRAFT', 'PENDING_APPROVAL'].includes(po.status) || po.approvedAt || po.approvedBy ||
      po.approval?.approvedAt || po.approval?.status === 'APPROVED' || po.revision > 0)
    throw conflict('Terms can only change on an unapproved draft or pending order.');
  if (body.clearPaymentDays === true && po.paymentTermDays == null)
    throw conflict('There are no saved payment days to remove.');
  if (!body.orderCopy && (!body.termsTemplate || !Number.isInteger(body.termsVersion) || body.termsVersion < 1))
    throw badRequest('Choose an active terms template and review its current version.');
  if (!po.updatedAt || new Date(po.updatedAt).toISOString() !== body.expectedUpdatedAt ||
      String(po.approval?.requestId || '') !== String(body.expectedRequest || ''))
    throw conflict('The order changed. Refresh the PO and review its terms again.');
  if (!body.orderCopy && body.clearPaymentDays !== true && String(po.termsTemplate) === body.termsTemplate && po.termsVersion === body.termsVersion)
    throw badRequest('This template version is already on the order.');
  if (po.status === 'PENDING_APPROVAL' && (!po.approval?.requestId || po.approval.status !== 'PENDING'))
    throw conflict('The pending approval has changed. Reload the order.');
}

export function freshSteps(steps, now) {
  if (!steps?.length) throw conflict('The approval route is incomplete.');
  return steps.map(({order, name, approverType, role, user, department, slaHours}, index) => ({
    order, name, approverType, role, user, department, slaHours, status: 'PENDING',
    ...(index === 0 ? {dueAt: new Date(now.getTime() + (slaHours || 24) * 3600000)} : {})
  }));
}

async function restartApproval(po, actor, comment, session) {
  const old = await ApprovalRequest.findOne({
    _id: po.approval.requestId, entityType: 'PurchaseOrder', entityId: po._id,
    module: 'purchase', status: 'PENDING'
  }).session(session);
  if (!old) throw conflict('This approval has already changed. Reload the order.');
  // The normal cancellation rules restrict this to the requester or an approval admin.
  await actOnRequest({requestId:old._id, action:'CANCEL', user:actor, comment}, session);
  const steps = freshSteps(old.steps, new Date());
  const [next] = await ApprovalRequest.create([{
    module:old.module, entityType:old.entityType, entityId:po._id, entityNumber:po.number,
    policy:old.policy, amount:po.grandTotal, attachments:old.attachments, requestedBy:old.requestedBy,
    steps, currentStep:steps[0].order, status:'PENDING',
    history:[{action:'SUBMIT', step:steps[0].order, by:actor._id, byName:actor.name, comment}]
  }], {session});
  po.approval = {status:'PENDING', requestId:next._id};
  const approvers = await stepApprovers(next);
  afterCommit(session, () => announceAsync('Approval.requested', next, {actor, approvers}));
}

const snapshot = po => ({
  catalogue:po.lines.map(l => ({id:l._id, catalogueNo:l.catalogueNo})),
  paymentTermDays:po.paymentTermDays, template:po.termsTemplate, version:po.termsVersion, title:po.termsTitle,
  clauses:po.terms.map(t => ({heading:t.heading, body:t.body})), request:po.approval?.requestId
});

export async function changePoTerms(id, body, actor) {
  return withTransaction(async session => {
    const po = await PurchaseOrder.findById(id).session(session);
    checkTermsChange(po, body);
    const keep = body.clearPaymentDays === true && String(po.termsTemplate) === body.termsTemplate && po.termsVersion === body.termsVersion;
    const terms = body.orderCopy ? orderCopy(po,body.orderCopy) : keep ? {template:po.termsTemplate, version:po.termsVersion, title:po.termsTitle,
      clauses:po.terms.map(c => ({heading:c.heading, text:c.body}))}
      : await orderTerms(po.poType === 'SERVICE', body.termsTemplate, body.termsVersion);
    if (!terms?.clauses.length || terms.clauses.some(c => !c.text?.trim()))
      throw badRequest('The selected template contains missing clauses. Check Setup before saving.');
    const before = snapshot(po);
    if (body.clearPaymentDays === true) po.paymentTermDays = undefined;
    const message = (body.clearPaymentDays === true ? 'Removed separate payment days. ' : '') + 'PO terms changed from ' + (before.title || 'no saved template') +
      ' v' + (before.version || 0) + ' to ' + terms.title + ' v' + terms.version;
    if (po.status === 'PENDING_APPROVAL')
      await restartApproval(po, actor, message + '. Approval restarted.', session);
    if (terms.numbers) po.lines.forEach((line,i) => { line.catalogueNo=terms.numbers[i]; });
    po.terms = terms.clauses.map((c,i) => ({heading:c.heading, body:c.text, sortOrder:i+1}));
    po.termsTitle = terms.title;
    po.termsTemplate = terms.template;
    po.termsVersion = terms.version;
    po.termsChangedAt = new Date();
    po.updatedBy = actor._id;
    await po.save({session});
    await recordAudit({action:'UPDATE', module:'purchase', entityType:'PurchaseOrder',
      entityId:id, entityNumber:po.number, actor, message, before, after:snapshot(po)}, session);
    return po;
  });
}
