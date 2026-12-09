import mongoose from 'mongoose';
import { OWNED, MODULES, LEVELS, INDIVIDUAL_LEVELS, myVisibility, invalidateVisibility, teamOf } from '../tenancy/ownerScope.js';
import { recordAudit } from './audit.js';
import { expand, withImplied } from '../utils/permissions.js';

/**
 * Setup › Record visibility, record transfer, and "reports to".
 * Rules live in the `visibilityrules` collection: { role, module, level }.
 */
const db = () => mongoose.connection.db;
const S = (v) => String(v?._id || v || '');
const E = (status, message, code) => Object.assign(new Error(message), { status, statusCode: status, expose: true, code });
const ALWAYS_ALL = () => String(process.env.VISIBILITY_ALL_ROLES || 'ADMIN,MANAGEMENT').split(',').map((s) => s.trim().toUpperCase());

export async function rules() {
  const [roles, list] = await Promise.all([
    db().collection('roles').find({}).project({ code: 1, name: 1 }).sort({ code: 1 }).toArray(),
    db().collection('visibilityrules').find({}).toArray(),
  ]);
  return {
    modules: Object.entries(MODULES).map(([key, label]) => ({ key, label })), levels: LEVELS,
    roles: roles.map((r) => ({
      code: r.code, name: r.name, locked: ALWAYS_ALL().includes(r.code),
      levels: Object.fromEntries(Object.keys(MODULES).map((m) => [m, ALWAYS_ALL().includes(r.code) ? 'ALL' : list.find((x) => x.role === r.code && x.module === m)?.level || 'ALL'])),
    })),
  };
}

export async function saveRules({ changes = [], reason, actor }) {
  const why = String(reason || '').trim();
  if (why.length < 5) throw E(400, 'Give the reason for the change (it is kept in the audit log).', 'REASON');
  const roleCodes = new Set((await db().collection('roles').find({}).project({ code: 1 }).toArray()).map((r) => r.code));
  const applied = [];
  for (const c of changes) {
    if (!roleCodes.has(c.role) || !MODULES[c.module] || !LEVELS.includes(c.level)) throw E(400, `Not a valid rule: ${c.role} · ${c.module} · ${c.level}.`, 'BAD_RULE');
    if (ALWAYS_ALL().includes(c.role)) continue; // administrators and management always see everything
    const before = await db().collection('visibilityrules').findOne({ role: c.role, module: c.module });
    if ((before?.level || 'ALL') === c.level) continue;
    await db().collection('visibilityrules').updateOne({ role: c.role, module: c.module }, { $set: { level: c.level, updatedAt: new Date(), updatedBy: actor?._id || null } }, { upsert: true });
    applied.push(`${c.role} · ${c.module}: ${before?.level || 'ALL'} → ${c.level}`);
  }
  invalidateVisibility();
  if (applied.length) await recordAudit({ action: 'UPDATE', module: 'admin', entityType: 'VisibilityRule', entityNumber: 'Record visibility', actor, message: `${applied.join('; ')} — ${why}` }).catch(() => {});
  return { applied, ...(await rules()) };
}

/** Store access separately; employee accounts and business documents are never rewritten. */
export async function employeeRules(userId) {
  if (!mongoose.isValidObjectId(String(userId))) throw E(404,'User not found.','NOT_FOUND');
  const id=new mongoose.Types.ObjectId(String(userId));
  const user=await db().collection('users').findOne({_id:id},{projection:{name:1,roles:1,extraPermissions:1,deniedPermissions:1,isActive:1,deletedAt:1}});
  if (!user) throw E(404,'User not found.','NOT_FOUND');
  const roles=await db().collection('roles').find({_id:{$in:user.roles||[]}}).project({code:1,permissions:1}).toArray();
  const permissions=withImplied(expand([...(user.extraPermissions||[]),...roles.flatMap(r=>r.permissions||[])]));
  for(const denied of user.deniedPermissions||[])permissions.delete(denied);
  const locked=permissions.has('admin.update')||roles.some(r=>ALWAYS_ALL().includes(r.code))||user.isActive===false||Boolean(user.deletedAt);
  const row=await db().collection('employeevisibility').findOne({_id:id});
  const teamCount=(await teamOf(id)).length;
  return {userId:String(id),teamCount,locked,modules:Object.entries(MODULES).map(([key,label])=>({key,label})),levels:row?.levels||{},version:row?.version||0};
}
export async function saveEmployeeRules({userId,levels,version,reason,actor}) {
  const why=String(reason||'').trim();
  if (why.length<5 || why.length>500) throw E(400,'Enter an audit reason (5–500 characters).','REASON');
  if (S(actor?._id)===String(userId)) throw E(403,'Another administrator must change your own access.','SELF_ACCESS');
  if (!levels || typeof levels!=='object' || Array.isArray(levels) || Object.entries(levels).some(([m,l])=>!Object.hasOwn(MODULES,m)||!INDIVIDUAL_LEVELS.includes(l))) throw E(400,'Invalid individual visibility settings.','BAD_RULE');
  if (!Number.isSafeInteger(version)||version<0) throw E(400,'Invalid revision. Reload the employee.','BAD_VERSION');
  const previous=await employeeRules(userId);
  if(previous.locked) throw E(403,'Individual record policies cannot be changed for privileged or inactive accounts.','ACCESS_LOCKED');
  if(previous.version!==version) throw E(409,'Access changed elsewhere. Reload before saving.','VERSION_CONFLICT');
  const id=new mongoose.Types.ObjectId(String(userId));
  const col=db().collection('employeevisibility');
  const clean=Object.fromEntries(Object.entries(levels));
  const update={$set:{levels:clean,updatedAt:new Date(),updatedBy:actor?._id||null,reason:why},$inc:{version:1}};
  try {
    const result=await col.updateOne({_id:id,version:version||{$exists:false}},update,{upsert:version===0});
    if (!result.matchedCount&&!result.upsertedCount) throw E(409,'Access changed elsewhere. Reload before saving.','VERSION_CONFLICT');
  } catch(e) {if(e.code===11000) throw E(409,'Access changed elsewhere. Reload before saving.','VERSION_CONFLICT');throw e;}
  invalidateVisibility();
  await recordAudit({action:'UPDATE',module:'admin',entityType:'User',entityId:id,actor,message:`Individual record visibility: ${JSON.stringify(previous.levels)} → ${JSON.stringify(clean)} — ${why}`});
  return employeeRules(userId);
}

