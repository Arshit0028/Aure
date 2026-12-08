import '../tenancy/plantScope.js';
import '../models/index.js';
import mongoose from 'mongoose';
import {connectDb} from '../config/db.js';
import {applySalesUpgrade} from '../models/salesUpgrade.js';
import {ProductSerial} from '../models/productSerial.js';
import {previewUnstartedWorkOrder,reconcileUnstartedWorkOrder} from '../services/productSerials.js';
const args=process.argv.slice(2),apply=args.includes('--apply');
const flag=k=>{const i=args.indexOf('--'+k);return i<0?undefined:args[i+1];};
const M=n=>mongoose.model(n),S=v=>String(v?._id??v??'');
try{
 applySalesUpgrade();
 if(apply&&(!args.includes('--confirm-unissued')||!flag('database')))throw Error('Apply requires --confirm-unissued and --database NAME. Verify physical labels and pause production first.');
 await connectDb();
 if(apply&&flag('database')!==mongoose.connection.name)throw Error('Database name mismatch.');
 const summary={eligible:0,assigned:0,review:0,already:0,untracked:0};
 const filter={salesOrder:{$ne:null},status:{$nin:['CANCELLED','CLOSED']},...(flag('wo')?{number:flag('wo')}:{})};
 for await(const wo of M('WorkOrder').find(filter).sort({createdAt:1,_id:1}).lean().cursor()){
  try{
   const so=await M('SalesOrder').findById(wo.salesOrder).select('serialTrackedLines serialTrackingVersion').lean();
   if(!so||!wo.salesOrderLine){summary.review++;console.log(wo.number,'REVIEW: exact SO line missing');continue;}
   if(!so.serialTrackingVersion){summary.review++;console.log(wo.number,'REVIEW: run SO serial backfill first');continue;}
   if(!(so.serialTrackedLines||[]).some(id=>S(id)===S(wo.salesOrderLine))){summary.untracked++;continue;}
   const count=await ProductSerial.countDocuments({workOrder:wo._id,state:{$ne:'VOID'}});
   if(count===Number(wo.quantity)){summary.already++;continue;}
   const p=await previewUnstartedWorkOrder(wo);
   if(!p.needed)continue;
   summary.eligible++;console.log(JSON.stringify({wo:wo.number,action:'PENDING_ASSIGNMENT',count:p.needed,numbers:p.numbers}));
   if(apply){const out=await reconcileUnstartedWorkOrder(wo._id);summary.assigned+=out.assigned;}
  }catch(err){summary.review++;console.error(wo.number,err.message);}
 }
 console.log(JSON.stringify({mode:apply?'APPLY':'DRY_RUN',database:mongoose.connection.name,summary}));if(summary.review)process.exitCode=2;
}catch(err){console.error(err.message);process.exitCode=1;}finally{await mongoose.disconnect();}
