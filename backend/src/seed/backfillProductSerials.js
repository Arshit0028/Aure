// Never infer a historical nameplate or dispatch date from a quantity.
import '../tenancy/plantScope.js';
import '../models/index.js';
import mongoose from 'mongoose';
import { readFile } from 'node:fs/promises';
import { connectDb, withTransaction } from '../config/db.js';
import { applySalesUpgrade } from '../models/salesUpgrade.js';
import { ProductSerial } from '../models/productSerial.js';
import { prepareSerialTracking, initialiseSerials } from '../services/productSerials.js';
import { sid, unitCount, actualDispatch, warrantyView } from '../services/productSerialPolicy.js';
const args=process.argv.slice(2);
const flag=n=>{const i=args.indexOf('--'+n);return i>=0?args[i+1]:undefined;};
const apply=args.includes('--apply');
const manifestFile=flag('manifest');
const M=n=>mongoose.model(n);
const statuses=['POSTED','COMPLETED'];
const same=(a,b)=>sid(a)===sid(b);
const expect=(ok,msg)=>{if(!ok)throw Error(msg);};
const isId=v=>mongoose.isValidObjectId(sid(v));
const tally=(map,k,n=1)=>map.set(k,(map.get(k)||0)+n);
async function plan(so,entry,session=null){
  const existing=await ProductSerial.find({salesOrder:so._id}).session(session).lean();
  if(so.serialTrackingVersion||existing.length)return {kind:'SKIP_ALREADY_TRACKED',count:existing.length};
  expect(so.plant&&so.customer,'Missing verified plant or customer.');
  const wos=await M('WorkOrder').find({salesOrder:so._id}).session(session).lean();
  const ships=await M('Shipment').find({salesOrder:so._id}).session(session).lean();
  const invoices=await M('SalesInvoice').exists({salesOrder:so._id,status:{$nin:['CANCELLED','VOID']}}).session(session);
  if(!entry){
    if(wos.length||ships.length||invoices||so.status==='CLOSED'||so.lines.some(l=>Number(l.deliveredQty)>0))return {kind:'REVIEW_HISTORICAL',reason:'Existing manufacturing or commercial evidence; supply verified manifest.'};
    return {kind:'SAFE_NEW_ALLOCATION'};
  }
  expect(typeof entry.evidence==='string'&&entry.evidence.trim().length>=10,'Evidence reference required.');
  expect(Array.isArray(entry.units)&&entry.units.length>0&&entry.units.length<=5000,'Supply 1–5000 physical unit records.');
  const months=entry.warrantyMonths;
  expect(Number.isInteger(months)&&months>=0&&months<=1200,'Verified SO warranty months required (0 for no warranty).');
  expect(so.warrantyMonths==null||so.warrantyMonths===months,'Warranty period disagrees with SO.');
  const seen=new Set(),byLine=new Map(),byWo=new Map(),byAllocation=new Map(),shipRows=new Map(),rows=[];
  for(const u of entry.units){
    expect(typeof u.number==='string'&&u.number.trim()===u.number&&u.number.length>0&&u.number.length<=160&&!seen.has(u.number.toUpperCase()),'Duplicate or invalid physical serial.');
    seen.add(u.number.toUpperCase());
    expect(isId(u.line),'Invalid SO line.');
    const line=so.lines.id(u.line);expect(line,'Serial line not on this SO.');
    expect(unitCount(line.quantity),'Serial line is not whole units.');
    const wo=u.workOrder?wos.find(w=>same(w._id,u.workOrder)):null;
    if(u.workOrder)expect(wo&&same(wo.plant,so.plant)&&same(wo.salesOrderLine,line._id)&&same(wo.item,line.item),'WO does not match SO line and plant.');
    const sh=u.shipment?ships.find(s=>same(s._id,u.shipment)):null;
    if(u.shipment){
      expect(wo&&sh&&same(sh.plant,so.plant)&&statuses.includes(sh.status)&&actualDispatch(sh),'Shipment lacks verified actual dispatch evidence.');
      expect(sh.lines.some(l=>same(l.salesOrderLine,line._id)&&(l.allocations||[]).some(a=>same(a.workOrder,wo._id))),'Shipment allocation does not match serial WO and line.');
      tally(byAllocation,sid(sh._id)+'|'+sid(line._id)+'|'+sid(wo._id));
    }
    if(wo)tally(byWo,sid(wo._id));
    tally(byLine,sid(line._id));
    const row={_id:new mongoose.Types.ObjectId(),number:u.number,plant:so.plant,customer:so.customer,salesOrder:so._id,salesOrderNumber:so.number,salesOrderLine:line._id,item:line.item,productName:line.productName||line.description,ordinal:byLine.get(sid(line._id)),workOrder:wo?._id,shipment:sh?._id,state:sh?'SHIPPED':wo?'ASSIGNED':'ALLOCATED',shippedAt:sh?actualDispatch(sh):undefined,historicalEvidence:entry.evidence.trim().slice(0,1000)};
    rows.push(row);
    if(sh){const k=sid(sh._id);if(!shipRows.has(k))shipRows.set(k,[]);shipRows.get(k).push(row._id);}
  }
  for(const line of so.lines)if(byLine.has(sid(line._id)))expect(byLine.get(sid(line._id))===Number(line.quantity),'Incomplete unit coverage for SO line '+sid(line._id));
  for(const wo of wos)if(byWo.has(sid(wo._id)))expect(byWo.get(sid(wo._id))<=Number(wo.quantity),'Serial count exceeds WO quantity.');
  for(const sh of ships.filter(s=>statuses.includes(s.status)))for(const line of sh.lines||[])if(byLine.has(sid(line.salesOrderLine))){
    expect((line.allocations||[]).length&&line.allocations.reduce((n,a)=>n+Number(a.quantity),0)===Number(line.quantity),'Incomplete shipment allocations.');
    for(const a of line.allocations)expect(byAllocation.get(sid(sh._id)+'|'+sid(line.salesOrderLine)+'|'+sid(a.workOrder))===Number(a.quantity),'Shipment serial count does not match dispatch quantity.');
  }
  expect(!(await ProductSerial.exists({number:{$in:rows.map(r=>r.number)}}).session(session)),'A supplied serial already exists on another order.');
  return {kind:'VERIFIED_MANIFEST',rows,shipRows,months,lines:[...byLine.keys()],count:rows.length};
}
async function main(){
  const entries=manifestFile?JSON.parse(await readFile(manifestFile,'utf8')):[];
  expect(Array.isArray(entries),'Manifest must be an array.');
  const manifest=new Map();
  for(const e of entries){expect(typeof e.orderNumber==='string'&&!manifest.has(e.orderNumber),'Duplicate or missing orderNumber.');manifest.set(e.orderNumber,e);}
  applySalesUpgrade();
  await connectDb();
  if(apply){expect(flag('database')===mongoose.connection.name,'--apply requires --database matching the connected database name.');await ProductSerial.init();}
  const query={deletedAt:null,confirmedAt:{$ne:null},status:{$ne:'CANCELLED'},...(flag('order')?{number:flag('order')}:{})};
  const summary={};const found=new Set();
  for await(const raw of M('SalesOrder').find(query).sort({_id:1}).cursor()){
    const entry=manifest.get(raw.number);if(entry)found.add(raw.number);
    try{
      const p=await plan(raw,entry);console.log(JSON.stringify({order:raw.number,action:p.kind,count:p.count,reason:p.reason}));
      tallyObject(summary,p.kind);
      if(!apply||!['SAFE_NEW_ALLOCATION','VERIFIED_MANIFEST'].includes(p.kind))continue;
      await withTransaction(async session=>{
        const so=await M('SalesOrder').findOne({_id:raw._id,status:raw.status,confirmedAt:raw.confirmedAt,updatedAt:raw.updatedAt}).session(session);
        expect(so,'Order changed since preview; retry.');
        const fresh=await plan(so,entry,session);expect(fresh.kind===p.kind,'Evidence changed since preview; retry.');
        if(fresh.kind==='SAFE_NEW_ALLOCATION'){
          await prepareSerialTracking(so,session);await so.save({session});await initialiseSerials(so,session);
        }else{
          so.serialTrackingVersion=1;so.serialTrackedLines=fresh.lines;so.warrantyMonths=fresh.months;
          await so.save({session});
          await ProductSerial.insertMany(fresh.rows,{session});
          for(const [id,ids] of fresh.shipRows){
            const out=await M('Shipment').updateOne({_id:id,salesOrder:so._id,productSerials:{$size:0}},{$set:{productSerials:ids}},{session});
            expect(out.matchedCount===1,'Shipment already has serials or changed; no data changed.');
          }
        }
      });
      tallyObject(summary,'APPLIED');
    }catch(err){console.error(JSON.stringify({order:raw.number,action:'REVIEW',reason:err.message}));tallyObject(summary,'REVIEW');}
  }
  for(const number of manifest.keys())if(!found.has(number)){console.error(JSON.stringify({order:number,action:'REVIEW',reason:'Confirmed order not found in selected data.'}));tallyObject(summary,'REVIEW');}
  console.log(JSON.stringify({mode:apply?'APPLY':'DRY_RUN',database:mongoose.connection.name,summary}));
  if(summary.REVIEW||summary.REVIEW_HISTORICAL)process.exitCode=2;
}
function tallyObject(o,k){o[k]=(o[k]||0)+1;}
try{await main();}catch(err){console.error(err.message);process.exitCode=1;}finally{await mongoose.disconnect();}
