import { checkPanelLines } from './panelVoltage.js';
import mongoose from 'mongoose';
import { ProductSerial } from '../models/productSerial.js';
import { withTransaction } from '../config/db.js';
import { withLock } from './locks.js';
import { recordAudit } from './audit.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';
import { sid, unitCount, warrantyView, validateShipmentSerials, qualitySerialPlan } from './productSerialPolicy.js';
import {serialPrefix,serialNumber,serialSeries} from './productSerialNumber.js';
import {exactOrderLine,serialAssignmentPlan,isSafeExistingWorkOrder,eligibleSerialLine} from './serialAssignmentPolicy.js';
const M = name => mongoose.model(name);
const oid = v => new mongoose.Types.ObjectId(sid(v));
const selectedIds = v => {
  if (!Array.isArray(v) || v.length > 5000 || v.some(id => !mongoose.isValidObjectId(sid(id))) || new Set(v.map(sid)).size !== v.length) throw badRequest('Select distinct valid product serials (maximum 5000).');
  return v.map(oid);
};
const lock = (id, fn) => withLock('serial:so:'+sid(id), fn);
const live = { $ne: 'VOID' };
export async function serialEligibleLines(order,session=null){
  if (order.civilImportKey) return []; // measured civil service quantities are not physical panel serials
  const items = await M('Item').find({_id:{$in:order.lines.map(l=>l.item)}}).select('isSerialTracked isProduct type uom').populate('uom','code').session(session).lean();
  const byItem=new Map(items.map(i=>[sid(i._id),i]));
  const uomIds=order.lines.map(l=>l.uom).filter(v=>mongoose.isValidObjectId(sid(v)));
  const uoms=await M('Uom').find({_id:{$in:uomIds}}).select('code').session(session).lean();
  const byUom=new Map(uoms.map(u=>[sid(u._id),u.code]));
  return order.lines.filter(l=>{const item=byItem.get(sid(l.item));return eligibleSerialLine(l,item,byUom.get(sid(l.uom))||item?.uom?.code||l.uom);});
}
export async function prepareSerialTracking(order, session) {
  if(!session)throw conflict('Serial allocation requires a database transaction.');
  order.serialTrackedLines=(await serialEligibleLines(order,session)).map(l=>l._id);
  order.serialTrackingVersion=1;
}
export async function initialiseSerials(order, session) {
  if (!order.serialTrackingVersion) return;
  if (!session) throw conflict('Serial allocation requires a database transaction.');
  const tracked=new Set((order.serialTrackedLines||[]).map(sid));
  const rows=await ProductSerial.find({salesOrder:order._id}).session(session).lean();
  if(rows.some(r=>r.numberingVersion===2&&sid(r.plant)!==sid(order.plant)))throw conflict('Plant cannot change after serial numbering has been reserved. Use an authorized order correction.');
  const byLine=new Map(order.lines.map(l=>[sid(l._id),l]));
  const obsolete=rows.filter(r=>r.state!=='VOID'&&(!tracked.has(sid(r.salesOrderLine))||sid(byLine.get(sid(r.salesOrderLine))?.item)!==sid(r.item)||sid(order.customer)!==sid(r.customer)||sid(order.plant)!==sid(r.plant)));
  if(obsolete.length){
    if(obsolete.some(r=>r.state!=='ALLOCATED'||r.workOrder||r.shipment||r.historicalEvidence))throw conflict('Cannot replace a product/customer/plant identity after serials have been issued. Review the order first.');
    const out=await ProductSerial.updateMany({_id:{$in:obsolete.map(r=>r._id)},state:'ALLOCATED',workOrder:null,shipment:null},{$set:{state:'VOID',voidedAt:new Date(),voidReason:'Order line or identity revised'}},{session});
    if(out.modifiedCount!==obsolete.length)throw conflict('Serials changed during order edit; retry.');
    for(const r of obsolete)r.state='VOID';
  }
  if (!tracked.size) return;
  if (!order.plant || !order.customer) throw conflict('A plant and customer are required before allocating product serials.');
  const plant=await M('Plant').findById(order.plant).select('code').session(session).lean();
  const series=serialSeries(rows,()=>serialPrefix(plant?.code,order.number,order.date||order.confirmedAt));
  let next=series.last;
  let total=0;
  for (const line of order.lines.filter(l=>tracked.has(sid(l._id)))) {
    const qty=unitCount(line.quantity);
    if (!qty || (total+=qty)>5000) throw conflict('Serial-tracked lines require whole units; maximum 5000 serials per order.');
    const existing=rows.filter(r=>sid(r.salesOrderLine)===sid(line._id));
    const active=existing.filter(r=>r.state!=='VOID');
    if (active.length>qty) {
      const remove=active.filter(r=>r.state==='ALLOCATED').sort((a,b)=>b.ordinal-a.ordinal).slice(0,active.length-qty);
      if(remove.length!==active.length-qty) throw conflict('Cannot reduce quantity below assigned serials.');
      const out=await ProductSerial.updateMany({_id:{$in:remove.map(r=>r._id)},state:'ALLOCATED'},{$set:{state:'VOID',voidedAt:new Date(),voidReason:'Order quantity reduced'}},{session});
      if(out.modifiedCount!==remove.length) throw conflict('Serial allocation changed; retry.');
    } else if(active.length<qty) {
      let ordinal=Math.max(0,...existing.map(r=>r.ordinal));
      const insert=Array.from({length:qty-active.length},()=>{
        ordinal++;
        const orderSequence=++next;
        return {number:serialNumber(series.prefix,orderSequence),numberingVersion:2,serialPrefix:series.prefix,orderSequence,plant:order.plant,salesOrder:order._id,salesOrderLine:line._id,item:line.item,customer:order.customer,ordinal,productName:line.productName||line.description,salesOrderNumber:order.number,state:'ALLOCATED'};
      });
      await ProductSerial.insertMany(insert,{session});
    }
  }
}
export async function orderSerials(order) {
  const rows=await ProductSerial.find({salesOrder:order._id}).sort({orderSequence:1,salesOrderLine:1,ordinal:1}).lean();
  const ids=[...new Set(rows.filter(r=>r.shipment).map(r=>sid(r.shipment)))];
  const woIds=[...new Set(rows.filter(r=>r.workOrder).map(r=>sid(r.workOrder)))];
  const [shipments,wos]=await Promise.all([
    ids.length?M('Shipment').find({_id:{$in:ids},salesOrder:order._id}).select('number status gateOut.at dispatchedAt transitStatus serialRequiresGateOut salesInvoiceNumber').lean():[],
    woIds.length?M('WorkOrder').find({_id:{$in:woIds},salesOrder:order._id}).select('number').lean():[]
  ]);
  const by=new Map(shipments.map(s=>[sid(s._id),s]));
  const lineBy=new Map((order.lines||[]).map((l,i)=>[sid(l._id),{lineNo:i+1,lineDescription:l.description||l.productName}]));
  const woBy=new Map(wos.map(w=>[sid(w._id),w.number]));
  return {enabled:Boolean(order.serialTrackingVersion),warrantyMonths:order.warrantyMonths??null,rows:rows.map(r=>({...r,...lineBy.get(sid(r.salesOrderLine)),workOrderNumber:woBy.get(sid(r.workOrder)),shipmentNumber:by.get(sid(r.shipment))?.number,invoiceNumber:by.get(sid(r.shipment))?.salesInvoiceNumber,warranty:warrantyView(order,by.get(sid(r.shipment)),r)}))};
}
async function workOrder(id, session) {
  if(!mongoose.isValidObjectId(id)) throw notFound('Work Order not found.');
  const wo=await M('WorkOrder').findById(id).session(session||null).lean();
  if(!wo) throw notFound('Work Order not found.');
  return wo;
}
const woFilter=wo=>({salesOrder:wo.salesOrder,salesOrderLine:wo.salesOrderLine,item:wo.item,plant:wo.plant});

