/** Pure policy foundation. Not connected to live writes until integration and rollout
 * are reviewed. Existing order states are deliberately not extended here. */
export const DESIGN_HEADER_FIELDS=Object.freeze(['customer','reference','kvaRating','voltageRatio','vectorGroup','cooling','tapChanger','standard','losses','impedance','requiredBy']);
const present=v=>typeof v==='number'?Number.isFinite(v):typeof v==='string'&&v.trim().length>0;
export function designHeaderProblems(header={}){
 const missing=DESIGN_HEADER_FIELDS.filter(k=>!present(header[k]));
 const errors=missing.map(field=>({field,message:'Required'}));
 if(present(header.kvaRating)&&(!Number.isFinite(Number(header.kvaRating))||Number(header.kvaRating)<=0))errors.push({field:'kvaRating',message:'Enter a positive kVA rating'});
 if(present(header.requiredBy)&&!validCalendarDate(header.requiredBy))errors.push({field:'requiredBy',message:'Use a valid YYYY-MM-DD date'});
 return errors;
}
export const DESIGN_REQUEST_STATES=Object.freeze(['OPEN','ASSIGNED','IN_DESIGN','UNDER_APPROVAL','RELEASED','RETURNED']);
const DESIGN_ACTIONS=Object.freeze({
 ASSIGN:{from:['OPEN','ASSIGNED'],to:'ASSIGNED',role:'COORDINATOR'},
 RETURN_INPUT:{from:['OPEN','ASSIGNED'],to:'RETURNED',role:'COORDINATOR'},
 START:{from:['ASSIGNED'],to:'IN_DESIGN',role:'DESIGNER'},
 SUBMIT:{from:['IN_DESIGN'],to:'UNDER_APPROVAL',role:'DESIGNER'},
 RELEASE:{from:['UNDER_APPROVAL'],to:'RELEASED',role:'APPROVER'},
 REQUEST_REVISION:{from:['UNDER_APPROVAL'],to:'IN_DESIGN',role:'APPROVER'},
 RESUBMIT_INPUT:{from:['RETURNED'],to:'OPEN',role:'REQUESTER'}
});
export function nextDesignRequestState(state,action,role){
 const rule=DESIGN_ACTIONS[action];return rule&&rule.role===role&&rule.from.includes(state)?rule.to:null;
}
const VENDOR_ACTIONS=Object.freeze({
 SUBMIT:{from:['DRAFT'],to:'SUBMITTED',role:'BUYER'},
 APPROVE:{from:['SUBMITTED'],to:'APPROVED',role:'PURCHASE_MANAGER'},
 RETURN:{from:['SUBMITTED'],to:'DRAFT',role:'PURCHASE_MANAGER'},
 BLOCK:{from:['APPROVED'],to:'BLOCKED',role:'PURCHASE_MANAGER'},
 REOPEN:{from:['BLOCKED'],to:'DRAFT',role:'PURCHASE_MANAGER'}
});
export function nextVendorState(state,action,role,{sameActor=false,reason=''}={}){
 const rule=VENDOR_ACTIONS[action];
 if(!rule||rule.role!==role||!rule.from.includes(state))return null;
 if(action==='APPROVE'&&sameActor)return null;
 if(['RETURN','BLOCK','REOPEN'].includes(action)&&!String(reason).trim())return null;
 return rule.to;
}
export function serialQuantity(value){
 return typeof value==='number'&&Number.isSafeInteger(value)&&value>0?value:null;
}
export function validateSerialSelection({quantity,selected=[],eligible=[]}){
 if(!serialQuantity(quantity))return {ok:false,reason:'Whole positive unit quantity required'};
 const ids=selected.map(String),allowed=new Set(eligible.map(String));
 if(ids.length!==quantity)return {ok:false,reason:'Serial count does not match quantity'};
 if(new Set(ids).size!==ids.length)return {ok:false,reason:'Duplicate serial selection'};
 if(ids.some(id=>!allowed.has(id)))return {ok:false,reason:'Serial is outside the eligible release'};
 return {ok:true};
}
function validCalendarDate(value){
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;
 const d=new Date(value+'T00:00:00.000Z');return Number.isFinite(d.getTime())&&d.toISOString().slice(0,10)===value;
}
/** Calendar dates, not milliseconds or 30-day approximations. End convention:
 * anniversary date, clamped to the last day of its month. Explicit policy
 * confirmation is required before writing legally operative warranty dates. */
export function warrantyDates({closed,dispatchDate,months}){
 if(closed!==true||!validCalendarDate(dispatchDate)||!Number.isSafeInteger(months)||months<=0||months>1200)return null;
 const [year,month,day]=dispatchDate.split('-').map(Number);
 const target=new Date(Date.UTC(year,month-1+months,1));
 if(!Number.isFinite(target.getTime())||target.getUTCFullYear()>9999)return null;
 const maxDay=new Date(Date.UTC(target.getUTCFullYear(),target.getUTCMonth()+1,0)).getUTCDate();
 target.setUTCDate(Math.min(day,maxDay));
 const reminder=new Date(target);reminder.setUTCDate(reminder.getUTCDate()-30);
 return {start:dispatchDate,end:target.toISOString().slice(0,10),reminderDate:reminder.toISOString().slice(0,10)};
}
