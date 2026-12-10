export function registrationNext(status,action){return ({LEGACY_REVIEW:{SUBMIT:'SUBMITTED'},DRAFT:{SUBMIT:'SUBMITTED'},SUBMITTED:{APPROVE:'APPROVED',RETURN:'DRAFT',BLOCK:'BLOCKED'},APPROVED:{BLOCK:'BLOCKED'},BLOCKED:{RETURN:'DRAFT'}})[status||'LEGACY_REVIEW']?.[action]||null;}
export const eligibleSupplierFilter=(strict=process.env.SUPPLIER_REGISTRATION_STRICT==='on')=>({isActive:{$ne:false},registrationStatus:strict?'APPROVED':{$in:['APPROVED',null]}});
export const canDecideRegistration=actor=>(actor?.roleCodes||[]).some(r=>['PURCHASE_MANAGER','ADMIN','MANAGEMENT'].includes(r))&&Boolean(actor?.permissionSet?.has('purchase.approve'));

/** Keep the explanation and eligibility filter in sync. Legacy suppliers are not new drafts. */
export function supplierOrderEligibility(supplier,strict=process.env.SUPPLIER_REGISTRATION_STRICT==='on'){
 if(supplier.isActive===false)return {eligible:false,reason:'Supplier is inactive.'};
 const status=supplier.registrationStatus??null;
 if(status==='APPROVED'||(!strict&&status===null))return {eligible:true,reason:null};
 return {eligible:false,reason:'Supplier registration '+(status||'LEGACY_REVIEW')+' — complete approval in Supplier 360.'};
}