// The exact SO line is resolved before saving. New WO and serial reservation commit together.
export async function saveWorkOrderWithSerials(input,actor){
  const data=input?.toObject?input.toObject({depopulate:true}):input;
  const WorkOrder=M('WorkOrder');
  if(!data.salesOrder)return new WorkOrder(data).save();
  return lock(data.salesOrder,()=>withTransaction(async session=>{
    const order=await M('SalesOrder').findById(data.salesOrder).session(session).lean();
    if(!order||['CANCELLED','CLOSED'].includes(order.status))throw conflict('Linked Sales Order is unavailable or closed.');
    const line=exactOrderLine(order.lines,data.item,data.salesOrderLine);
    if(!line)throw conflict('Select the exact Sales Order product line. Repeated product codes cannot be inferred.');
    await checkPanelLines([line], M('Item'), session);
    if(data.plant&&sid(data.plant)!==sid(order.plant))throw conflict('Work Order plant must match its Sales Order.');
    const wo=new WorkOrder({...data,plant:order.plant,salesOrderLine:line._id,salesOrderNumber:order.number});
    const other=await WorkOrder.find({salesOrder:order._id,salesOrderLine:line._id,status:{$ne:'CANCELLED'},productionStage:{$ne:'CANCELLED'}}).select('quantity').session(session).lean();
    if(other.reduce((n,w)=>n+Number(w.quantity||0),0)+Number(wo.quantity)>Number(line.quantity)+1e-9)throw conflict('Work Orders exceed the ordered quantity on this product line.');
    await wo.save({session});
    await autoAssignWorkOrderSerials({wo,order,actor,session});
    return wo;
  }));
}
export async function autoAssignWorkOrderSerials({wo,order,actor,session}){
  if(!session)throw conflict('Automatic assignment requires a database transaction.');
  if(!wo.salesOrder||!wo.salesOrderLine)return {assigned:0};
  if(!order)order=await M('SalesOrder').findById(wo.salesOrder).session(session).lean();
  if(!order||sid(order.plant)!==sid(wo.plant)||!exactOrderLine(order.lines,wo.item,wo.salesOrderLine))throw conflict('Work Order does not match its Sales Order product line.');
  if(!(order.serialTrackedLines||[]).some(id=>sid(id)===sid(wo.salesOrderLine)))return {assigned:0,untracked:true};
  const q=woFilter(wo);
  const assigned=await ProductSerial.find({...q,workOrder:wo._id,state:live}).session(session).lean();
  const available=await ProductSerial.find({...q,state:'ALLOCATED',workOrder:null,shipment:null}).session(session).lean();
  let selected;try{selected=serialAssignmentPlan({quantity:wo.quantity,assigned,available});}catch(err){throw conflict(err.message);}
  if(!selected.length)return {assigned:0};
  const out=await ProductSerial.updateMany({...q,_id:{$in:selected.map(r=>r._id)},state:'ALLOCATED',workOrder:null,shipment:null},{$set:{state:'ASSIGNED',workOrder:wo._id,assignedAt:new Date(),assignedBy:actor?._id}},{session});
  if(out.modifiedCount!==selected.length)throw conflict('Serial assignment changed; retry.');
  await recordAudit({action:'UPDATE',module:'production',entityType:'WorkOrder',entityId:wo._id,entityNumber:wo.number,actor,message:selected.length+' product serials automatically assigned'},session);
  return {assigned:selected.length};
}
export async function previewUnstartedWorkOrder(wo,session=null){
  if(!wo?.salesOrder||!wo.salesOrderLine||!isSafeExistingWorkOrder(wo))throw conflict('Existing Work Order needs manual serial reconciliation; production may already have started.');
  const order=await M('SalesOrder').findById(wo.salesOrder).session(session).lean();
  if(!order||sid(order.plant)!==sid(wo.plant)||!exactOrderLine(order.lines,wo.item,wo.salesOrderLine))throw conflict('Exact Sales Order line or plant is missing.');
  if(!(order.serialTrackedLines||[]).some(id=>sid(id)===sid(wo.salesOrderLine)))return {untracked:true,needed:0};
  const assigned=await ProductSerial.find({...woFilter(wo),workOrder:wo._id,state:live}).session(session).lean();
  if(assigned.length===Number(wo.quantity))return {needed:0};
  const evidence=await M('Inspection').exists({referenceType:'WorkOrder',referenceId:wo._id}).session(session);
  const output=await M('ProductionEntry').exists({workOrder:wo._id}).session(session);
  const issue=await M('MaterialIssue').exists({workOrder:wo._id}).session(session);
  if(evidence||output||issue)throw conflict('Existing production, quality or material evidence requires manual reconciliation.');
  const available=await ProductSerial.find({...woFilter(wo),state:'ALLOCATED',workOrder:null,shipment:null}).session(session).lean();
  const selection=serialAssignmentPlan({quantity:wo.quantity,assigned,available});
  return {needed:selection.length,numbers:selection.map(r=>r.number)};
}
export async function reconcileUnstartedWorkOrder(id,actor){
  const first=await workOrder(id);
  if(!first.salesOrder||!isSafeExistingWorkOrder(first))throw conflict('Existing Work Order needs manual serial reconciliation; production may already have started.');
  return lock(first.salesOrder,()=>withTransaction(async session=>{
    const wo=await workOrder(id,session);
    await previewUnstartedWorkOrder(wo,session);
    return autoAssignWorkOrderSerials({wo,actor,session});
  }));
}
export async function workOrderSerials(id) {
  const wo=await workOrder(id);
  if(!wo.salesOrder||!wo.salesOrderLine) return {rows:[],eligible:[],quantity:wo.quantity};
  const q=woFilter(wo);
  const [rows,eligible]=await Promise.all([ProductSerial.find({...q,workOrder:wo._id,state:live}).sort({ordinal:1}).lean(),ProductSerial.find({...q,state:'ALLOCATED',workOrder:null}).sort({ordinal:1}).lean()]);
  return {rows,eligible,quantity:wo.quantity,editable:rows.length<Number(wo.quantity)&&!wo.qcApprovedAt&&!['CANCELLED','CLOSED','COMPLETED'].includes(wo.status)};
}
export async function assignWorkOrderSerials({id,serialIds,actor}) {
  const first=await workOrder(id);
  if(!first.salesOrder||!first.salesOrderLine) throw conflict('Link the Work Order to its exact Sales Order line first.');
  const ids=selectedIds(serialIds);
  if(!ids.length) throw badRequest('Select at least one serial.');
  return lock(first.salesOrder,()=>withTransaction(async session=>{
    const wo=await workOrder(id,session);
    if(wo.qcApprovedAt||['CANCELLED','CLOSED','COMPLETED'].includes(wo.status)) throw conflict('The Work Order is already approved or closed.');
    const q=woFilter(wo);
    const active=await ProductSerial.countDocuments({...q,workOrder:wo._id,state:live}).session(session);
    const available=await ProductSerial.countDocuments({...q,_id:{$in:ids},state:'ALLOCATED',workOrder:null}).session(session);
    if(available!==ids.length||active+ids.length>Number(wo.quantity)) throw conflict('Serials are no longer available, are on another line, or exceed the Work Order quantity.');
    const out=await ProductSerial.updateMany({...q,_id:{$in:ids},state:'ALLOCATED',workOrder:null},{$set:{state:'ASSIGNED',workOrder:wo._id,assignedAt:new Date(),assignedBy:actor._id}},{session});
    if(out.modifiedCount!==ids.length) throw conflict('Serial assignment changed; retry.');
    await recordAudit({action:'UPDATE',module:'production',entityType:'WorkOrder',entityId:wo._id,entityNumber:wo.number,actor,message:ids.length+' product serials assigned',session});
    return {assigned:ids.length};
  }));
}
async function shipmentById(id,session) {
  if(!mongoose.isValidObjectId(id)) throw notFound('Shipment not found.');
  const sh=await M('Shipment').findById(id).session(session||null).lean();
  if(!sh||!sh.salesOrder) throw notFound('Sales Order shipment not found.');
  return sh;
}
async function shipmentCandidates(sh,session) {
  const keys=[...new Set(sh.lines.map(l=>sid(l.salesOrderLine)))];
  const so=await M('SalesOrder').findOne({_id:sh.salesOrder,plant:sh.plant}).select('serialTrackedLines serialTrackingVersion').session(session||null).lean();
  if(!so) throw notFound('Linked Sales Order not available.');
  const tracked=new Set((so.serialTrackedLines||[]).map(sid).filter(k=>keys.includes(k)));
  const all=await ProductSerial.find({salesOrder:sh.salesOrder,plant:sh.plant,salesOrderLine:{$in:keys.map(oid)},state:live}).session(session||null).lean();
  return {all,tracked,available:all.filter(r=>r.state==='ASSIGNED'&&!r.shipment)};
}
// Only accepted PDI evidence for the exact Work Order counts. Keep serial ids,
 // not display names, as the identity throughout dispatch and billing.
