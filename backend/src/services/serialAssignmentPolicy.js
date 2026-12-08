const id=v=>String(v?._id??v??'');
export function exactOrderLine(lines,item,lineId){
  const matching=(lines||[]).filter(l=>id(l.item)===id(item));
  if(lineId)return matching.find(l=>id(l._id)===id(lineId))||null;
  return matching.length===1?matching[0]:null;
}
export function serialAssignmentPlan({quantity,assigned=[],available=[]}){
  const qty=Number(quantity);
  if(!Number.isSafeInteger(qty)||qty<1)throw Error('Serial-tracked work orders must use whole units.');
  if(assigned.length>qty)throw Error('Existing serial assignments exceed the Work Order quantity.');
  const free=available.filter(r=>r.state==='ALLOCATED'&&!r.workOrder&&!r.shipment).sort((a,b)=>(a.orderSequence??Number.MAX_SAFE_INTEGER)-(b.orderSequence??Number.MAX_SAFE_INTEGER)||a.ordinal-b.ordinal||id(a._id).localeCompare(id(b._id)));
  const needed=qty-assigned.length;
  if(free.length<needed)throw Error('Not enough unused serials for this exact Sales Order line. Review the existing allocations.');
  return free.slice(0,needed);
}
export const isSafeExistingWorkOrder=wo=>wo.status==='DRAFT'&&['ORDER_RECEIVED','ENGINEERING','READY_FOR_PRODUCTION','MATERIAL_CHECK','MATERIAL_SHORTAGE','MATERIAL_READY',null,undefined].includes(wo.productionStage)&&wo.materialStatus!=='ISSUED'&&!wo.sentToInspectionAt&&!Number(wo.scrapQty||0)&&!wo.actualStart&&!wo.releasedAt&&!wo.releasedToProductionAt&&!wo.qcApprovedAt&&!wo.shipment&&!wo.dispatchedAt&&!Number(wo.producedQty||0)&&!Number(wo.dispatchedQty||0)&&!Number(wo.releasedToFgQty||0);

export function legacyAllocationDecision({order,workOrders=[],hasShipment=false,hasInvoice=false,hasChallan=false,hasProductionEvidence=false}){
  if(['CLOSED','CANCELLED','REJECTED'].includes(order.status)||hasShipment||hasInvoice||hasChallan||hasProductionEvidence||(order.lines||[]).some(l=>Number(l.deliveredQty||0)>0||Number(l.invoicedQty||0)>0))return 'REVIEW_HISTORICAL';
  if(workOrders.some(w=>!isSafeExistingWorkOrder(w)))return 'REVIEW_HISTORICAL';
  return workOrders.length?'SAFE_PLANNED_ALLOCATION':'SAFE_NEW_ALLOCATION';
}
export function eligibleSerialLine(line,item,uomCode){
  if(!item||item.type==='SERVICE')return false;
  const panel=Boolean(line.panel?.sheetKey||line.panel?.sheet||line.panel?.boq?.sheet);
  const discrete=new Set(['NOS','NO','EA','EACH','UNIT','UNITS','PCS','PC','SET','SETS','PIECE','PIECES','NUMBER','NUMBERS']);
  const unit=String(uomCode||'').trim().toUpperCase().replace(/[.\s]/g,'');
  return Boolean(item.isSerialTracked||((item.isProduct||item.type==='FG')&&(panel||discrete.has(unit))));
}
