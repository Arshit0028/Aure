import mongoose from 'mongoose';
import { NationalProject as Project, NationalProjectEvent as Event } from '../../models/nationalProject.js';
import { badRequest, conflict, forbidden, notFound } from '../../utils/errors.js';
import { recordAudit } from '../../services/audit.js';

const M=n=>mongoose.model(n), same=(a,b)=>String(a)===String(b);
const cents=n=>Math.round(Number(n)*100);
const valid=id=>mongoose.isValidObjectId(id);
const permit=(actor,key)=>actor.permissionSet?.has(key)||actor.permissionSet?.has('*');
/** Accounts controls tax, ledger codes and posting; project events stay immutable.
 * This only links a verified invoice or creates an explicit balanced cash draft.
 * No statutory invoice or journal is automatically posted. */
export async function accountingHandoff({plant,id,eventId,body,actor,session}){
 if(!session?.inTransaction())throw conflict('Accounting handoff requires a transaction.');
 if(!permit(actor,'accounts.create')||!permit(actor,'projects.post'))throw forbidden('Projects posting and Accounts creation permissions are required.');
 if(!valid(id)||!valid(eventId))throw badRequest('Invalid project or event.');
 const p=await Project.findOne({_id:id,plant}).session(session).lean();
 const e=await Event.findOne({_id:eventId,project:id,plant,status:'POSTED'}).session(session);
 if(!p||!e)throw notFound('Approved National project event not found.');
 if(body.confirmed!==true)throw badRequest('Verify the existing accounting record or selected ledger accounts first.');
 if(e.accountingRef)return {id:e.accountingRef,kind:e.accountingKind,reused:true};
 let ref,kind;
 if(e.kind==='RA_BILL'){
   if(!p.salesOrder)throw conflict('Link the project to its verified National sales order before reconciling a statutory invoice.');
   if(!valid(body.invoice))throw badRequest('Choose a posted National invoice.');
   const invoice=await M('SalesInvoice').findOne({_id:body.invoice,plant,salesOrder:p.salesOrder,status:'POSTED'}).session(session).lean();
   if(!invoice||!invoice.journalEntry||cents(invoice.grandTotal)-cents(invoice.taxTotal)!==e.amount)throw conflict('Invoice must be posted against this sales order, have a journal, and its pre-tax net must exactly match the approved RA bill.');
   if(!await M('JournalEntry').exists({_id:invoice.journalEntry,plant,status:'POSTED',referenceId:invoice._id,reversedBy:null}).session(session))throw conflict('The invoice does not have an unreversed posted National journal.');
   ref=invoice._id;kind='SalesInvoice';
 }else if(e.kind==='PAYMENT'){
   if(body.journal){
    if(!valid(body.journal))throw badRequest('Choose a valid posted National journal.');
    const j=await M('JournalEntry').findOne({_id:body.journal,plant,status:'POSTED'}).session(session).lean();
    if(!j||j.reversedBy||!['RECEIPT','PAYMENT'].includes(j.type)||j.type!==(e.data.direction==='IN'?'RECEIPT':'PAYMENT')||cents(j.totalDebit)!==e.cash||cents(j.totalCredit)!==e.cash||String(j.referenceNumber||'').trim()!==String(e.data.reference||'').trim())throw conflict('Journal must match the posted direction, exact amount and payment reference; reversed journals are not accepted.');
    ref=j._id;kind='JournalEntry';
   }else{
    if(!valid(body.cashAccount)||!valid(body.counterAccount)||same(body.cashAccount,body.counterAccount))throw badRequest('Select two distinct existing ledger accounts.');
    const accts=await M('Account').find({_id:{$in:[body.cashAccount,body.counterAccount]},isActive:{$ne:false},isGroup:{$ne:true}}).session(session).lean();
    const cash=accts.find(x=>same(x._id,body.cashAccount)),other=accts.find(x=>same(x._id,body.counterAccount));
    if(!cash||!other||cash.type!=='ASSET'||!cash.isBank&&!/^(CASH|BANK)(\b|$)/i.test(cash.subType||cash.name||''))throw badRequest('Choose a verified cash/bank asset ledger and a valid counterpart.');
    const incoming=e.data.direction==='IN';
    if(!(incoming?['ASSET','LIABILITY']:['EXPENSE','LIABILITY']).includes(other.type))throw badRequest('Counterpart must be an appropriate receivable/liability or expense ledger. Do not recognize RA revenue twice.');
    const prior=await M('JournalEntry').exists({plant,$or:[{referenceType:'NationalProjectEvent',referenceId:e._id},{referenceNumber:e.data.reference}],status:{$nin:['CANCELLED','REJECTED']}}).session(session);
    if(prior)throw conflict('An accounting document with this reference already exists. Reconcile it instead of creating another draft.');
    const value=e.cash/100,jid=new mongoose.Types.ObjectId(),number='NIL-PAY-'+e._id.toHexString().toUpperCase();
    const [j]=await M('JournalEntry').create([{_id:jid,plant,number,date:e.date,type:incoming?'RECEIPT':'PAYMENT',lines:[{account:incoming?cash._id:other._id,debit:value,credit:0},{account:incoming?other._id:cash._id,debit:0,credit:value}],totalDebit:value,totalCredit:value,narration:p.number+' / '+e.data.reference,referenceType:'NationalProjectEvent',referenceId:e._id,referenceNumber:e.data.reference,status:'DRAFT',createdBy:actor._id}],{session});
    kind='JournalEntry';ref=j._id;
   }
 }else throw badRequest('Only approved RA bills and posted project cash transactions can be handed to Accounts.');
 const key=kind+':'+ref;
 if(await Event.exists({plant,accountingKey:key,_id:{$ne:e._id}}).session(session))throw conflict('Accounting document already reconciled to another project event.');
 e.accountingKey=key;e.accountingKind=kind;e.accountingRef=ref;await e.save({session});
 await recordAudit({action:'UPDATE',module:'projects',entityType:'NationalProject',entityId:p._id,entityNumber:p.number,actor,message:'Accounting handoff: '+kind+' '+ref+' for project event '+e._id},session);
 return {id:ref,kind,reused:false};
}
