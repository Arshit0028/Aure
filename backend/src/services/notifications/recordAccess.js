import { mapLimited } from './mapLimited.js';
import mongoose from 'mongoose';
import { currentPlantScope,getRequestStore } from '../../tenancy/plantScope.js';
import { OWNED, individualLevels, conditionFor, teamOf, effectiveLevel } from '../../tenancy/ownerScope.js';
import { expand, withImplied } from '../../utils/permissions.js';
import { shopfloorPlantIds } from '../shopfloorPlants.js';

const id=v=>String(v?._id||v||'');
const valid=v=>mongoose.isValidObjectId(id(v));
/** Matches the explicit ownership policy, including legacy author fallback and shared records. */
export function recordMatchesScope(record,recipient,team=[]){
 if(!record)return false;
 const me=id(recipient),allowed=new Set([me,...team.map(id)]);
 return (record.owner!=null?allowed.has(id(record.owner)):allowed.has(id(record.createdBy)))||
   (record.sharedWith||[]).some(u=>id(u)===me);
}
export async function notificationAccess(userId){
 const db=mongoose.connection.db;
 if(!db||!valid(userId))return {restricted:{},userId};
 const [levels,user]=await Promise.all([
   individualLevels(userId),
   db.collection('users').findOne({_id:new mongoose.Types.ObjectId(id(userId))},{projection:{roles:1,extraPermissions:1,deniedPermissions:1,isActive:1,deletedAt:1}})
 ]);
 if(!user||user.isActive===false||user.deletedAt)return {restricted:{},userId,deny:true};
 if(!Object.values(levels).some(l=>l==='OWN'||l==='TEAM'||l==='NONE'))return {restricted:{},userId};
 const roles=await db.collection('roles').find({_id:{$in:user.roles||[]}}).project({code:1,permissions:1}).toArray();
 const permissions=withImplied(expand([...(user.extraPermissions||[]),...roles.flatMap(r=>r.permissions||[])]));
 for(const key of user.deniedPermissions||[])permissions.delete(key);
 const restricted={};
 for(const [module,level] of Object.entries(levels)){
   if(!['NONE','OWN','TEAM'].includes(level))continue;
   if(effectiveLevel({roleCodes:roles.map(r=>r.code),permissions,module,individual:levels})!=='ALL')restricted[module]=level;
 }
 const team=Object.values(restricted).includes('TEAM')?await teamOf(userId):[];
 return {restricted,userId,team};
}
/** Read the authoritative subject, not the actor's request-scoped view. Only explicitly
 * restricted ownership models are evaluated here; existing workflow audiences stay intact. */
export async function permitsNotification(row,access){
 if(access.deny)return false;
 if(row.entityType==='ApprovalRequest' && Object.keys(access.restricted).length){
   if(!valid(row.entityId))return false;
   const approval=await mongoose.models.ApprovalRequest?.collection.findOne({_id:new mongoose.Types.ObjectId(id(row.entityId))},{projection:{entityType:1,entityId:1}});
   if(!approval)return false;
   if(approval.entityType==='ApprovalRequest')return false;
   return permitsNotification(approval,access);
 }
 const module=OWNED[row.entityType],level=access.restricted[module];
 if(!level)return true;
 if(level==='NONE')return false;
 const model=mongoose.models[row.entityType];
 if(!model||!valid(row.entityId))return false;
 const record=await model.collection.findOne({_id:new mongoose.Types.ObjectId(id(row.entityId))},{projection:{owner:1,createdBy:1,sharedWith:1}});
 return recordMatchesScope(record,access.userId,level==='TEAM'?access.team:[]);
}
export async function filterNewNotifications(rows){
 const cache=new Map();
 const out=await mapLimited(rows, 8, async row=>{
   const key=id(row.recipient);
   if(!cache.has(key))cache.set(key,notificationAccess(key));
   return await permitsNotification(row,await cache.get(key))?row:null;
 });
 return out.filter(Boolean);
}

