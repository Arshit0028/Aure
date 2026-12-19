import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { PurchaseOrder } from '../models/index.js';
import { withTransaction } from '../config/db.js';
import { badRequest, conflict, forbidden, notFound } from '../utils/errors.js';
import { amendmentAuthority } from './approvalConfig.js';
import { recordAudit } from './audit.js';
import { normalizedClauses, termsSnapshot, revisionBaseline, editableApprovedOrder, baselineMatches, decisionProblem, termsOnlyPatch } from './poTermsRevisionPolicy.js';

const read=async(id,session)=>{
  if(!mongoose.isValidObjectId(id))throw notFound('Purchase order not found.');
  const q=PurchaseOrder.findById(id).select('+termsRevisionProposal +termsRevisionHistory');
  if(session)q.session(session);
  const po=await q;
  if(!po||!po.plant)throw notFound('Purchase order not found.');
  return po;
};
const reasonOf=x=>{
  const s=String(x||'').trim();
  if(s.length<10||s.length>1000)throw badRequest('Enter a reason (10 to 1000 characters).');
  return s;
};
function clausesOf(x){try{return normalizedClauses(x);}catch(e){throw badRequest(e.message);}}
async function assertNoExecution(po,session){
  if(!editableApprovedOrder(po))throw conflict('T&C revisions require an approved PO with no receipt or bill.');
  // Fail closed if execution, cancellation or invoice matching has already started.
  const filters=[
    ['GateEntry',{purchaseOrder:po._id,gateStatus:{$nin:['CANCELLED','REJECTED']}}],
    ['Grn',{purchaseOrder:po._id,status:{$nin:['CANCELLED','REJECTED']}}],
    ['VendorBill',{purchaseOrder:po._id,status:{$nin:['CANCELLED','REJECTED']}}],
    ['SupplierInvoiceMatch',{purchaseOrder:po._id,status:{$ne:'CANCELLED'}}],
    ['PoLineClosure',{purchaseOrder:po._id}],
    ['PoCancelRequest',{purchaseOrder:po._id,status:'PENDING'}]
  ];
  for(const [name,filter] of filters){
    const model=mongoose.models[name];
    if(!model)throw conflict('Cannot verify the order execution history. Try again after setup.');
    if(await model.exists(filter).session(session))throw conflict('Receipt, billing, closure or cancellation activity exists. Review the supplier obligations before changing terms.');
  }
}
const permitted=(actor,...keys)=>{const p=actor?.permissionSet||new Set(actor?.permissions||[]);return p.has('*')||keys.some(k=>p.has(k));};
const result=(po,authorised=false,canWrite=false)=>({current:termsSnapshot(po),base:revisionBaseline(po),pending:po.termsRevisionProposal||null,
  history:po.termsRevisionHistory||[],canDecide:authorised,canPropose:canWrite&&editableApprovedOrder(po)&&!po.termsRevisionProposal});
export async function reviewTermsRevision(id,actor){
  const po=await read(id);
  const a=await amendmentAuthority(actor);
  return result(po,a.authorised&&permitted(actor,'purchase.approve'),permitted(actor,'purchase.create','purchase.update'));
}
export async function proposeTermsRevision(id,body,actor){
  const clauses=clausesOf(body.clauses),reason=reasonOf(body.reason);
  return withTransaction(async session=>{
    const po=await read(id,session);
    if(po.termsRevisionProposal)throw conflict('A T&C revision is already pending.');
    if(!baselineMatches(po,body.base))throw conflict('The order changed. Reload its terms.');
    await assertNoExecution(po,session);
    if((po.termsRevisionHistory||[]).length>=30)throw conflict('Review the accumulated revision history before another amendment.');
    const proposed={title:'Order-specific terms',template:'',version:0,clauses};
    po.termsRevisionProposal={requestId:randomUUID(),status:'PENDING_APPROVAL',base:revisionBaseline(po),before:termsSnapshot(po),
      proposed,reason,requestedAt:new Date(),requestedBy:actor._id,requestedByName:actor.name,source:{kind:'ORDER_SPECIFIC'}};
    await po.save({session});
    await recordAudit({action:'UPDATE',module:'purchase',entityType:'PurchaseOrder',entityId:po._id,entityNumber:po.number,actor,
      message:'T&C-only revision submitted for management approval. Issued terms and values unchanged.',after:po.termsRevisionProposal},session);
    return result(po,false,permitted(actor,'purchase.create','purchase.update'));
  });
}
export async function decideTermsRevision(id,body,actor){
  const authority=await amendmentAuthority(actor);
  if(!authority.authorised)throw forbidden(authority.reason);
  const reason=reasonOf(body.reason);
  return withTransaction(async session=>{
    const po=await read(id,session),pending=po.termsRevisionProposal;
    const error=decisionProblem(po,pending,actor,body.requestId,body.action);
    if(error)throw conflict(error);
    const now=new Date();
    const history={...pending,status:body.action==='APPROVE'?'APPROVED':'REJECTED',decidedAt:now,decidedBy:actor._id,decidedByName:actor.name,decisionReason:reason};
    if(body.action==='APPROVE'){
      await assertNoExecution(po,session);
      const proposed=pending.proposed||{};
      clausesOf(proposed.clauses);
      if(typeof proposed.title!=='string'||proposed.title.length>200||!Number.isInteger(proposed.version)||proposed.version<0||
        (proposed.template&&!mongoose.isValidObjectId(proposed.template)))throw conflict('Invalid proposed T&C metadata.');
      // Set only the contractual terms. No line, tax, order value, supplier or original approval is changed.
      po.set(termsOnlyPatch(proposed,actor,now,Number(po.termsRevisionNo||0)+1));
      history.termsRevisionNo=po.termsRevisionNo;
      history.after=termsSnapshot(po);
    }
    po.termsRevisionHistory=[...(po.termsRevisionHistory||[]),history];
    po.termsRevisionProposal=undefined;
    po.updatedBy=actor._id;
    await po.save({session});
    await recordAudit({action:'UPDATE',module:'purchase',entityType:'PurchaseOrder',entityId:po._id,entityNumber:po.number,actor,
      message:body.action==='APPROVE'?'Approved T&C-only amendment; order values and original approval retained.':'Rejected T&C-only amendment; issued order unchanged.',
      before:history.before,after:history.after||history.before},session);
    return result(po,true,permitted(actor,'purchase.create','purchase.update'));
  });
}
