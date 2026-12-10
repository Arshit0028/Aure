import mongoose from 'mongoose';
import { badRequest, conflict, forbidden, notFound } from '../utils/errors.js';
import { recordAudit } from './audit.js';
import { withLock } from './locks.js';
import {registrationNext,eligibleSupplierFilter,canDecideRegistration} from './supplierRegistrationPolicy.js';
export {eligibleSupplierFilter};
const M=()=>mongoose.model('Supplier');
const S=v=>String(v?._id??v??'');
export async function assertRegistered(ids){
 const unique=[...new Set((ids||[]).filter(Boolean).map(S))];
 if(!unique.length||unique.some(id=>!mongoose.isValidObjectId(id)))throw badRequest('Choose valid suppliers.');
 const count=await M().countDocuments({_id:{$in:unique},...eligibleSupplierFilter()});
 if(count!==unique.length)throw conflict('Every selected supplier must be active and not blocked, and must satisfy the current supplier ordering policy. Review Supplier 360.');
}
export function protectRegistration(body){if(['registrationStatus','registrationHistory'].some(k=>Object.hasOwn(body||{},k)))throw forbidden('Use the supplier registration decision action.');}
export async function transitionSupplier({id,action,note,actor}){
 if(!mongoose.isValidObjectId(id))throw notFound('Supplier not found.');
 const canSubmit=actor.permissionSet?.has('purchase.update')||actor.permissionSet?.has('purchase.create');
 if(action==='SUBMIT'?!canSubmit:!canDecideRegistration(actor))throw forbidden('An authorized purchaser submits registration; Purchase Manager, Admin or Management decides.');
 const why=String(note||'').trim().slice(0,1000);
 if(why.length<5)throw badRequest('Record the document reference or reason.');
 return withLock('supplier-registration:'+id,async()=>{
  const s=await M().findById(id);if(!s)throw notFound('Supplier not found.');
  const current=s.registrationStatus||'LEGACY_REVIEW',next=registrationNext(current,action);
  if(!next)throw conflict('Registration action is not valid for '+current);
  if(['SUBMITTED','APPROVED'].includes(next)){
   if(!s.name||!s.code||!s.pan||!s.registrationCategories)throw badRequest('Complete supplier name, code, PAN and supply categories.');
   if(!s.attachments?.length)throw badRequest('Attach verified registration documents before submission or approval.');
   const count=await mongoose.model('FileAsset').countDocuments({_id:{$in:s.attachments},entityType:'Supplier',entityId:s._id});
   if(count!==new Set(s.attachments.map(String)).size)throw badRequest('Registration attachments must belong to this supplier.');
  }
  const out=await M().updateOne({_id:s._id,registrationStatus:s.registrationStatus||null,updatedAt:s.updatedAt},{$set:{registrationStatus:next},$push:{registrationHistory:{from:current,to:next,note:why,at:new Date(),by:actor._id,byName:actor.name}}});
  if(out.modifiedCount!==1)throw conflict('Registration changed; refresh.');
  await recordAudit({action:'UPDATE',module:'purchase',entityType:'Supplier',entityId:s._id,entityNumber:s.code,actor,message:'Registration '+current+' → '+next+': '+why});
  return M().findById(id).lean();
 });
}
