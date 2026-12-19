// Pure rules shared by the approval service and regression tests.
import { createHash } from 'node:crypto';
const id = v => String(v?._id || v || '');
export function normalizedClauses(clauses) {
  if(!Array.isArray(clauses)||!clauses.length||clauses.length>100) throw new Error('Enter 1 to 100 clauses.');
  return clauses.map((c,i)=>{
    if(typeof (c?.heading??'')!=='string'||(c.heading??'').length>160||typeof c?.body!=='string'||!c.body.trim()||c.body.length>4000)
      throw new Error('Review the clause headings and text.');
    return {heading:(c.heading??'').trim(),body:c.body.trim(),sortOrder:i+1};
  });
}
export function termsSnapshot(po) {
  return {title:po.termsTitle||'',template:id(po.termsTemplate),version:Number(po.termsVersion||0),
    clauses:(po.terms||[]).map((c,i)=>({heading:c.heading||'',body:c.body||'',sortOrder:Number(c.sortOrder??i+1)})),
    paymentTerms:po.paymentTerms||'',paymentTermDays:po.paymentTermDays??null,deliveryTerms:po.deliveryTerms||''};
}
export function revisionBaseline(po) {
  // PDF downloads only change updatedAt and must not invalidate a proposed amendment.
  return {number:po.number,plant:id(po.plant),supplier:id(po.supplier),
    revision:Number(po.revision||0),termsRevisionNo:Number(po.termsRevisionNo||0),
    request:id(po.approval?.requestId),subTotal:Number(po.subTotal),taxTotal:Number(po.taxTotal),grandTotal:Number(po.grandTotal),
    termsHash:createHash('sha256').update(JSON.stringify(termsSnapshot(po))).digest('hex')};
}
export function editableApprovedOrder(po) {
  return !!po?.plant&&po.status==='APPROVED'&&po.approval?.status==='APPROVED'&&
    po.receiptStatus==='NOT_RECEIVED'&&po.billingStatus==='NOT_BILLED';
}
export function baselineMatches(po,base) {
  const cur=revisionBaseline(po);
  return !!base&&Object.keys(cur).every(k=>cur[k]===base[k]);
}
export function decisionProblem(po,proposal,actor,requestId,action) {
  if(!proposal||proposal.status!=='PENDING_APPROVAL'||proposal.requestId!==requestId)return 'This revision is no longer pending. Reload the order.';
  if(!['APPROVE','REJECT'].includes(action))return 'Choose approve or reject.';
  if(action==='APPROVE'&&proposal.requestedBy&&id(proposal.requestedBy)===id(actor))return 'Another authorised user must approve this revision.';
  if(action==='APPROVE'&&(!editableApprovedOrder(po)||!baselineMatches(po,proposal.base)))return 'The approved order changed or execution has begun. Reject and review a new revision.';
  return null;
}

export function termsOnlyPatch(proposed,actor,now,revisionNo) {
  return {terms:normalizedClauses(proposed.clauses),termsTitle:proposed.title,termsTemplate:proposed.template||undefined,
    termsVersion:proposed.version,termsChangedAt:now,termsRevisionNo:revisionNo,
    termsRevisionApprovedAt:now,termsRevisionApprovedBy:actor._id,termsRevisionApprovedByName:actor.name};
}
