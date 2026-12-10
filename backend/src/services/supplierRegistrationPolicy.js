export function registrationNext(status,action){return ({LEGACY_REVIEW:{SUBMIT:'SUBMITTED'},DRAFT:{SUBMIT:'SUBMITTED'},SUBMITTED:{APPROVE:'APPROVED',RETURN:'DRAFT',BLOCK:'BLOCKED'},APPROVED:{BLOCK:'BLOCKED'},BLOCKED:{RETURN:'DRAFT'}})[status||'LEGACY_REVIEW']?.[action]||null;}
// Registration is optional for procurement at present. Re-enable only by explicit
// deployment policy; the former STRICT setting is not a procurement gate.
export const registrationRequired=()=>process.env.SUPPLIER_REGISTRATION_REQUIRED==='on';
const ORDERABLE_WHEN_OPTIONAL=Object.freeze(['APPROVED','DRAFT','SUBMITTED','LEGACY_REVIEW',null]);
export const eligibleSupplierFilter=(strict=registrationRequired())=>({isActive:{$ne:false},registrationStatus:strict?'APPROVED':{$in:[...ORDERABLE_WHEN_OPTIONAL]}});
export const canDecideRegistration=actor=>(actor?.roleCodes||[]).some(r=>['PURCHASE_MANAGER','ADMIN','MANAGEMENT'].includes(r))&&Boolean(actor?.permissionSet?.has('purchase.approve'));

/** The query filter and per-supplier explanation use the same policy. */
export function supplierOrderEligibility(supplier,strict=registrationRequired()){
 if(supplier.isActive===false)return {eligible:false,reason:'Supplier is inactive.'};
 const status=supplier.registrationStatus??null;
 if(status==='BLOCKED')return {eligible:false,reason:'Supplier is blocked. An authorized manager must resolve the block.'};
 if(status==='APPROVED'||(!strict&&ORDERABLE_WHEN_OPTIONAL.includes(status)))return {eligible:true,reason:null};
 return {eligible:false,reason:'Supplier registration '+(status||'LEGACY_REVIEW')+' — review in Supplier 360.'};
}
