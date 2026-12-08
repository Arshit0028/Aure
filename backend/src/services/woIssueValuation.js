// Actual costs are posted Stock movements, not purchase rates or current stock prices.
const S=v=>String(v?._id??v??'');
const round=(n,p)=>Math.round(n*10**p)/10**p;
export function netIssuedMovements(woIds,references,entries,origins=new Map()){
 const out=new Map(woIds.map(id=>[S(id),new Map()]));
 const byRef=new Map(references.map(r=>[r.referenceType+'|'+S(r._id),S(r.workOrder)]));
 const seen=new Set();
 for(const e of entries){
  const key=S(e._id);
  if(key&&seen.has(key))continue;
  const per=out.get(byRef.get(e.referenceType+'|'+S(e.referenceId)));
  if(!per||!['IN','OUT'].includes(e.direction))continue;
  if(key)seen.add(key);
  const qty=Number(e.quantity),value=e.value==null?qty*Number(e.unitCost):Number(e.value);
  if(!Number.isFinite(qty)||qty<0||!Number.isFinite(value)||value<0)throw Error('Invalid posted Store ledger quantity or value; reconcile before costing.');
  const sign=e.direction==='OUT'?1:-1;
  const cur=per.get(S(e.item))||{qty:0,value:0,movements:[]};
  cur.qty=round(cur.qty+sign*qty,4);cur.value=round(cur.value+sign*value,2);
  cur.movements.push({referenceType:e.referenceType,issue:e.referenceNumber,batchNo:e.batchNo||'',qty:sign*qty,value:sign*value,unitCost:e.unitCost??(qty?value/qty:null),postedAt:e.postedAt,origin:origins.get(key)||{status:'UNKNOWN'}});
  per.set(S(e.item),cur);
 }
 return out;
}
