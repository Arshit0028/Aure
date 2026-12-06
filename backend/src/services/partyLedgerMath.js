export function paise(v){if(v===null||v===undefined||v==="")throw new Error("Missing monetary value");const n=Number(v), p=Math.round(Math.abs(n)*100+1e-7)*Math.sign(n);if(!Number.isFinite(n)||!Number.isSafeInteger(p))throw new Error("Invalid monetary value");return p||0}

export function add(a,b){const n=a+b;if(!Number.isSafeInteger(n))throw new Error("Monetary total exceeds safe precision");return n}

export function validDay(v){return typeof v==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v}

export function summarize(entries,{accountIds,partyId,partyType,sign,fromAt}){
 const S=v=>String(v?._id??v??"");let opening=0,debit=0,credit=0,running=0;const rows=[],issues=[],seen=new Set(),keys=new Map();
 for(const je of entries){
  const id=S(je._id);if(seen.has(id)){issues.push("Repeated journal identity: "+je.number);continue;}seen.add(id);
  if(je.idempotencyKey){if(keys.has(je.idempotencyKey))issues.push("Repeated posting key: "+je.number+" / "+keys.get(je.idempotencyKey));else keys.set(je.idempotencyKey,je.number);}
  for(const [i,l] of (je.lines||[]).entries()){
   const account=accountIds[S(l.account)];if(!account||S(l.party)!==String(partyId))continue;
   if(l.partyType&&l.partyType!==partyType){issues.push("Party type mismatch: "+je.number);continue;}
   if(!l.partyType)issues.push("Missing party type: "+je.number);
   const d=paise(l.debit??0),c=paise(l.credit??0),move=sign*add(d,-c);
   if(fromAt&&new Date(je.date)<fromAt){opening=add(opening,move);continue;}
   debit=add(debit,d);credit=add(credit,c);
   rows.push({id:id+":"+i,date:je.date,account:account.code,journal:{number:je.number,type:je.type},document:je.referenceType?{type:je.referenceType,number:je.referenceNumber||null}:null,narration:l.narration||je.narration||null,debit:d/100,credit:c/100,movement:move/100,_move:move});
  }
 }
 running=opening;for(const row of rows){running=add(running,row._move);row.balance=running/100;delete row._move;}
 return {opening:opening/100,debit:debit/100,credit:credit/100,closing:running/100,rows,issues:[...new Set(issues)]};
}

export function unapplied(doc){return add(paise(doc.amount),-(doc.allocations||[]).filter(a=>!a.reversedAt).reduce((n,a)=>add(n,paise(a.amount)),0))}

export function reconcile({closing,documentBalance,master,comparable,issues=[]}){const difference=comparable.documents?add(paise(closing),-paise(documentBalance))/100:null;const masterDifference=comparable.master?add(paise(closing),-paise(master))/100:null;return {ledger:closing,documents:documentBalance,difference,masterDifference,verified:difference===0&&masterDifference===0&&issues.length===0,issues}}
