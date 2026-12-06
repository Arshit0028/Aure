import { randomUUID } from 'node:crypto';
import { createDocument, drawHeader, finalise, toBuffer, contentWidth, bottomLimit, FONT, PALETTE, fmtDate, fmtMoney } from './letterhead.js';
import { kv, table } from './blocks.js';
import { loadPlantLetterhead } from '../plantDocuments.js';
import { conflict } from '../../utils/errors.js';
export async function renderPartyStatement(L,{draft=false}={}){
 if(!draft&&!L.scope.exportReady)throw conflict('Reconciliation required.');
 // Never guess a plant letterhead. Unverified/multi-plant drafts use a plain internal heading.
 const lh=L.scope.plant?await loadPlantLetterhead({plant:L.scope.plant,documentLabel:'Party statement'}):{company:{legalName:'Internal accounting review',address:{}},settings:{showLogo:false,showPageNumbers:true,footerText:'Internal draft — not for external issue'}};
 const number='STMT-'+randomUUID();
 const title=(L.party.type==='Customer'?'Customer':'Supplier')+' statement of account';
 const doc=await createDocument(lh,{title});
 const x=doc.page.margins.left,w=contentWidth(doc);
 const header=()=>drawHeader(doc,lh,{title,subtitle:number,copyLabel:draft?'INTERNAL DRAFT - NOT FOR EXTERNAL ISSUE':'RECONCILED STATEMENT'});
 let y=header();
 y=kv(doc,x,y,w,[['Party',L.party.name],['Party code',L.party.code],['GSTIN',L.party.gstin],['Address',[L.party.billingAddress,L.party.city,L.party.state,L.party.pincode].filter(Boolean).join(', ')],['Period',(L.period.from||'All earlier records')+' to '+(L.period.to||'All posted dates')],['Generated (IST)',new Date(L.generatedAt).toLocaleString('en-IN',{timeZone:'Asia/Kolkata'})],['Currency','INR'],['Balance convention',L.party.type==='Customer'?'Positive: owed to us':'Positive: owed by us']],2);
 const text=(s)=>{doc.font(FONT.REG).fontSize(8).fillColor(PALETTE.text);const h=doc.heightOfString(s,{width:w});if(y+h>bottomLimit(doc)-20){doc.addPage();y=header();}doc.text(s,x,y,{width:w});y=doc.y+9;};
 const m=v=>v==null?'Not verified':fmtMoney(v);
 if(draft)text('INTERNAL DRAFT - NOT FOR EXTERNAL ISSUE. '+L.tieOut.note);
 if(y+65>bottomLimit(doc)){doc.addPage();y=header();}
 const cols=[{key:'date',label:'Date',w:62},{key:'ref',label:'Reference / account',w:112},{key:'note',label:'Particulars',w:w-62-112-3*83},{key:'debit',label:'Debit',w:83,align:'right'},{key:'credit',label:'Credit',w:83,align:'right'},{key:'balance',label:'Balance',w:83,align:'right'}];
 const rows=[{note:'Opening balance',balance:m(L.opening)},...L.rows.map(r=>({date:fmtDate(r.date),ref:[r.document?.number,r.journal.number,r.account].filter(Boolean).join('\n'),note:r.narration||r.journal.type,debit:m(r.debit),credit:m(r.credit),balance:m(r.balance)})),{note:'Period totals / closing',debit:m(L.debit),credit:m(L.credit),balance:m(L.closing)}];
 y=table(doc,x,y,w,cols,rows,{onNewPage:header});
 text('Posted journal closing balance: '+m(L.closing)+'. '+(L.party.type==='Customer'?(L.closing<0?'Credit / advance balance.':'Receivable balance.'):(L.closing<0?'Debit / advance balance.':'Payable balance.')));
 text('Recorded document net: '+m(L.tieOut.documents)+' | Difference: '+m(L.tieOut.difference));
 if(draft){text('Company master difference: '+m(L.tieOut.masterDifference));for(const issue of L.tieOut.issues)text(issue);}
 for(const list of Object.values(L.documents)){
  if(!list.length)continue;
  text(list[0].label+' records'+(L.period.to?' (historical outstanding not verified)':''));
  const cols2=[{key:'ref',label:'Document / date',w:118},{key:'details',label:'Details / allocations',w:w-118-2*90},{key:'total',label:'Amount',w:90,align:'right'},{key:'open',label:'Open / unapplied',w:90,align:'right'}];
  // One row per document and one separate row per allocation: avoid huge multi-line cells and repeated amounts.
  const dr=[];
  for(const d of list){dr.push({ref:d.number+'\n'+fmtDate(d.date),details:[d.status,d.dueDate?'Due '+fmtDate(d.dueDate):null,d.mode,d.referenceNo,d.quotationNumber,d.salesOrderNumber].filter(Boolean).join(' · '),total:m(d.total),open:m(d.outstanding??d.unapplied)});
    if(!L.period.to)for(const a of d.allocations)dr.push({ref:'Allocation',details:[a.number||'Unresolved reference',a.reversedAt?'Reversed':null,a.appliedAt?fmtDate(a.appliedAt):null].filter(Boolean).join(' · '),total:m(a.amount)});
  }
  if(y+65>bottomLimit(doc)){doc.addPage();y=header();}
  y=table(doc,x,y,w,cols2,dr,{onNewPage:header});
 }
 text('Computer-generated statement of posted transactions. Please confirm the balance with Accounts. This document is not a tax invoice or independent audit certification.');
 finalise(doc,lh,{documentNumber:number});
 return {buffer:await toBuffer(doc),filename:`${draft?'DRAFT-':''}${L.party.type}-${String(L.party.code).replace(/[^a-zA-Z0-9_-]/g,'-')}-${number}.pdf`};
}