async function qualityEligible(sh, available, session) {
  const woIds=[...new Set(available.map(r=>sid(r.workOrder)).filter(Boolean))];
  if(!woIds.length)return [];
  const reports=await M('Inspection').find({referenceType:'WorkOrder',referenceId:{$in:woIds},stage:'FINAL',status:'POSTED',verdict:{$in:['PASS','PARTIAL']}}).select('referenceId reports').session(session||null).lean();
  const reservations=await M('Shipment').find({_id:{$ne:sh._id},salesOrder:sh.salesOrder,plant:sh.plant,status:{$in:['DRAFT','PENDING_APPROVAL','APPROVED','POSTED','COMPLETED']},productSerials:{$in:available.map(r=>r._id)}}).select('productSerials').session(session||null).lean();
  const covered=new Set(reports.flatMap(i=>(i.reports||[]).filter(r=>r.type==='PDI'&&r.file).flatMap(r=>(r.productSerials||[]).map(id=>sid(i.referenceId)+'|'+sid(id)))));
  const reserved=new Set(reservations.flatMap(r=>(r.productSerials||[]).map(sid)));
  return available.filter(r=>covered.has(sid(r.workOrder)+'|'+sid(r._id))&&!reserved.has(sid(r._id)));
}
export async function shipmentSerials(id) {
  const sh=await shipmentById(id);
  const {all,tracked,available}=await shipmentCandidates(sh);
  const selected=new Set((sh.productSerials||[]).map(sid));
  const allocations=new Set(sh.lines.flatMap(l=>(l.allocations||[]).map(a=>sid(l.salesOrderLine)+'|'+sid(a.workOrder))));
  const eligible=await qualityEligible(sh,available.filter(r=>allocations.has(sid(r.salesOrderLine)+'|'+sid(r.workOrder))),null);
  const plan=qualitySerialPlan(sh.lines,eligible,tracked);
  const inherited=!selected.size&&!plan.issue&&plan.rows.length>0;
  const editable=['DRAFT','PENDING_APPROVAL','APPROVED'].includes(sh.status)&&!sh.clearance?.at&&!sh.serialSelectionLockedAt&&!inherited;
  return {editable, inherited, issue: !selected.size?plan.issue:null, trackedLines:[...tracked],selected:[...selected],rows:inherited?plan.rows:all.filter(r=>selected.has(sid(r._id))),eligible};
}
export async function selectShipmentSerials({id,serialIds,actor}) {
  const first=await shipmentById(id), ids=selectedIds(serialIds);
  return withLock('dispatch:so:'+sid(first.salesOrder),()=>withTransaction(async session=>{
    const sh=await shipmentById(id,session);
    if(!['DRAFT','PENDING_APPROVAL','APPROVED'].includes(sh.status)||sh.clearance?.at||sh.serialSelectionLockedAt) throw conflict('Serial selection is locked after clearance or dispatch.');
    // Share the order write fence with invoice posting to prevent two concurrent reservations.
    await M('SalesOrder').collection.updateOne({_id:sh.salesOrder,plant:sh.plant},{$inc:{billingPostingVersion:1}},{session});
    const {available,tracked}=await shipmentCandidates(sh,session);
    const verified=await qualityEligible(sh,available,session);
    const rows=verified.filter(r=>ids.some(id=>sid(id)===sid(r._id)));
    if(rows.length!==ids.length) throw conflict('One or more serials are not available or are not confirmed on an accepted final PDI.');
    const issue=validateShipmentSerials(sh.lines,rows,tracked);
    if(issue) throw conflict(issue);
    if(ids.length&&await M('Shipment').exists({_id:{$ne:sh._id},salesOrder:sh.salesOrder,status:{$in:['DRAFT','PENDING_APPROVAL','APPROVED','POSTED','COMPLETED']},productSerials:{$in:ids}}).session(session)) throw conflict('A selected serial is already on another shipment.');
    const out=await M('Shipment').updateOne({_id:sh._id,status:sh.status,'clearance.at':null,serialSelectionLockedAt:null},{$set:{productSerials:ids}},{session});
    if(!out.matchedCount) throw conflict('Shipment changed; retry.');
    await recordAudit({action:'UPDATE',module:'dispatch',entityType:'Shipment',entityId:sh._id,entityNumber:sh.number,actor,message:ids.length+' physical serials selected',session});
    return {selected:ids.length};
  }));
}
async function shipmentSelection(sh,session) {
  const {tracked,available}=await shipmentCandidates(sh,session);
  if(!tracked.size)return [];
  const eligible=await qualityEligible(sh,available,session);
  const ids=(sh.productSerials||[]).map(sid);
  if(!ids.length){
    const plan=qualitySerialPlan(sh.lines,eligible,tracked);
    if(plan.issue)throw conflict(plan.issue);
    return plan.rows;
  }
  const rows=eligible.filter(r=>ids.includes(sid(r._id)));
  if(rows.length!==ids.length)throw conflict('Shipment serials no longer match accepted Quality reports or are reserved elsewhere.');
  const problem=validateShipmentSerials(sh.lines,rows,tracked);if(problem)throw conflict(problem);
  return rows;
}
export async function selectedSerialSnapshot(sh,session){
  let rows;
  if(['POSTED','COMPLETED'].includes(sh.status)){
    // Older dispatch flows post the challan before billing. These units have
    // already been claimed and must be invoiced with exactly the same ids.
    const {all,tracked}=await shipmentCandidates(sh,session);
    if(!tracked.size)return [];
    const ids=(sh.productSerials||[]).map(sid);
    rows=all.filter(r=>r.state==='SHIPPED'&&sid(r.shipment)===sid(sh._id));
    if(rows.length!==ids.length||rows.some(r=>!ids.includes(sid(r._id))))throw conflict('Dispatched serial records do not match this shipment. Reconcile before billing.');
    const problem=validateShipmentSerials(sh.lines,rows.map(r=>({...r,state:'ASSIGNED',shipment:null})),tracked);
    if(problem)throw conflict(problem);
  }else rows=await shipmentSelection(sh,session);
  return rows.map(r=>({serial:r._id,number:r.number,productName:r.productName,soLine:r.salesOrderLine,workOrder:r.workOrder}));
}
export async function claimShipmentSerials({sh,lines,session,now}) {
  if(!session) throw conflict('Serial dispatch requires a database transaction.');
  await M('SalesOrder').collection.updateOne({_id:sh.salesOrder,plant:sh.plant},{$inc:{billingPostingVersion:1}},{session});
  const rows=await shipmentSelection({...((sh.toObject&&sh.toObject())||sh),lines},session);
  if(!rows.length)return;
  if(!(sh.productSerials||[]).length){
    if(sh.serialSelectionLockedAt)throw conflict('The invoice serial selection is locked but missing.');
    const out=await M('Shipment').updateOne({_id:sh._id,serialSelectionLockedAt:null},{$set:{productSerials:rows.map(r=>r._id)}},{session});
    if(!out.matchedCount)throw conflict('Shipment serial selection changed; refresh.');
  }
  const out=await ProductSerial.updateMany({_id:{$in:rows.map(r=>r._id)},salesOrder:sh.salesOrder,plant:sh.plant,state:'ASSIGNED',shipment:null},{$set:{state:'SHIPPED',shipment:sh._id,shippedAt:now}},{session});
  if(out.modifiedCount!==rows.length) throw conflict('A serial was dispatched elsewhere. Refresh the shipment.');
}
