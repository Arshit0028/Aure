import mongoose from 'mongoose';
import { ProductSerial } from '../models/productSerial.js';
import { orderSerials } from './productSerials.js';
import { notify } from './salesNotifications.js';
import { resolveRecipients } from './notifications/recipients.js';
import { conflict } from '../utils/errors.js';
const M=n=>mongoose.model(n);
const role=u=>(u?.roleCodes||[]).some(r=>['ADMIN','MANAGEMENT'].includes(r));
export async function warrantyRegister({actor,after,limit=50,search=''}) {
  if(!role(actor)) throw Object.assign(new Error('Management and Admin only.'),{status:403,statusCode:403,expose:true});
  const n=Math.max(1,Math.min(100,Number(limit)||50));
  const q={deletedAt:null,serialTrackingVersion:{$ne:null}};
  if(after){if(!mongoose.isValidObjectId(after)) throw conflict('Invalid page cursor.');q._id={$gt:after};}
  if(search){const rx=new RegExp(String(search).slice(0,100).replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'i');const ids=await ProductSerial.distinct('salesOrder',{$or:[{number:rx},{previousNumber:rx}]});q.$or=[{number:rx},{_id:{$in:ids}}];}
  const orders=await M('SalesOrder').find(q).select('number status warrantyMonths serialTrackingVersion customer owner plant').populate('customer','name').sort({_id:1}).limit(n+1).lean();
  const page=orders.slice(0,n),rows=[];
  for(const order of page){const data=await orderSerials(order);for(const row of data.rows)rows.push({...row,customerName:order.customer?.name||'',orderStatus:order.status});}
  return {rows,next:orders.length>n?String(page.at(-1)._id):null};
}
export async function scanWarrantyReminders({now=new Date()}={}){
  const orders=M('SalesOrder').find({deletedAt:null,status:'CLOSED',warrantyMonths:{$gt:0},serialTrackingVersion:{$ne:null}}).select('number status warrantyMonths serialTrackingVersion owner plant').lean().cursor();
  let sent=0;
  for await(const order of orders){
    if(!order.plant||!order.owner) continue;
    const result=await orderSerials(order);
    const due=result.rows.filter(r=>r.state==='SHIPPED'&&r.warranty?.end&&+new Date(r.warranty.end)>+now&&+new Date(r.warranty.end)-+now<=30*86400000&&!r.warrantyReminderAt);
    if(!due.length)continue;
    const audience=await resolveRecipients({to:[order.owner]},{plant:order.plant});
    if(!audience.to.length)continue;
    for(const row of due){
      const claim=await ProductSerial.updateOne({_id:row._id,warrantyReminderAt:null,state:'SHIPPED'},{$set:{warrantyReminderAt:now}});
      if(!claim.modifiedCount)continue;
      const out=await notify({recipients:audience.to.map(u=>u._id),type:'WARRANTY_EXPIRING',module:'sales',title:row.number+' — warranty expiring',body:'Warranty ends '+new Date(row.warranty.end).toISOString().slice(0,10)+'. SO '+order.number,entityType:'SalesOrder',entityId:order._id,entityNumber:order.number,link:'/sales/orders/'+order._id,dedupeKey:'warranty:'+row._id});
      if(!out.length)await ProductSerial.updateOne({_id:row._id,warrantyReminderAt:now},{$unset:{warrantyReminderAt:1}});
      else sent++;
    }
  }
  return {sent};
}
let timer,running=false;
export function startWarrantyReminderTimer(){
  if(timer||String(process.env.WARRANTY_REMINDERS||'').toLowerCase()==='off')return timer;
  const tick=async()=>{if(running)return;running=true;try{await scanWarrantyReminders();}catch(err){console.error('[warranty reminders]',err.message);}finally{running=false;}};
  timer=setInterval(tick,3600000);timer.unref?.();setTimeout(tick,30000).unref?.();return timer;
}
