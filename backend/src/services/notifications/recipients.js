import { User, Role } from "../../models/index.js";
import mongoose from "mongoose";
import { userId, plantAllows, isPrivateOutcome, privateApprovalAudience, approvalDedupeKey } from "./audiencePolicy.js";
import { unrestrictedRoles } from "../../tenancy/plantScope.js";
import { allowedFloors } from "../../tenancy/shopfloorPolicy.js";
import { expand, withImplied } from "../../utils/permissions.js";

/**
 * Who gets told.
 *
 * The hard part of internal notification is not sending the mail, it is deciding
 * who should receive it. Get that wrong in the generous direction and within a
 * fortnight everyone has a filter rule sending the lot to a folder they never
 * open — at which point the notification system is worse than none, because it
 * looks like people were told.
 *
 * So recipients are resolved from the permission that makes someone able to act
 * on the document, not from a distribution list somebody has to maintain. If a
 * requisition needs approving, the people who can approve requisitions are told.
 * When the permission is regranted, the mail follows automatically, and there is
 * no second copy of the org chart to drift out of date.
 *
 * Three groups, deliberately distinguished:
 *
 *   to    people expected to do something
 *   cc    people who asked for it or raised it — they need to know, not act
 *   bcc   never used for humans; reserved for an archive address
 */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Everyone holding a permission key, via role or a direct grant, minus anyone
 * it has been explicitly denied to.
 *
 * Denials win over grants — the same precedence the request-time permission
 * check uses. A user denied `purchase.approve` should not be emailed approval
 * requests they will be refused when they click through.
 */
export async function usersWithPermission(permission) {
  if (!permission) return [];

  /* Implied keys count too: costing.update is also held through design.update (utils/permissions.js › IMPLIED). */
  const { grantingKeys } = await import("../../utils/permissions.js");
  const keys = grantingKeys(permission);
  const grantKeys=[...new Set([...keys,"*",...keys.map(k=>`${String(k).split(".")[0]}.*`)])];
  const roles = await Role.find({
    /* "purchase.*" grants purchase.approve as much as the literal key does. */
    $or: [{ permissions: { $in: keys } }, { permissions: "*" }, ...keys.map((k) => ({ permissions: `${String(k).split(".")[0]}.*` }))],
  })
    .select("_id permissions")
    .lean();

  const users = await User.find({
    isActive: { $ne: false },
    deletedAt: null,
    $or: [
      { roles: { $in: roles.map((r) => r._id) } },
      { extraPermissions: { $in: grantKeys } },
    ],
  })
    .select("name email roles extraPermissions deniedPermissions department shopfloors")
    .lean();

  const roleById=new Map(roles.map(r=>[String(r._id),r]));
  return users.filter(u=>{const permissions=withImplied(expand([...(u.extraPermissions||[]),...(u.roles||[]).flatMap(id=>roleById.get(String(id))?.permissions||[])]));for(const denied of u.deniedPermissions||[])permissions.delete(denied);return permissions.has(permission);});
}

/** A single user by id, when the event knows exactly who to tell. */
/* In-app recipients must not depend on the presence of a deliverable email. */
const addressOf = u => u?.email && EMAIL_RE.test(u.email) && !/\.invalid$/i.test(u.email) ? u.email.toLowerCase() : null;

/** Resolve recorded submission, never guess from creator/owner or the deciding employee. */
export async function eventAudience(eventKey,event,doc,ctx={}) {
  if (!isPrivateOutcome(eventKey)) return {spec:event.recipients?.(doc,ctx)||{}};
  if(eventKey==="Approval.decided") return {spec:privateApprovalAudience(doc.requestedBy),dedupeKey:approvalDedupeKey(doc._id,doc.status)};
  const Request=mongoose.models.ApprovalRequest;
  const requestId=userId(ctx.approvalRequestId || doc.approval?.requestId || doc.approval?.request);
  let request=null;
  if(Request&&requestId) request=await Request.findById(requestId).select("requestedBy entityId entityType status").lean();
  if(request && (String(request.entityId)!==String(doc._id) || request.entityType!==event.entityType)) request=null;
  const requester=request?.requestedBy || ctx.requestedBy || doc.submittedBy || doc.requestedBy;
  const status=eventKey.endsWith(".approved")||eventKey.endsWith("Approved")?"APPROVED":eventKey.endsWith(".rejected")?"REJECTED":"CHANGES_REQUESTED";
  return {spec:privateApprovalAudience(requester),dedupeKey:request&&request.status===status?approvalDedupeKey(requestId,status):undefined};
}

/** One resolution for email and in-app; explicit IDs, active accounts, no permission-based FYI CC.
 * Known plant access is checked for every user recipient. Unknown plant ownership is not inferred. */
