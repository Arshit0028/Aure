export const maySeeEmployeeReports=roles=>Array.isArray(roles)&&roles.some(r=>r==="ADMIN"||r==="MANAGEMENT");
const S=v=>String(v?._id??v??'');
export const currentMonth=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit'}).formatToParts(new Date()).filter(p=>p.type==='year'||p.type==='month').sort((a,b)=>a.type==='year'?-1:1).map(p=>p.value).join('-');
export function monthBounds(month){
 if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))throw Error('Choose a calendar month.');
 const [year,m]=month.split('-').map(Number);
 const start=Date.UTC(year,m-1,1)-19800000,end=Date.UTC(year,m,1)-19800000;
 return {start,end,from:new Date(start).toISOString(),to:new Date(end-1).toISOString(),salesTo:new Date(end-1).toISOString().slice(0,10)};
}
export function inMonth(value,bounds){if(!value)return false;const t=+new Date(value);return Number.isFinite(t)&&t>=bounds.start&&t<bounds.end;}
function distinctRows(rows){const seen=new Set();return rows.filter(r=>{const id=S(r._id);if(!id||seen.has(id))return false;seen.add(id);return true;});}
function identity(owner,names){const key=S(owner)||'unassigned';return {key,name:owner?.name||names.get(key)||(key==='unassigned'?'Unassigned':'Unknown employee '+key.slice(-6))};}
const n=v=>Number.isFinite(Number(v))?Number(v):0;
export function salesRows({leads,quotes,orders},bounds,names=new Map()){
 const map=new Map(),row=o=>{const {key,name}=identity(o,names);if(!map.has(key))map.set(key,{key,name,leads:0,quotes:0,quotedValue:0,orders:0,orderValue:0});return map.get(key);};
 for(const l of distinctRows(leads))if(inMonth(l.createdAt,bounds))row(l.owner).leads++;
 for(const q of distinctRows(quotes))if(q.status!=='CANCELLED'&&q.isLatestRevision!==false&&inMonth(q.createdAt,bounds)){const r=row(q.owner);r.quotes++;r.quotedValue+=n(q.grandTotal);}
 for(const o of distinctRows(orders))if(o.status!=='CANCELLED'&&inMonth(o.confirmedAt,bounds)){const r=row(o.owner);r.orders++;r.orderValue+=n(o.grandTotal);}
 return [...map.values()].sort((a,b)=>b.orderValue-a.orderValue||a.name.localeCompare(b.name));
}
export function productionRows(entries,bounds,names=new Map()){
 const map=new Map();
 for(const e of distinctRows(entries)){if(e.status!=='POSTED'||!inMonth(e.date,bounds))continue;const {key,name}=identity(e.operator,names);if(!map.has(key))map.set(key,{key,name,entries:0,workOrders:new Set(),good:0,scrap:0,rework:0,runMinutes:0,downtimeMinutes:0});const r=map.get(key);r.entries++;if(S(e.workOrder))r.workOrders.add(S(e.workOrder));if(e.isFinalOperation===true)r.good+=n(e.okQty);r.scrap+=n(e.scrapQty);r.rework+=n(e.reworkQty);r.runMinutes+=n(e.runMinutes);r.downtimeMinutes+=n(e.downtimeMinutes);}
 return [...map.values()].map(r=>({...r,workOrders:r.workOrders.size})).sort((a,b)=>b.good-a.good||a.name.localeCompare(b.name));
}
export function csvCell(value){let s=String(value??'');if(typeof value!=='number'&&/^[\s\uFEFF]*[=+\-@]|^[\t\r\n]/.test(s))s="'"+s;return '"'+s.replaceAll('"','""')+'"';}
export function reportCsv(columns,rows){return '\uFEFF'+[columns.map(c=>csvCell(c.label)).join(','),...rows.map(r=>columns.map(c=>csvCell(r[c.key])).join(','))].join('\r\n');}