/** Pure, tested plant-parallel filter for notifications so Plant 1 never leaks into Plant 2. */
export function buildPlantNotificationCondition({ scopeIds = null, canReadProjects = false, nemrPlantId = null, nationalPlantId = null } = {}) {
 const notProject = { $and: [{ type: { $ne: 'PROJECT_BG_EXPIRY' } }, { entityType: { $ne: 'NationalProject' } }] };
 if (!Array.isArray(scopeIds) || scopeIds.length === 0) {
   return canReadProjects ? {} : notProject;
 }
 const hasNemr = Boolean(nemrPlantId && scopeIds.some(x => String(x) === String(nemrPlantId)));
 const hasNational = Boolean(nationalPlantId && scopeIds.some(x => String(x) === String(nationalPlantId)));

 if (scopeIds.length === 1) {
   const active = scopeIds[0];
   if (!hasNemr) {
     return canReadProjects ? { plant: active } : { $and: [{ plant: active }, notProject] };
   }
   const nemrMatch = { $or: [{ plant: active }, { plant: { $exists: false } }, { plant: null }] };
   return { $and: [nemrMatch, notProject] };
 }

 const plantMatch = hasNemr
   ? { $or: [{ plant: { $in: scopeIds } }, { plant: { $exists: false } }, { plant: null }] }
   : { plant: { $in: scopeIds } };
 if (!canReadProjects || !hasNational) return { $and: [plantMatch, notProject] };
 return plantMatch;
}

/** For historical rows, match before pagination and before counts, without deleting history.
 * Enforces parallel per-plant notification isolation based on the active working plant (X-Plant). */
export async function projectNotificationCondition(userId){
 const store=getRequestStore();
 const actor=store?.req?.user;
 if(!actor||String(actor._id)!==String(userId)){
   return {$and:[{type:{$ne:'PROJECT_BG_EXPIRY'}},{entityType:{$ne:'NationalProject'}}]};
 }
 const [scope,plants]=await Promise.all([
   currentPlantScope(),
   shopfloorPlantIds(store).catch(()=>({nemr:null,national:null})),
 ]);
 const canReadProjects=Boolean(actor.permissionSet?.has('projects.read')||actor.permissionSet?.has('*'));
 return buildPlantNotificationCondition({
   scopeIds:scope?.ids||null,
   canReadProjects,
   nemrPlantId:plants?.nemr||null,
   nationalPlantId:plants?.national||null,
 });
}
export async function notificationVisibilityStages(userId){
 const access=await notificationAccess(userId);
 if(access.deny)return [{$match:{_id:null}}];
 const plantCond=await projectNotificationCondition(userId);
 const stages=Object.keys(plantCond).length?[{$match:plantCond}]:[];
 const approvalModel=mongoose.models.ApprovalRequest;
 if(Object.keys(access.restricted).length){
   if(!approvalModel) stages.push({$match:{entityType:{$ne:'ApprovalRequest'}}});
   else stages.push({$lookup:{from:approvalModel.collection.name,let:{subject:'$entityId',kind:'$entityType'},pipeline:[{$match:{$expr:{$and:[{$eq:['$$kind','ApprovalRequest']},{$eq:['$_id','$$subject']}]}}},{$project:{entityType:1,entityId:1}}],as:'_approvalSubject'}},{$match:{$or:[{entityType:{$ne:'ApprovalRequest'}},{'_approvalSubject.0':{$exists:true},'_approvalSubject.0.entityType':{$ne:'ApprovalRequest'}}]}});
 }
 for(const [type,module] of Object.entries(OWNED)){
   const level=access.restricted[module];
   if(!level)continue;
   const model=mongoose.models[type];
   if(!model){stages.push({$match:{$and:[{entityType:{$ne:type}},{'_approvalSubject.0.entityType':{$ne:type}}]}});continue;}
   const cond=conditionFor({level,userId,team:level==='TEAM'?access.team:[]});
   stages.push({$lookup:{from:model.collection.name,let:{subject:{$cond:[{$eq:['$entityType','ApprovalRequest']},{$arrayElemAt:['$_approvalSubject.entityId',0]},'$entityId']},kind:{$cond:[{$eq:['$entityType','ApprovalRequest']},{$arrayElemAt:['$_approvalSubject.entityType',0]},'$entityType']}},pipeline:[{$match:{$expr:{$and:[{$eq:['$$kind',type]},{$eq:['$_id','$$subject']}]}}},{$match:cond},{$project:{_id:1}}],as:'_visibleSubject'}},
     {$match:{$or:[{$and:[{entityType:{$ne:type}},{'_approvalSubject.0.entityType':{$ne:type}}]},{'_visibleSubject.0':{$exists:true}}]}},{$unset:'_visibleSubject'});
 }
 if(Object.keys(access.restricted).length)stages.push({$unset:'_approvalSubject'});
 return stages;
}
export async function visibleUnread(Notification,userId,visibility){
 const stages=visibility ?? await notificationVisibilityStages(userId);
 return Notification.aggregate([{$match:{recipient:new mongoose.Types.ObjectId(id(userId)),isRead:false}},...stages,{$group:{_id:'$module',count:{$sum:1}}}]);
}

