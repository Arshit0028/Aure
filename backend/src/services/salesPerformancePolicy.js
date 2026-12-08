export const PERFORMANCE_ROLES=['ADMIN','SALES_MANAGER'];
export function canReadPerformance(user){return (user?.roleCodes||[]).some(x=>PERFORMANCE_ROLES.includes(x));}
export function reportDays(value){const n=Number(value??30);return [7,30,90,365].includes(n)?n:null;}
export function assemblePerformance({leads=[],quotes=[],orders=[],followups=[],users=[]}){
 const rows=new Map(),names=new Map(users.map(u=>[String(u._id),u.name]));
 const get=id=>{const key=id?String(id):'unassigned';if(!rows.has(key))rows.set(key,{id:key,name:names.get(key)||(id?'Former or unknown employee':'Unassigned'),enquiries:0,quotesSent:0,accepted:0,converted:0,conversionPct:null,avgTurnaroundHours:null,followupsDue:0,orders:0,orderValues:[]});return rows.get(key);};
 for(const q of leads)get(q._id).enquiries=q.count;
 for(const q of quotes){const row=get(q._id);row.quotesSent=q.count;row.accepted=q.accepted;row.converted=q.converted;row.conversionPct=q.count?Math.round(q.converted/q.count*1000)/10:null;row.avgTurnaroundHours=q.turnaroundCount?Math.round(q.turnaroundMs/q.turnaroundCount/360000)/10:null;}
 for(const o of orders){const row=get(o._id.owner);row.orders+=o.count;row.orderValues.push({currency:o._id.currency||'INR',value:o.value});}
 for(const f of followups)get(f._id).followupsDue=f.count;
 return [...rows.values()].sort((a,b)=>b.orders-a.orders||b.quotesSent-a.quotesSent||a.name.localeCompare(b.name)||a.id.localeCompare(b.id));
}
