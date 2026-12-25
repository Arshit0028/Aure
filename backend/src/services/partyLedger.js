import mongoose from 'mongoose';
import { notFound, badRequest } from '../utils/errors.js';
import { allowedPlantIds } from '../tenancy/plantScope.js';
import { dayStartIST, dayEndIST } from './ledgerService.js';
import { paise, add, validDay, summarize, unapplied, reconcile } from './partyLedgerMath.js';
const M=n=>mongoose.models[n];
const S=v=>String(v?._id??v??'');
const SIDES = {
  Customer: {
    control: '1200', advance: '2600',
    master: 'Customer',
    /* A debtor's balance rises with a debit (an invoice) and falls with a credit (a receipt). */
    sign: 1,
    documents: [
      { model: 'SalesInvoice', label: 'Tax invoice', party: 'customer', date: 'date', open: 'outstanding', total: 'grandTotal' },
      { model: 'CustomerReceipt', label: 'Receipt', party: 'customer', date: 'date', total: 'amount' },
    ],
  },
  Supplier: {
    control: '2000', advance: '1700',
    master: 'Supplier',
    /* A creditor's balance rises with a credit (a bill) and falls with a debit (a payment). */
    sign: -1,
    documents: [
      { model: 'VendorBill', label: 'Supplier invoice', party: 'supplier', date: 'date', open: 'outstanding', total: 'grandTotal' },
      { model: 'SupplierPayment', label: 'Payment', party: 'supplier', date: 'date', total: 'amount' },
    ],
  },
};


