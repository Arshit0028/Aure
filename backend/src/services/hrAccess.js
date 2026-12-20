import mongoose from 'mongoose';
import { recordAudit } from './audit.js';
import { assignedPlantScope } from '../tenancy/plantScope.js';
import { forgetUser } from './authCache.js';
import { VERIFY_PROJECTION, isAdminVerified } from './mail/verified.js';

/**
 * Users & access from the HR workspace — the ERP logins, not employee records.
 *
 * HR sees every login (roles, plants, active, e-mail verified, linked employee)
 * and changes who may do what. Because this decides access to money and stock,
 * the rules are strict and server-side:
 *   - every change needs a reason and is written to the audit log (before → after);
 *   - nobody changes their own access (no self-promotion, no self-lockout);
 *   - privileged roles (ADMIN, MANAGEMENT, PLANT_HEAD, HR_MANAGER — HR_PRIVILEGED_ROLES)
 *     are granted or removed, and admins edited, only by someone with admin.update;
 *   - the last active admin cannot be removed or deactivated;
 *   - a login keeps at least one role while active.
 * Changes apply on the user's next request (permissions are read per request).
 * Creating employees is not part of this — it only reads the link if one exists.
 *
 * Plant HR: an HR person assigned to some plants (not all) sees the logins of
 * those plants and of people not yet given a plant, and may change only people
 * entirely within their plants — never someone who also works in another plant,
 * an all-plants login, or management — and may hand out only their own plants.
 * This follows what they are ASSIGNED, not the working plant they picked.
 */
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id || v || '');
const E = (status, message, code) => Object.assign(new Error(message), { status, statusCode: status, expose: true, code });
export const privileged = () => String(process.env.HR_PRIVILEGED_ROLES || 'ADMIN,MANAGEMENT,PLANT_HEAD,HR_MANAGER').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
export const isAdminActor = (actor) => Boolean(actor?.permissionSet?.has?.('admin.update'));
const ALWAYS_ALL = () => String(process.env.VISIBILITY_ALL_ROLES || 'ADMIN,MANAGEMENT').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);

/**
 * Pure: how far an HR person's plants reach a login. Tested.
 *   scopeIds  the HR person's assigned plant ids, or null (all plants)
 *   access    the login's UserPlantAccess row (or null), roleCodes its role codes
 * → 'EDIT' (all their plants are the HR person's, or none yet), 'READ' (shares a plant), 'NONE'.
 */
export function plantReach({ scopeIds, access, roleCodes = [] }) {
  if (!scopeIds) return 'EDIT';
  if (roleCodes.some((c) => ALWAYS_ALL().includes(c))) return 'NONE';
  if (access?.allPlants) return 'NONE';
  const theirs = (access?.plants || []).map(S);
  if (!theirs.length) return 'EDIT'; // not yet given a plant
  const mine = new Set(scopeIds.map(S));
  const shared = theirs.filter((p) => mine.has(p));
  if (!shared.length) return 'NONE';
  return shared.length === theirs.length ? 'EDIT' : 'READ';
}
/** The acting HR person's assigned plants (null = all). */
export async function hrPlantScope() {
  const { scope } = await assignedPlantScope();
  return scope ? scope.ids.map(S) : null;
}

export async function roles(actor) {
  const list = await M('Role').find({}).select('code name description permissions').sort({ code: 1 }).lean();
  const adminActor = isAdminActor(actor);
  return list.map((r) => ({ _id: r._id, code: r.code, name: r.name || r.code, description: r.description || '', permissions: (r.permissions || []).length, privileged: privileged().includes(r.code), assignable: adminActor || !privileged().includes(r.code) }));
}

