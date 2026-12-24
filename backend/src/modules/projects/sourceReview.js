// Signed, stateless inspection evidence. The upload is local and the checksum
// binds the user's reviewed source coverage to the exact file and plant.
import { createHmac,timingSafeEqual } from 'node:crypto';
import { derivedSecret } from '../../config/env.js';
import { badRequest,conflict } from '../../utils/errors.js';
const signature=payload=>createHmac('sha256',derivedSecret('national-tender-inspection')).update(payload).digest('base64url');
export function signInspection(result,plant){
 const payload=Buffer.from(JSON.stringify({v:1,plant:String(plant),hash:result.sourceHash,coverage:result.coverage.map(({name,extracted,tableDetected,uncertainSections,visionReview})=>({name,extracted,tableDetected,uncertainSections,visionReview})),total:result.declaredTotal,tax:result.declaredTax})).toString('base64url');
 return payload+'.'+signature(payload);
}
function read(receipt,plant,sourceHash){
 if(typeof receipt!=='string'||receipt.length>96000)throw badRequest('Read the complete annexure before creating the project.');
 const [payload,sig,extra]=receipt.split('.');
 if(!payload||!sig||extra||!(/^[A-Za-z0-9_-]{43}$/.test(sig)))throw badRequest('Invalid source inspection. Re-read the tender.');
 const expected=Buffer.from(signature(payload));const actual=Buffer.from(sig);
 if(!timingSafeEqual(expected,actual))throw badRequest('Source inspection was altered. Re-read the tender.');
 let data;try{data=JSON.parse(Buffer.from(payload,'base64url').toString('utf8'));}catch{throw badRequest('Invalid source inspection. Re-read the tender.');}
 if(data.v!==1||data.plant!==String(plant)||data.hash!==sourceHash||!Array.isArray(data.coverage)||!data.coverage.length)throw conflict('Source file or plant does not match a complete inspection. Re-read the tender.');
 return data;
}
const clean=v=>String(v??'').trim();
const amount=v=>Number(clean(v).replace(/,/g,''));
export function verifySourceReview({body,plant,sourceHash}){
 const data=read(body.receipt,plant,sourceHash);
 const counts=new Map(data.coverage.map(c=>[c.name,0]));
 for(const row of body.rows||[]){
  const source=clean(row.source);
  const name=data.coverage.find(c=>source.startsWith(c.name+' / '))?.name;
  if(!name||!source.slice(name.length+3).trim())throw badRequest('Every BOQ/material row needs an original page or worksheet reference.');
  counts.set(name,counts.get(name)+1);
 }
 const reviews=Array.isArray(body.coverageReview)?body.coverageReview:[];
 if(reviews.length!==data.coverage.length||new Set(reviews.map(x=>x.name)).size!==reviews.length)throw badRequest('Verify every source page or worksheet.');
 const audit=data.coverage.map(c=>{
  const r=reviews.find(x=>x.name===c.name),count=counts.get(c.name),reason=clean(r?.reason);
  if(!r||r.count!==count)throw badRequest('Source coverage changed for '+c.name+'. Review again.');
  if((!c.tableDetected||count!==c.extracted||c.uncertainSections>0||c.visionReview)&&reason.length<5)throw badRequest('Explain the reviewed row count or non-BOQ content for '+c.name+'.');
  return {...c,count,reason:reason.slice(0,500)};
 });
 const totalChanged=!!data.total&&amount(data.total)!==amount(body.declaredTotal);
 const taxChanged=!!data.tax&&amount(data.tax)!==amount(body.declaredTax);
 const totalsNote=clean(body.totalsNote);
 if((totalChanged||taxChanged)&&totalsNote.length<5)throw conflict('The entered subtotal or GST differs from the detected source total. Record the source correction and reason.');
 return {coverage:audit,detectedTotal:data.total,detectedTax:data.tax,totalsNote:totalsNote.slice(0,500)};
}
