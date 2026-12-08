export function joinWorkOrders(production,design) {
 const map=new Map();
 for(const w of Array.isArray(production)?production:[]){
  const id=String(w?._id??"");if(!id)continue;
  map.set(id,{...w,id,hasProduction:true,bom:null,drawings:[]});
 }
 for(const d of Array.isArray(design)?design:[]){
  const id=String(d?.workOrder?._id??"");if(!id)continue;
  const prior=map.get(id)||{id,number:d.workOrder.number,item:d.item,hasProduction:false};
  map.set(id,{...prior,item:prior.item||d.item,bom:d.bom||null,designNo:d.designNo,revision:d.revision,drawings:Array.isArray(d.drawings)?d.drawings:[]});
 }
 return [...map.values()].sort((a,b)=>String(a.number||"").localeCompare(String(b.number||""),undefined,{numeric:true}));
}

export function filterWorkOrders(rows,{search="",floor="",material="",stage=""}={}) {
 const q=String(search).trim().toLowerCase();
 return rows.filter(w=>(!floor||w.shopfloor===floor)&&(!material||w.materialStatus===material)&&(!stage||w.productionStage===stage)&&(!q||[w.number,w.item?.name,w.item?.sku,w.bom?.number,w.designNo].some(v=>String(v||"").toLowerCase().includes(q))));
}

export function pageOf(rows,index=0,size=10) {
 size=[10,25,50].includes(size)?size:10;
 const total=rows.length,pages=Math.max(1,Math.ceil(total/size));
 index=Number.isSafeInteger(index)?Math.min(pages-1,Math.max(0,index)):0;
 const start=index*size,end=Math.min(start+size,total);
 return {rows:rows.slice(start,end),index,size,total,pages,start,end};
}

export function workOrderCounts(rows) {
 const c={bom:0,unchecked:0,short:0,available:0,issued:0,other:0,withOutput:0};
 for(const w of rows){
  if(w.bom)c.bom++;
  if(Number(w.producedQty)>0)c.withOutput++;
  if(w.materialStatus==="NOT_CHECKED")c.unchecked++;
  else if(["SHORTAGE","PARTIAL"].includes(w.materialStatus))c.short++;
  else if(w.materialStatus==="AVAILABLE")c.available++;
  else if(w.materialStatus==="ISSUED")c.issued++;
  else c.other++;
 }
 return c;
}