export async function listUsers({ q, role, status = 'ALL' } = {}, { lifecycle = false } = {}) {
  const f = {};
  if (status === 'EXIT_REVIEW') {
    if (!lifecycle) throw E(403, 'HR access is required for employee status.', 'HR_ACCESS');
    // Filter before the directory limit. Employee reads retain the request's plant scope.
    const exits = await M('Employee').find({ status: 'EXITED', user: { $ne: null } }).select('user').lean();
    f._id = { $in: exits.map(e => e.user) };
    f.isActive = true;
  }
  if (status === 'ACTIVE') f.isActive = true;
  if (status === 'INACTIVE') f.isActive = false;
  if (q) { const rx = new RegExp(String(q).slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); f.$or = [{ name: rx }, { email: rx }]; }
  const users = await M('User').find(f).select('name email roles plants isActive lastLoginAt department').populate('roles', 'code name').populate('plants', 'code').populate('department', 'name').sort({ name: 1 }).limit(2000).lean();
  const byRole = role ? users.filter((u) => (u.roles || []).some((r) => r.code === role)) : users;
  /* Plant HR: only logins their plants reach. */
  const scopeIds = await hrPlantScope();
  const reachRows = scopeIds && M('UserPlantAccess') ? await M('UserPlantAccess').find({ user: { $in: byRole.map((u) => u._id) } }).select('user allPlants plants').lean() : [];
  const reachAcc = new Map(reachRows.map((a) => [S(a.user), a]));
  const reach = new Map(byRole.map((u) => [S(u._id), plantReach({ scopeIds, access: reachAcc.get(S(u._id)), roleCodes: (u.roles || []).map((r) => r.code) })]));
  const rows = byRole.filter((u) => reach.get(S(u._id)) !== 'NONE');
  const ids = rows.map((u) => u._id);
  const [raw, access, emps] = await Promise.all([
    M('User').collection.find({ _id: { $in: ids } }, { projection: { ...VERIFY_PROJECTION, reportsTo: 1 } }).toArray(),
    M('UserPlantAccess') ? M('UserPlantAccess').find({ user: { $in: ids } }).select('user allPlants plants').populate('plants', 'code').lean() : [],
    M('Employee') ? M('Employee').find({ user: { $in: ids } }).select(lifecycle ? 'user code status exitDate onboarding.status' : 'user code').lean() : [],
  ]);
  const ver = new Map(raw.map((u) => [S(u._id), isAdminVerified(u)])); // round 121: verified by an administrator, for this exact address
  const mgrOf = new Map(raw.map((u) => [S(u._id), u.reportsTo ? S(u.reportsTo) : null]));
  const managerIds = [...new Set([...mgrOf.values()].filter(Boolean))];
  const managers = managerIds.length ? await M('User').find({ _id: { $in: managerIds } }).select('name').lean() : [];
  const nameOf = new Map(managers.map(u => [S(u._id), u.name]));
  const acc = new Map(access.map((a) => [S(a.user), a]));
  const emp = new Map(emps.map((e) => [S(e.user), e]));
  return rows.map((u) => {
    const a = acc.get(S(u._id));
    const linked = emp.get(S(u._id));
    return {
      _id: u._id, name: u.name, email: u.email, active: u.isActive !== false, lastLoginAt: u.lastLoginAt || null, department: u.department?.name || null,
      roles: (u.roles || []).map((r) => ({ _id: r._id, code: r.code, name: r.name })),
      allPlants: Boolean(a?.allPlants), plants: (a?.plants?.length ? a.plants : u.plants || []).map((p) => ({ _id: p._id, code: p.code })),
      reportsTo: mgrOf.get(S(u._id)) ? { _id: mgrOf.get(S(u._id)), name: nameOf.get(mgrOf.get(S(u._id))) } : null,
      emailVerified: ver.get(S(u._id)) || false, employee: linked ? {
        code: linked.code,
        ...(lifecycle && { status: linked.status, exitDate: linked.status === 'EXITED' ? linked.exitDate : undefined,
          onboarding: linked.onboarding?.status }),
      } : null,
      /* false: this login also works in a plant outside the HR person's — an administrator changes it. */
      editable: reach.get(S(u._id)) === 'EDIT',
    };
  });
}

/** Pure: is this change allowed? Tested. */
export function checkChange({ actorId, actorIsAdmin, target, beforeRoles, afterRoles, active, privilegedCodes, otherActiveAdmins }) {
  if (S(actorId) === S(target._id)) throw E(403, 'You cannot change your own access. Ask another administrator.', 'SELF');
  const before = new Set(beforeRoles); const after = new Set(afterRoles);
  const touched = [...new Set([...before, ...after])].filter((c) => before.has(c) !== after.has(c));
  if (!actorIsAdmin) {
    if (before.has('ADMIN')) throw E(403, `${target.name} is an administrator; only an administrator can change their access.`, 'ADMIN_TARGET');
    const priv = touched.filter((c) => privilegedCodes.includes(c));
    if (priv.length) throw E(403, `${priv.join(', ')} can only be granted or removed by an administrator.`, 'PRIVILEGED');
  }
  if (active && !after.size) throw E(400, 'An active login needs at least one role.', 'NO_ROLE');
  const losesAdmin = before.has('ADMIN') && (!after.has('ADMIN') || active === false);
  if (losesAdmin && otherActiveAdmins < 1) throw E(409, 'This is the last active administrator. Make someone else an administrator first.', 'LAST_ADMIN');
  return { added: [...after].filter((c) => !before.has(c)), removed: [...before].filter((c) => !after.has(c)) };
}