export async function me(user) {
  return { levels: await myVisibility(user), team: (await teamOf(user._id)).length };
}

/** Pure: would setting a's manager to b make a loop? Tested. */
export function makesLoop(userId, managerId, managerOf) {
  let cur = S(managerId); const seen = new Set();
  while (cur) {
    if (cur === S(userId)) return true;
    if (seen.has(cur)) return true;
    seen.add(cur);
    cur = S(managerOf.get(cur));
  }
  return false;
}

export async function setReportsTo({ userId, reportsTo, reason, actor }) {
  const why = String(reason || '').trim();
  if (why.length < 5) throw E(400, 'Give the reason for the change.', 'REASON');
  if (!mongoose.isValidObjectId(String(userId))) throw E(404, 'User not found.', 'NOT_FOUND');
  const users = db().collection('users');
  const u = await users.findOne({ _id: new mongoose.Types.ObjectId(String(userId)) }, { projection: { name: 1, email: 1, reportsTo: 1 } });
  if (!u) throw E(404, 'User not found.', 'NOT_FOUND');
  let mgr = null;
  if (reportsTo) {
    if (!mongoose.isValidObjectId(String(reportsTo))) throw E(400, 'That manager does not exist.', 'BAD_MANAGER');
    mgr = await users.findOne({ _id: new mongoose.Types.ObjectId(String(reportsTo)) }, { projection: { name: 1, isActive: 1 } });
    if (!mgr || mgr.isActive === false) throw E(400, 'That manager does not exist or is inactive.', 'BAD_MANAGER');
    const all = await users.find({ reportsTo: { $ne: null } }).project({ reportsTo: 1 }).toArray();
    const managerOf = new Map(all.map((x) => [S(x._id), x.reportsTo]));
    if (makesLoop(u._id, mgr._id, managerOf)) throw E(400, `${mgr.name} already reports (directly or indirectly) to ${u.name}.`, 'LOOP');
  }
  await users.updateOne({ _id: u._id }, { $set: { reportsTo: mgr?._id || null } });
  invalidateVisibility();
  await recordAudit({ action: 'UPDATE', module: 'admin', entityType: 'User', entityId: u._id, entityNumber: u.email, actor, message: `Reports to: ${mgr?.name || 'nobody'} — ${why}` }).catch(() => {});
  return { ok: true, reportsTo: mgr ? { _id: mgr._id, name: mgr.name } : null };
}

/** Hands one person's records to another (someone leaves, a territory moves). */
export async function transfer({ from, to, modules = Object.keys(MODULES), reason, actor, apply = false }) {
  const why = String(reason || '').trim();
  if (why.length < 5) throw E(400, 'Give the reason for the transfer.', 'REASON');
  if (!mongoose.isValidObjectId(String(from)) || !mongoose.isValidObjectId(String(to)) || String(from) === String(to)) throw E(400, 'Choose two different users.', 'BAD_USERS');
  const users = db().collection('users');
  const [a, b] = await Promise.all([users.findOne({ _id: new mongoose.Types.ObjectId(String(from)) }), users.findOne({ _id: new mongoose.Types.ObjectId(String(to)) })]);
  if (!a || !b) throw E(404, 'User not found.', 'NOT_FOUND');
  if (b.isActive === false) throw E(400, `${b.name} is inactive — records cannot go to an inactive user.`, 'INACTIVE');
  const fromId = a._id;
  const counts = {};
  for (const [model, module] of Object.entries(OWNED)) {
    if (!modules.includes(module)) continue;
    const M = mongoose.models[model];
    if (!M) continue;
    const filter = { $or: [{ owner: fromId }, { owner: null, createdBy: fromId }] };
    const n = await M.collection.countDocuments(filter);
    if (!n) continue;
    counts[model] = n;
    if (apply) await M.collection.updateMany(filter, { $set: { owner: b._id, ownerTransferredAt: new Date(), ownerTransferredFrom: fromId } });
  }
  if (apply) await recordAudit({ action: 'UPDATE', module: 'admin', entityType: 'User', entityId: fromId, entityNumber: a.email, actor,
    message: `Records transferred from ${a.name} to ${b.name}: ${Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(', ') || 'none'} — ${why}` }).catch(() => {});
  return { from: a.name, to: b.name, counts, applied: apply };
}

export default { rules, saveRules, me, setReportsTo, transfer, makesLoop };
