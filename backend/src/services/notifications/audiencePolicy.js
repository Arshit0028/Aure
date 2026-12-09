export function userId(value){const id=String(value?._id||value||"");return /^[a-f\d]{24}$/i.test(id)?id.toLowerCase():null}

export function privateApprovalAudience(requester){const id=userId(requester);return {to:id?[id]:[],cc:[],exclude:[],privateOutcome:true}}

export function decisionEvent(status){return status==="PENDING"?"Approval.stepPassed":"Approval.decided"}

export function isPrivateOutcome(key){return ["Approval.decided","MaterialRequest.approved","MaterialRequest.rejected","MaterialRequest.returned","PurchaseOrder.approved","Quotation.approved","WorkOrder.designApproved"].includes(key)}

export function approvalDedupeKey(id,status){const key=userId(id);return key?`approval-outcome|${key}|${String(status||"").toUpperCase()}`:undefined}

/* `unrestricted` is the role list from plantScope.unrestrictedRoles() — an array; a Set is accepted too. (Calling .has on the
   array threw, so every plant-scoped notification lost both its bell entry and its mail.) */
export function plantAllows(access,roleCodes,plant,unrestricted){if(!plant)return true;const open=new Set([...(unrestricted||[])].map(r=>String(r).toUpperCase()));return roleCodes.some(c=>open.has(String(c).toUpperCase()))||access?.allPlants===true||Boolean(access?.plants?.some(p=>String(p?._id||p)===String(plant)))}
