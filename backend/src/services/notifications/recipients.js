import { User, Role } from "../../models/index.js";
import mongoose from "mongoose";
import { userId, plantAllows, isPrivateOutcome, privateApprovalAudience, approvalDedupeKey } from "./audiencePolicy.js";
import { unrestrictedRoles } from "../../tenancy/plantScope.js";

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
  const roles = await Role.find({
    /* "purchase.*" grants purchase.approve as much as the literal key does. */
    $or: [{ permissions: { $in: keys } }, { permissions: "*" }, ...keys.map((k) => ({ permissions: `${String(k).split(".")[0]}.*` }))],
  })
    .select("_id")
    .lean();

  const users = await User.find({
    isActive: { $ne: false },
    deletedAt: null,
    $or: [
      { roles: { $in: roles.map((r) => r._id) } },
      { extraPermissions: { $in: keys } },
    ],
  })
    .select("name email roles extraPermissions deniedPermissions department")
    .lean();

  return users.filter((u) => !(u.deniedPermissions || []).includes(permission));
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
export async function resolveRecipients(spec={}, {plant, actor}={}) {
  const entries=v=>[].concat(v||[]).filter(Boolean);
  const direct=new Set();
  for(const entry of [...entries(spec.to),...entries(spec.cc),...entries(spec.exclude),actor]) {const id=userId(entry);if(id)direct.add(id);}
  const users=direct.size?await User.find({_id:{$in:[...direct]},isActive:{$ne:false},deletedAt:null}).select("_id name email roles").lean():[];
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
  if(plant){
    const all=[...to.values(),...cc.values()].filter(u=>u._id);
    const Access=mongoose.models.UserPlantAccess;
    const [access,roles]=await Promise.all([
      Access&&all.length?Access.find({user:{$in:all.map(u=>u._id)}}).lean():[],
      all.length?Role.find({_id:{$in:all.flatMap(u=>u.roles||[])}}).select("code").lean():[]
    ]);
    const byUser=new Map(access.map(a=>[String(a.user),a]));
    const byRole=new Map(roles.map(a=>[String(a._id),a.code]));
    for(const map of [to,cc])for(const [key,u] of map)if(!u._id||!plantAllows(byUser.get(key),(u.roles||[]).map(id=>byRole.get(String(id))),plant,unrestrictedRoles()))map.delete(key);
  }
  const archive=process.env.NOTIFY_ARCHIVE_EMAIL;
  return {to:[...to.values()],cc:[...cc.values()],bcc:!spec.privateOutcome&&archive&&EMAIL_RE.test(archive)?[{email:archive.toLowerCase(),name:"Archive"}]:[]};
}
export default {resolveRecipients,usersWithPermission,eventAudience};
