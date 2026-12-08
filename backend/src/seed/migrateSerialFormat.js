// Renumber only generated, unpublished allocations. No historical physical serial is inferred.
import '../tenancy/plantScope.js';
import '../models/index.js';
import mongoose from 'mongoose';
import {connectDb,withTransaction,supportsTransactions} from '../config/db.js';
import {applySalesUpgrade} from '../models/salesUpgrade.js';
import {ProductSerial} from '../models/productSerial.js';
import {serialPrefix,serialNumber,serialSeries,isLegacyGenerated,isUnissuedLegacy} from '../services/productSerialNumber.js';
const args=process.argv.slice(2),apply=args.includes('--apply');
const flag=k=>{const i=args.indexOf('--'+k);return i<0?undefined:args[i+1];};
const M=n=>mongoose.model(n);
const assert=(ok,msg)=>{if(!ok)throw Error(msg);};
const opts={skipPlantScope:true,skipOwnerScope:true,skipDivisionScope:true};
async function plan(order,session=null){
  const rows=await ProductSerial.find({salesOrder:order._id}).setOptions(opts).session(session).lean();
  const old=rows.filter(r=>isLegacyGenerated(r,order.number));
  const eligible=old.filter(r=>isUnissuedLegacy(r,order.number));
  if(!eligible.length)return {changes:[],protected:old.length};
  const plant=await M('Plant').findById(order.plant).select('code').session(session).lean();
  const {prefix,last}=serialSeries(rows,()=>serialPrefix(plant?.code,order.number,order.date||order.confirmedAt));
  const ids=eligible.map(r=>r._id),numbers=eligible.map(r=>r.number);
  // Conservative: any document reference blocks the entire order's renumbering.
  // The MongoDB driver does not support concurrent operations in one transaction.
  const shipment=await M('Shipment').collection.findOne({productSerials:{$in:ids}},{session,projection:{_id:1}});
  const inspection=await M('Inspection').collection.findOne({$or:[{'reports.productSerials':{$in:ids}},{'reports.serialNumbers':{$in:numbers}}]},{session,projection:{_id:1}});
  const invoice=await M('SalesInvoice').collection.findOne({$or:[{'soBilling.productSerials.serial':{$in:ids}},{'soBilling.productSerials.number':{$in:numbers}},{'lines.serialNo':{$in:numbers}}]},{session,projection:{_id:1}});
  const challan=await M('DeliveryChallan').collection.findOne({'lines.serialNo':{$in:numbers}},{session,projection:{_id:1}});
  if(shipment||inspection||invoice||challan)return {changes:[],protected:old.length,reason:'A shipment, inspection, invoice or challan references an old serial.'};
  const lineIndex=new Map((order.lines||[]).map((l,i)=>[String(l._id),i]));
  assert(eligible.every(r=>lineIndex.has(String(r.salesOrderLine))),'A serial no longer has its original SO line.');
  eligible.sort((a,b)=>lineIndex.get(String(a.salesOrderLine))-lineIndex.get(String(b.salesOrderLine))||a.ordinal-b.ordinal);
  const changes=eligible.map((r,i)=>({id:r._id,old:r.number,next:serialNumber(prefix,last+i+1),prefix,sequence:last+i+1}));
  const clash=await ProductSerial.collection.findOne({$or:[{number:{$in:changes.map(c=>c.next)}},{previousNumber:{$in:changes.map(c=>c.next)}}]},{session,projection:{_id:1}});
  assert(!clash,'A proposed number already exists; no changes made for this order.');
  return {changes,protected:old.length-eligible.length};
}
async function main(){
  applySalesUpgrade();
  if(apply)assert(args.includes('--confirm-unissued')&&flag('database'),'Apply requires --database NAME --confirm-unissued. Confirm all eligible old labels are unpublished, or limit using --order.');
  await connectDb();
  if(apply){assert(flag('database')===mongoose.connection.name,'Database name mismatch.');assert(await supportsTransactions(),'Replica-set transactions required.');await ProductSerial.init();}
  const query={deletedAt:null,...(flag('order')?{number:flag('order')}:{})};
  const summary={orders:0,proposed:0,protected:0,changed:0,review:0};
  for await(const order of M('SalesOrder').find(query).select('number plant date confirmedAt lines').setOptions(opts).lean().cursor()){
    if(!await ProductSerial.exists({salesOrder:order._id,number:/^PS\//}).setOptions(opts))continue;
    summary.orders++;
    try{
      const p=await plan(order);
      summary.proposed+=p.changes.length;summary.protected+=p.protected;
      console.log(JSON.stringify({order:order.number,protected:p.protected,reason:p.reason,changes:p.changes.map(c=>({from:c.old,to:c.next}))}));
      if(!apply||!p.changes.length)continue;
      const count=await withTransaction(async session=>{
        const fresh=await M('SalesOrder').findById(order._id).setOptions(opts).select('number plant date confirmedAt lines').session(session).lean();
        assert(fresh,'SO no longer exists.');
        const current=await plan(fresh,session);
        assert(JSON.stringify(current.changes)===JSON.stringify(p.changes),'Serial mapping changed since preview; retry.');
        // The internal _id and all foreign keys stay unchanged. Bypass immutable number only here.
        for(const c of current.changes){
          const out=await ProductSerial.collection.updateOne({_id:c.id,salesOrder:order._id,number:c.old,state:'ALLOCATED',workOrder:null,shipment:null,assignedAt:null,shippedAt:null,historicalEvidence:null,previousNumber:null},{$set:{number:c.next,previousNumber:c.old,renumberedAt:new Date(),numberingVersion:2,serialPrefix:c.prefix,orderSequence:c.sequence}},{session});
          assert(out.modifiedCount===1,'A serial was issued or changed; transaction rolled back.');
        }
        return current.changes.length;
      });
      summary.changed+=count;
    }catch(err){summary.review++;console.error(JSON.stringify({order:order.number,error:err.message}));}
  }
  console.log(JSON.stringify({mode:apply?'APPLY':'DRY_RUN',database:mongoose.connection.name,summary}));
  if(summary.review)process.exitCode=2;
}
try{await main();}catch(err){console.error(err.message);process.exitCode=1;}finally{await mongoose.disconnect();}
