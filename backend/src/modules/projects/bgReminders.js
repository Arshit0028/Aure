import mongoose from 'mongoose';
import { createHash } from 'node:crypto';
import { catalogueIsolationEnabled, NATIONAL_CODE } from '../../tenancy/cataloguePolicy.js';
import { usersWithPermission } from '../../services/notifications/recipients.js';
import { NationalProject, NationalProjectDocument } from '../../models/nationalProject.js';

// IST calendar days rather than floating UTC hours; one notification per
// approved revision, recipient, and urgency band, even after it is read.
const day=86400000, ist=19800000;
const calendarDay=d=>Math.floor((+new Date(d)+ist)/day);
export function expiryBand(expiry,now=new Date()){
 const days=calendarDay(expiry)-calendarDay(now);
 if(!Number.isFinite(days)||days>30)return null;
 return {days,band:days<0?'EXPIRED':days===0?'DUE':days<=7?'7_DAYS':'30_DAYS'};
}
export async function scanProjectBgReminders({now=new Date()}={}){
 if(!catalogueIsolationEnabled())return 0;
 const plant=await mongoose.model('Plant').findOne({code:NATIONAL_CODE,isActive:{$ne:false}}).select('_id').lean();
 const Notification=mongoose.models.SalesNotification;
 if(!plant||!Notification)return 0;
 // Select latest approved revision per BG identity before evaluating expiry.
 const cursor=NationalProjectDocument.aggregate([
  {$match:{plant:plant._id,kind:'BG',status:'APPROVED'}},
  {$sort:{revision:-1}},
  {$group:{_id:{project:'$project',key:'$documentKey'},doc:{$first:{_id:'$_id',project:'$project',validityDate:'$validityDate',bgNumber:'$bgNumber'}}}},
  {$match:{'doc.validityDate':{$lte:new Date(+now+31*day)}}}
 ]).cursor({batchSize:100});
 const permitted=new Set((await usersWithPermission('projects.read')).map(u=>String(u._id)));
 let count=0;
 for await(const {doc} of cursor){
  const expiry=expiryBand(doc.validityDate,now);if(!expiry)continue;
  const project=await NationalProject.findOne({_id:doc.project,plant:plant._id,status:{$ne:'CLOSED'}}).select('number manager approvalMatrix.approvers').lean();
  if(!project)continue;
  const ids=[...new Set([project.manager,...(project.approvalMatrix?.approvers||[])].filter(Boolean).map(String))].filter(x=>permitted.has(x));
  if(!ids.length)continue;
  const assigned=await mongoose.model('UserPlantAccess').find({user:{$in:ids},$or:[{plants:plant._id},{allPlants:true}]}).select('user').lean();
  for(const {user} of assigned){
   const key='project-bg:'+doc._id+':'+expiry.band;
   const _id=new mongoose.Types.ObjectId(createHash('sha256').update(String(user)+'|'+key).digest('hex').slice(0,24));
   const urgent=expiry.days<=0;
   // No user-global websocket/mobile push: a multi-plant user's other
   // workspace must not receive National data. The scoped bell polls this.
   try{
    const result=await Notification.collection.updateOne({_id},{$setOnInsert:{recipient:user,plant:plant._id,module:'projects',type:'PROJECT_BG_EXPIRY',title:'Bank guarantee '+(expiry.days<0?'expired':expiry.days===0?'due today':'expires soon'),body:doc.bgNumber+' · '+project.number+' · expiry '+new Date(doc.validityDate).toISOString().slice(0,10),severity:urgent?'CRITICAL':'WARNING',priority:urgent?'URGENT':'HIGH',entityType:'NationalProject',entityId:project._id,entityNumber:project.number,link:'/projects/'+project._id,dedupeKey:key,isRead:false,repeatCount:1,createdAt:now,updatedAt:now,lastOccurredAt:now}},{upsert:true});
    count+=result.upsertedCount;
   }catch(e){if(e?.code!==11000)throw e;}
  }
 }
 return count;
}
let timer,running=false;
export function startProjectBgReminderTimer(){
 if(timer||process.env.PROJECT_BG_REMINDERS==='off'||!catalogueIsolationEnabled())return timer;
 const tick=async()=>{if(running)return;running=true;try{await scanProjectBgReminders();}catch(e){console.error('[project BG reminders]',e.message);}finally{running=false;}};
 timer=setInterval(tick,60*60*1000);timer.unref();setTimeout(tick,15000).unref();return timer;
}