function sideOf(type){if(!Object.hasOwn(SIDES,type))throw badRequest("Choose Customer or Supplier.");return SIDES[type];}
async function snapshot(fn){const session=await mongoose.startSession();try{let result;await session.withTransaction(async()=>{result=await fn(session);},{readConcern:{level:'snapshot'}});return result;}finally{await session.endSession();}}
async function accounts(side,session){const rows=await M('Account').find({code:{$in:[side.control,side.advance]}}).select('code name currency').session(session).lean();if(!rows.some(a=>a.code===side.control))throw badRequest('Trade control account missing. Review Chart of accounts.');return rows;}
const money=v=>paise(v)/100;
export async function partyLedger({partyType,partyId,from,to}={}){
 const side=sideOf(partyType);
 if(!mongoose.isValidObjectId(String(partyId)))throw notFound('Party not found.');
 if((from&&!validDay(from))||(to&&!validDay(to))||(from&&to&&from>to))throw badRequest('Choose a valid statement date range.');
 const scope=await allowedPlantIds();
 return snapshot(async session=>{
  const party=await M(side.master).findById(partyId).select('plant code name gstin billingAddress city state pincode currency paymentTermDays outstanding').session(session).lean();
  if(!party)throw notFound('Party not found.');
  const ac=await accounts(side,session),accountIds=Object.fromEntries(ac.map(a=>[S(a._id),a]));
  const control=ac.find(a=>a.code===side.control);
  const entries=await M('JournalEntry').find({status:'POSTED',lines:{$elemMatch:{account:{$in:ac.map(a=>a._id)},party:partyId}},...(to?{date:{$lte:dayEndIST(to)}}:{})}).select('number date type narration referenceType referenceId referenceNumber lines plant idempotencyKey reversedBy reverses').sort({date:1,number:1,_id:1}).session(session).lean();
  const result=summarize(entries,{accountIds,partyId,partyType,sign:side.sign,fromAt:from?dayStartIST(from):null});
  const issues=[...result.issues],plants=new Set();let untagged=false;
  const trackPlant=x=>{if(x.plant)plants.add(S(x.plant));else untagged=true;};
  entries.forEach(trackPlant);
  const documents={};let documentPaise=0;
  const primary=new Map(entries.map(j=>[S(j._id),j]));
  const sourceCounts=new Map();
  for(const j of entries){if(!j.referenceId||j.reversedBy||j.reverses||j.type==='REVERSAL')continue;if(!['SalesInvoice','VendorBill'].includes(j.referenceType)||!['SALES','PURCHASE'].includes(j.type))continue;const key=j.referenceType+':'+S(j.referenceId)+':'+j.type;if(sourceCounts.has(key))issues.push('Possible duplicate source posting: '+sourceCounts.get(key)+' / '+j.number);else sourceCounts.set(key,j.number);}
  const current=!to;
  for(const d of side.documents){
   const model=M(d.model);if(!model){issues.push('Document model unavailable: '+d.model);documents[d.model]=[];continue;}
   let docQuery=model.find({[d.party]:partyId,status:{$in:['POSTED','PARTIAL','CLOSED']},...(to?{[d.date]:{$lte:dayEndIST(to)}}:{})}).select(`number ${d.date} ${d.total} ${d.open||''} allocations status dueDate journalEntry plant referenceNo mode quotationNumber salesOrderNumber supplierBillNo purchaseOrder billingMode paymentTerm`);
   if(d.model==='VendorBill')docQuery=docQuery.populate('purchaseOrder','number paymentTerms');
   const list=await docQuery.sort({[d.date]:1,number:1,_id:1}).session(session).lean();
   const evidenceByDoc=new Map();
   if((d.model==='VendorBill'||d.model==='SupplierPayment')&&list.length&&M('FileAsset')){
    const assets=await M('FileAsset').find({entityType:d.model,entityId:{$in:list.map(x=>x._id)}}).select('entityId originalName secureUrl createdAt').sort({createdAt:-1}).session(session).lean();
    for(const a of assets){const k=S(a.entityId);if(!evidenceByDoc.has(k))evidenceByDoc.set(k,[]);evidenceByDoc.get(k).push({_id:a._id,name:a.originalName,url:a.secureUrl,uploadedAt:a.createdAt});}
   }
   documents[d.model]=[];
   for(const x of list){
    trackPlant(x);
    if(current&&(!x.journalEntry||!primary.has(S(x.journalEntry))))issues.push('Missing linked posted party journal: '+x.number);
    const total=money(x[d.total]);let remaining=null;
    if(d.open){remaining=money(x[d.open]);if(remaining<0||remaining>total)issues.push('Invalid outstanding amount: '+x.number);if(current)documentPaise=add(documentPaise,paise(remaining));}
    else {remaining=unapplied(x)/100;if(remaining<0)issues.push('Over-allocated payment: '+x.number);if(current)documentPaise=add(documentPaise,-paise(remaining));}
    documents[d.model].push({_id:x._id,label:d.label,number:x.number,date:x[d.date],status:x.status,total,outstanding:current&&d.open?remaining:null,unapplied:current&&!d.open?remaining:null,dueDate:x.dueDate||null,referenceNo:x.referenceNo||null,mode:x.mode||null,quotationNumber:x.quotationNumber||null,salesOrderNumber:x.salesOrderNumber||null,supplierBillNo:x.supplierBillNo||null,purchaseOrderNumber:x.purchaseOrder?.number||null,billingMode:x.billingMode||null,paymentTerm:x.paymentTerm||null,evidence:evidenceByDoc.get(S(x._id))||[],allocations:(x.allocations||[]).map(a=>({documentId:S(a.invoice||a.bill),amount:money(a.amount),appliedAt:a.appliedAt||null,reversedAt:a.reversedAt||null}))});
   }
  }
  // Resolve allocation references only through the same authorized party and plant scope.
  const targetModel=side.documents[0].model;
  const refs=[...new Set(Object.values(documents).flatMap(ds=>ds.flatMap(d=>d.allocations.map(a=>a.documentId))).filter(x=>mongoose.isValidObjectId(x)))];
  const targets=refs.length?await M(targetModel).find({_id:{$in:refs},[side.documents[0].party]:partyId}).select('number').session(session).lean():[];
  const names=new Map(targets.map(x=>[S(x._id),x.number]));
  for(const docs of Object.values(documents))for(const d of docs)for(const a of d.allocations){a.number=names.get(a.documentId)||null;if(current&&!a.reversedAt&&!a.number)issues.push('Unresolved allocation: '+d.number);delete a.documentId;}
  if(party.currency&&party.currency!=='INR')issues.push('Party currency is not INR; currency reconciliation required.');
  if(ac.some(a=>a.currency&&a.currency!=='INR'))issues.push('Non-INR control account; currency reconciliation required.');
  if(untagged)issues.push('One or more source records have no verified plant.');
  if(!plants.size)issues.push('No recorded plant identity for this statement.');
  if(plants.size>1)issues.push('Multiple plants represented; issue plant-specific statements after reconciliation.');
  if(!current)issues.push('Historical document balances are not reconstructed. Journal balance only; internal draft.');
  const plantMaster=side.master==='Customer' && Boolean(M(side.master).schema.$plantScoped);
  const comparable=plantMaster ? Boolean(party.plant && plants.size===1 && plants.has(S(party.plant)) && !untagged) : scope===null;
  if(plantMaster&&!comparable)issues.push('Customer and transaction plant ownership must agree.');
  if(!plantMaster&&scope!==null)issues.push('Party master is company-wide and cannot be compared to a plant-filtered balance.');
  const master=comparable&&current?money(party.outstanding):null;
  const tieOut=reconcile({closing:result.closing,documentBalance:current?documentPaise/100:null,master,comparable:{documents:current,master:comparable&&current},issues:[...new Set(issues)]});
  const plant=plants.size===1&&!untagged?[...plants][0]:null;
  // Single-plant identity required for branded export; no inference from the user's current plant.
  const exportReady=Boolean(plant&&tieOut.verified);
  return {party:{_id:party._id,type:partyType,code:party.code,name:party.name,gstin:party.gstin||null,billingAddress:party.billingAddress||null,city:party.city||null,state:party.state||null,pincode:party.pincode||null,paymentTermDays:party.paymentTermDays??null,masterOutstanding:master},control:{code:control.code,name:control.name},accounts:ac.map(a=>({code:a.code,name:a.name})),period:{from:from||null,to:to||null},scope:{plant,plantMaster,restricted:scope!==null,exportReady},generatedAt:new Date().toISOString(),...result,tieOut:{...tieOut,note:exportReady?'Balances agree across posted journals, documents and party master.':'Reconciliation or statement scope requires review before external issue.'},documents};
 });
}
export async function partyBalances({partyType,search,limit=50,page=1}={}){
 const side=sideOf(partyType),scope=await allowedPlantIds();
 const per=Math.max(1,Math.min(100,Math.floor(Number(limit)||50))),idx=Math.max(1,Math.min(100000,Math.floor(Number(page)||1)));
 const q={};if(search){const safe=String(search).slice(0,100).replace(/[.*+?^${}()|[\]\\]/g,'\\$&');const rx=new RegExp(safe,'i');q.$or=[{name:rx},{code:rx},{gstin:rx}];}
 return snapshot(async session=>{
  const ac=await accounts(side,session);
  const total=await M(side.master).countDocuments(q).session(session);
  const parties=await M(side.master).find(q).select('plant code name outstanding creditHold').sort({name:1,_id:1}).skip((idx-1)*per).limit(per).session(session).lean();
  const byParty=new Map();
  if(parties.length){const ids=parties.map(p=>p._id),accountIds=ac.map(a=>a._id),matches=new Set(accountIds.map(S)),visible=new Set(ids.map(S));
    const cursor=M('JournalEntry').find({status:'POSTED',lines:{$elemMatch:{account:{$in:accountIds},party:{$in:ids}}}}).select('lines').session(session).lean().cursor();
    for await(const je of cursor)for(const l of je.lines||[]){const k=S(l.party);if(!visible.has(k)||!matches.has(S(l.account))||(l.partyType&&l.partyType!==partyType))continue;byParty.set(k,add(byParty.get(k)||0,side.sign*add(paise(l.debit??0),-paise(l.credit??0))));}
  }
  const plantMaster=side.master==='Customer' && Boolean(M(side.master).schema.$plantScoped);
  const rows=parties.map(p=>{const ledger=(byParty.get(S(p._id))||0)/100,master=(plantMaster ? Boolean(p.plant && scope?.length===1 && S(scope[0])===S(p.plant)) : scope===null)?money(p.outstanding):null;return {_id:p._id,code:p.code,name:p.name,creditHold:Boolean(p.creditHold),ledger,master,difference:master===null?null:add(paise(ledger),-paise(master))/100};});
  return {rows,total,page:idx,limit:per,totals:{ledger:rows.reduce((n,r)=>add(n,paise(r.ledger)),0)/100},scope:{plantMaster,restricted:scope!==null}};
 });
}
export default {partyLedger,partyBalances};