export async function resolveRecipients(spec={}, {plant, actor, floorKeys}={}) {
  const entries=v=>[].concat(v||[]).filter(Boolean);
  const direct=new Set();
  for(const entry of [...entries(spec.to),...entries(spec.cc),...entries(spec.exclude),actor]) {const id=userId(entry);if(id)direct.add(id);}
  const users=direct.size?await User.find({_id:{$in:[...direct]},isActive:{$ne:false},deletedAt:null}).select("_id name email roles shopfloors extraPermissions deniedPermissions").lean():[];
  const known=new Map(users.map(u=>[String(u._id),u]));
  const grants=new Map();
  const collect=async(values,allowPermissions)=>{
    const out=new Map();
    for(const entry of entries(values)){
      const id=userId(entry);
      if(id){const u=known.get(id);if(u)out.set(id,{...u,email:addressOf(u)});continue;}
      if(typeof entry!=="string"||spec.privateOutcome)continue;
      if(EMAIL_RE.test(entry)){if(!plant&&!/\.invalid$/i.test(entry))out.set(entry.toLowerCase(),{email:entry.toLowerCase(),name:entry});continue;}
      if(allowPermissions&&entry.includes(".")){
        if(!grants.has(entry))grants.set(entry,await usersWithPermission(entry));
        for(const u of grants.get(entry))out.set(String(u._id),{...u,email:addressOf(u)});
      }
    }
    return out;
  };
  const [to,cc]=await Promise.all([collect(spec.to,!spec.privateOutcome),collect(spec.cc,false)]);
  const excluded=await collect(spec.exclude,true);
  const actorId=userId(actor);
  for(const key of [...excluded.keys(),...(!spec.privateOutcome&&actorId?[actorId]:[])]){to.delete(key);cc.delete(key);}
  for(const key of to.keys())cc.delete(key);
  if(plant||floorKeys!==undefined){
    const all=[...to.values(),...cc.values()].filter(u=>u._id);
    const Access=mongoose.models.UserPlantAccess;
    const [access,roles]=await Promise.all([
      plant&&Access&&all.length?Access.find({user:{$in:all.map(u=>u._id)}}).lean():[],
      all.length?Role.find({_id:{$in:all.flatMap(u=>u.roles||[])}}).select("code permissions").lean():[]
    ]);
    const byUser=new Map(access.map(a=>[String(a.user),a]));
    const byRole=new Map(roles.map(a=>[String(a._id),a]));
    for(const map of [to,cc])for(const [key,u] of map){
      if(!u._id){map.delete(key);continue;}
      const assigned=(u.roles||[]).map(id=>byRole.get(String(id))).filter(Boolean);
      const roleCodes=assigned.map(r=>r.code);
      const permissionSet=withImplied(expand([...(u.extraPermissions||[]),...assigned.flatMap(r=>r.permissions||[])]));
      for(const denied of u.deniedPermissions||[])permissionSet.delete(denied);
      if(plant&&!permissionSet.has("admin.update")&&!plantAllows(byUser.get(key),roleCodes,plant,unrestrictedRoles())){map.delete(key);continue;}
      const floors=allowedFloors({...u,roleCodes,permissionSet});
      if(floorKeys!==undefined&&floors!==null&&(!floorKeys.length||!floorKeys.every(f=>floors.includes(f))))map.delete(key);
    }
  }
  const archive=process.env.NOTIFY_ARCHIVE_EMAIL;
  return {to:[...to.values()],cc:[...cc.values()],bcc:!spec.privateOutcome&&archive&&EMAIL_RE.test(archive)?[{email:archive.toLowerCase(),name:"Archive"}]:[]};
}
/** Known product-floor events: use the document or linked WO, never the actor's floor. */
export async function notificationScope(event,doc){
  let source=doc, type=event.entityType, plant=doc.plant?._id||doc.plant;
  if(type==="ApprovalRequest"&&["WorkOrder","Bom","SalesOrder","Quotation","MaterialRequest","DesignPackage","DesignRevision"].includes(doc.entityType)){
    type=doc.entityType;
    source=await mongoose.models[type]?.findById(doc.entityId).select("plant item lines.item workOrder package").lean() || {};
    plant=plant||source.plant;
  }
  if(source.workOrder){
    const wo=await mongoose.models.WorkOrder?.findById(source.workOrder?._id||source.workOrder).select("plant item").lean();
    if(wo){source=wo;plant=plant||wo.plant;type="WorkOrder";}
    else return {plant,floorKeys:[]};
  }
  if(type==="OrderInquiry")return {plant,floorKeys:source.productLine?[source.productLine]:[]};
  if(!["WorkOrder","Bom","SalesOrder","Quotation","DesignPackage","DesignRevision"].includes(type))return {plant};
  const ids=["SalesOrder","Quotation"].includes(type)?(source.lines||[]).map(l=>l.item?._id||l.item):[source.item?._id||source.item];
  if(!ids.length||ids.some(v=>!userId(v)))return {plant,floorKeys:[]};
  const items=await mongoose.models.Item.find({_id:{$in:ids}}).select("_id plant category subCategory specSheet name specifications").lean();
  if(items.length!==new Set(ids.map(String)).size)return {plant,floorKeys:[]};
  const {shopfloorOf,shopfloorPlantIds}=await import("../shopfloors.js");
  const owners=await shopfloorPlantIds();
  return {plant,floorKeys:[...new Set(items.map(i=>shopfloorOf(i,owners).key))]};
}
export default {resolveRecipients,usersWithPermission,eventAudience,notificationScope};