export async function updateAccess({ userId, body = {}, actor }) {
  if (!mongoose.isValidObjectId(String(userId || ''))) throw E(404, 'User not found.', 'NOT_FOUND');
  const reason = String(body.reason || '').trim();
  if (reason.length < 5) throw E(400, 'Give the reason for the change (at least 5 characters). It is kept in the audit log.', 'REASON');
  const user = await M('User').findById(userId).select('name email roles plants isActive').populate('roles', 'code').lean();
  if (!user) throw E(404, 'User not found.', 'NOT_FOUND');
  /* Plant HR: only people entirely within their plants, and only their plants to give. */
  const scopeIds = await hrPlantScope();
  if (scopeIds) {
    const acc = M('UserPlantAccess') ? await M('UserPlantAccess').findOne({ user: user._id }).select('allPlants plants').lean() : null;
    const reach = plantReach({ scopeIds, access: acc, roleCodes: (user.roles || []).map((r) => r.code) });
    if (reach === 'NONE') throw E(404, 'User not found.', 'NOT_FOUND');
    if (reach === 'READ') throw E(403, `${user.name} also works in a plant you do not manage — an administrator changes their access.`, 'OTHER_PLANT');
    if (body.allPlants) throw E(403, 'Only someone with all plants can grant all plants.', 'ALL_PLANTS');
    const outside = (Array.isArray(body.plants) ? body.plants : []).map(S).filter((p) => !scopeIds.includes(p));
    if (outside.length) throw E(403, 'You can only assign the plants you manage.', 'OTHER_PLANT');
  }
  const allRoles = await M('Role').find({}).select('code').lean();
  const codeOf = new Map(allRoles.map((r) => [S(r._id), r.code]));
  const wantRoles = Array.isArray(body.roles) ? body.roles.map(S).filter((id) => codeOf.has(id)) : (user.roles || []).map((r) => S(r._id));
  if (Array.isArray(body.roles) && wantRoles.length !== body.roles.length) throw E(400, 'One of the roles does not exist.', 'BAD_ROLE');
  const active = body.active === undefined ? user.isActive !== false : Boolean(body.active);
  const adminRole = allRoles.find((r) => r.code === 'ADMIN');
  const otherActiveAdmins = adminRole ? await M('User').countDocuments({ _id: { $ne: user._id }, isActive: true, roles: adminRole._id }) : 1;
  const diff = checkChange({
    actorId: actor?._id, actorIsAdmin: isAdminActor(actor), target: user,
    beforeRoles: (user.roles || []).map((r) => r.code), afterRoles: wantRoles.map((id) => codeOf.get(id)), active, privilegedCodes: privileged(), otherActiveAdmins,
  });

  let plantNote = '';
  const $set = { roles: wantRoles.map((id) => new mongoose.Types.ObjectId(id)), isActive: active, accessChangedAt: new Date(), accessChangedBy: actor?._id || null };
  if (body.allPlants !== undefined || Array.isArray(body.plants)) {
    const plants = Array.isArray(body.plants) ? body.plants.map(S).filter((id) => mongoose.isValidObjectId(id)) : [];
    const known = plants.length ? await M('Plant').find({ _id: { $in: plants } }).select('code').lean() : [];
    if (known.length !== plants.length) throw E(400, 'One of the plants does not exist.', 'BAD_PLANT');
    if (!body.allPlants && !known.length) throw E(400, 'Choose at least one plant, or all plants.', 'NO_PLANT');
    $set.plants = known.map((p) => p._id);
    if (M('UserPlantAccess')) {
      await M('UserPlantAccess').findOneAndUpdate({ user: user._id }, { $set: { allPlants: Boolean(body.allPlants), plants: known.map((p) => p._id), defaultPlant: known[0]?._id || null, reason: `HR: ${reason}`.slice(0, 300) }, $inc: { version: 1 } }, { upsert: true, runValidators: true });
    }
    plantNote = body.allPlants ? ' · plants: all' : ` · plants: ${known.map((p) => p.code).join(', ')}`;
  }
  const update = { $set };
  // Exit review itself is read-only. End device sessions only when an
  // authorized access editor explicitly deactivates this login.
  if (!active && user.isActive !== false) {
    $set.sessions = [];
    $set.sessionsRevokedAt = new Date();
    update.$unset = { refreshTokenHash: 1 };
  }
  await M('User').collection.updateOne({ _id: user._id }, update);
  forgetUser(user._id); // roles / active changed outside the model: re-read on the next request
  try { (await import('../tenancy/plantScope.js')).invalidatePlantScope(user._id); } catch { /* scope cache refreshes on its own */ }
  await recordAudit({
    action: 'UPDATE', module: 'admin', entityType: 'User', entityId: user._id, entityNumber: user.email, actor,
    message: `Access changed from HR — ${diff.added.length ? `+${diff.added.join(', +')} ` : ''}${diff.removed.length ? `−${diff.removed.join(', −')} ` : ''}${(user.isActive !== false) !== active ? (active ? '· re-activated ' : '· deactivated ') : ''}${plantNote} — ${reason}`,
  }).catch(() => {});
  return (await listUsers({ q: user.email })).find((u) => S(u._id) === S(user._id));
}

export default { roles, listUsers, checkChange, updateAccess };
