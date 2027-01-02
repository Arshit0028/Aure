import { Router } from 'express';
import argon2 from 'argon2';
import { crudRouter } from '../crudFactory.js';
import {
  User, Role, Department, Plant, Warehouse, Bin, WorkCenter, Uom, Tax,
  NumberSeries, FiscalPeriod, DocumentType, AuditEvent, LoginHistory, ApprovalPolicy
} from '../../models/index.js';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, ok, parseQuery, paginate } from '../../utils/http.js';
import { ALL_PERMISSIONS, ROLE_TEMPLATES, MODULES, ACTIONS, MODULE_META, ACTION_META, ROLE_META, ROLE_HIERARCHY } from '../../utils/permissions.js';
import { ensureSystemRolesOnce } from '../../services/ensureSystemRoles.js';
import { TIERS } from '../../middleware/authz.js';
import { recordAudit } from '../../services/audit.js';
import { withLock } from '../../services/locks.js';
import { badRequest, forbidden } from '../../utils/errors.js';
import { applyPlantAccess, checkPlantGrant } from '../plantAccess/routes.js';
import { withoutPlantScope, forgetSolePlant, currentPlantScope, homePlant, assignedPlantScope } from '../../tenancy/plantScope.js';
import { UserPlantAccess } from '../../models/userPlantAccess.js';
import { floorAssignmentError, SS_FLOORS } from '../../tenancy/shopfloorPolicy.js';
import { shopfloorPlantIds } from '../../services/shopfloorPlants.js';
import { validateNewUserOperationalDivisions } from '../../services/prDivisions.js';
import { syncUserDivisionsFromShopfloors, normalizeShopfloors } from '../../services/shopfloorDivisions.js';

const router = Router();

/*
 * Divisions chosen on the new-user form (ids or codes), checked before the user is saved. With
 * isolation on, a person with no division sees no division's records and cannot raise anything
 * that has no order behind it (a general store requisition) — so they are set at creation.
 */
async function divisionsFromForm(payload, actor) {
  const all = payload.accessAllDivisions === true || payload.accessAllDivisions === 'true';
  const picked = [].concat(payload.accessDivisions || []).filter(Boolean).map(String);
  const primary = payload.accessPrimaryDivision ? String(payload.accessPrimaryDivision) : null;
  if (!all && !picked.length) return null;
  const ac = await import('../../services/accessControl.js');
  if (!ac.isAccessAdmin(actor)) throw forbidden('Only management or an administrator can give divisions. Create the user, then ask them to set it in Setup › Divisions & isolation.');
  const divs = (await ac.divisions()).filter(d=>d.active!==false);
  const toCode = (v) => divs.find((d) => String(d._id) === v || d.code === v.toUpperCase())?.code;
  const codes = picked.map(toCode);
  if (codes.some((c) => !c)) throw badRequest('One of the divisions chosen does not exist.');
  const prim = primary ? toCode(primary) : null;
  if (primary && !prim) throw badRequest('The primary division does not exist or is inactive.');
  if(prim&&!all&&!codes.includes(prim))throw badRequest('The primary division must be one of the selected business boundaries.');
  return { allDivisions: all, divisions: [...new Set(codes)], primaryDivision: prim || codes[0] || null };
}
async function assignNewUserDivisions(doc, req) {
  const ac = await import('../../services/accessControl.js');
  if (Array.isArray(doc.shopfloors) && doc.shopfloors.length && !req.newUserDivisions?.allDivisions) {
    await syncUserDivisionsFromShopfloors(doc._id, {
      shopfloors: doc.shopfloors,
      actor: req.user,
      preferredPrimary: req.newUserDivisions?.primaryDivision || null,
      reason: 'Derived automatically from shopfloor assignment on user creation (Setup › Users)',
    }).catch((e) => console.warn('[users] shopfloor divisions not synced on create:', e.message));
    return;
  }
  let want = req.newUserDivisions;
  if (!want) {
    /* One division only: that is the person's. Several: listed on Setup › Divisions & isolation. */
    const active = (await ac.divisions()).filter((d) => d.active !== false);
    if (active.length !== 1 || !ac.isAccessAdmin(req.user)) return;
    want = { divisions: [active[0].code], primaryDivision: active[0].code, allDivisions: false };
  }
  await ac.assignPerson({ userId: doc._id, body: { ...want, reason: 'Set when the user was created (Setup › Users)' }, actor: req.user })
    .catch((e) => console.warn('[users] divisions not assigned on create:', e.message));
}

// Accounts are a shared authentication master. Scope profile edits to the working
// plant without changing the global access-recovery and plant-assignment screens.
async function employeeWorkspace(userId) {
  const [scope, assignment, working, assigned] = await Promise.all([currentPlantScope(), UserPlantAccess.findOne({user:userId}).lean(), homePlant(), assignedPlantScope()]);
  const owners = await shopfloorPlantIds();
  const nationalId = String(owners.national || '');
  const ids = (assignment?.plants || []).map(String);
  if (scope && ids.length && !assignment.allPlants && !scope.ids.some(id=>ids.includes(String(id))))
    throw forbidden('This employee belongs to another plant. Switch to their authorized plant to edit.');
  if(assigned.scope && (assignment?.allPlants || ids.some(id=>!assigned.scope.ids.some(p=>String(p)===id))))
    throw forbidden('Only an administrator with access to all of this employee’s assigned plants may edit their shared login.');
  return {
    nationalWorkspace:Boolean(nationalId && working && String(working)===nationalId),
    targetNational:Boolean(nationalId && (assignment?.allPlants || ids.includes(nationalId))),
    targetShared:Boolean(assignment?.allPlants || ids.some(id=>id!==nationalId)),
    supportedWorkspace:Boolean(working && [owners.nemr,owners.national].filter(Boolean).some(p=>String(p)===String(working))),
    targetWorkspace:Boolean(working && (assignment?.allPlants || ids.includes(String(working)))),
    multiPlant:Boolean(assignment?.allPlants || ids.length !== 1),
  };
}

router.use('/users', crudRouter({
  model: User, module: 'admin', entityType: 'User',
  searchable: ['name', 'email', 'employeeCode'],
  filters: ['department', 'isActive'],
  // The employee-account register is plant-scoped; callers that administer
  // unassigned users can still use the existing global setup route.
  listFilter: async (filter, req) => {
    if (req.query.workingPlantOnly !== 'true') return filter;
    const scope = await currentPlantScope();
    if (!scope) return filter;
    const ids = await UserPlantAccess.distinct('user', {$or:[{allPlants:true},{plants:{$in:scope.ids}}]});
    return {$and:[filter,{_id:{$in:ids}}]};
  },
  populate: [{ path: 'roles', select: 'code name' }, { path: 'department', select: 'code name' }],
  beforeRead: async doc => { await employeeWorkspace(doc._id); },
  beforeCreate: async (payload, req) => {
    if (!payload.password) throw badRequest('A starting password is required');
    payload.passwordHash = await argon2.hash(payload.password);
    payload.mustChangePassword = true;
    delete payload.password;
    /* Plants chosen on the form are saved as plant access after the user exists (afterCreate). */
    req.newUserPlants = { allPlants: payload.accessAllPlants === true || payload.accessAllPlants === 'true', plants: [].concat(payload.accessPlants || []).filter(Boolean) };
    delete payload.accessAllPlants;
    delete payload.accessPlants;
    /* Refused before the user is saved, so nobody is created half-set-up. */
    if (req.newUserPlants.allPlants || req.newUserPlants.plants.length) await checkPlantGrant(req.newUserPlants);
    /* Divisions likewise (Setup › Divisions & isolation): chosen here or derived from shopfloors after. */
    req.newUserDivisions = await divisionsFromForm(payload, req.user);
    // Never accept raw floor grants through the generic user create payload.
    if(Object.hasOwn(payload,'shopfloors'))throw badRequest('Choose operational divisions using accessOperationalDivisions.');
    if(payload.accessOperationalDivisions!==undefined){
      const ac=await import('../../services/accessControl.js');
      if(!ac.isAccessAdmin(req.user))throw forbidden('Only management or an administrator may assign operational divisions.');
      const raw=payload.accessOperationalDivisions;
      if(!Array.isArray(raw))throw badRequest('Choose operational divisions from the list.');
      const requested=[...new Set(raw.map(x=>String(x).trim().toUpperCase()).filter(Boolean))];
      const normalized=normalizeShopfloors(requested);
      if(normalized.length!==requested.length){
        const bad=requested.filter(k=>!normalized.includes(k));
        throw badRequest(`Unknown operational division / shopfloor: ${bad.join(', ')}.`);
      }
      const nationalFloors=normalized.filter(k=>SS_FLOORS.includes(k));
      if(nationalFloors.length){
        const [owners,working]=await Promise.all([shopfloorPlantIds(),homePlant()]);
        const ids=req.newUserPlants.plants.map(String);
        const problem=floorAssignmentError({next:nationalFloors,
          supportedWorkspace:Boolean(working && [owners.nemr,owners.national].filter(Boolean).some(p=>String(p)===String(working))),
          targetWorkspace:ids.includes(String(working)), multiPlant:req.newUserPlants.allPlants || ids.length!==1});
        if(problem)throw badRequest(problem);
      }
      // If explicit legacy boundaries were also supplied without allDivisions, validate against them only when explicitly restricted;
      // otherwise derive operational divisions freely from the selected shopfloors (no hardcoded Medical/Transformer wall).
      const active=(await ac.divisions()).filter(d=>d.active!==false).map(d=>d.code);
      const selected=req.newUserDivisions;
      if (selected && !selected.allDivisions && selected.divisions?.length) {
        const nonPlant = normalized.filter(k=>!SS_FLOORS.includes(k));
        if (nonPlant.length) validateNewUserOperationalDivisions(nonPlant,{boundaries:selected.divisions,allBoundaries:false,activeBoundaries:active});
      }
      if(normalized.length)payload.shopfloors=normalized;
    }
    delete payload.accessOperationalDivisions;
    delete payload.accessDivisions; delete payload.accessAllDivisions; delete payload.accessPrimaryDivision;
  },
  /*
   * A new user gets their plants now. Without an assignment, strict plant access (production)
   * shows them no requisition, PO, GRN, bill, work order or sales order — which looked like
   * "only admin and management can see anything". With one plant in the company, that plant is
   * given when none was chosen; with several, Setup › Access lists who still needs one.
   */
  afterCreate: async (doc, req) => {
    const want = req.newUserPlants || {};
    if (want.allPlants || (want.plants || []).length) {
      /* Checked in beforeCreate, so this does not fail after the user exists. */
      await applyPlantAccess({ userId: doc._id, allPlants: want.allPlants, plants: want.plants, reason: 'Set when the user was created (Setup › Users)', actor: req.user });
      await assignNewUserDivisions(doc, req);
      return;
    }
    const active = await withoutPlantScope(() => Plant.find({ isActive: { $ne: false } }).select('_id').limit(2).lean());
    if (active.length === 1) {
      /* Best effort: if this administrator may not hand out that plant, the person is listed on Setup › Access instead. */
      await applyPlantAccess({ userId: doc._id, plants: [String(active[0]._id)], reason: "The company's only plant, given when the user was created", actor: req.user })
        .catch((e) => console.warn('[users] plant not assigned on create:', e.message));
    }
    await assignNewUserDivisions(doc, req);
  },
  beforeUpdate: async (doc, body, req) => {
    await employeeWorkspace(doc._id);
    // Profile edits cannot mutate permissions, departments via raw objects, or shop-floor access.
    const allowed = new Set(['name','email','phone','employeeCode','department','password','isActive']);
    if (body.isActive === false && String(doc._id) === String(req.user._id)) throw forbidden('You cannot disable your own account.');
    if (Object.keys(body).some(k=>!allowed.has(k))) throw forbidden('Use Assign employee access for roles, plants and floor permissions.');
    for (const k of ['name','email','phone','employeeCode']) if (Object.hasOwn(body,k)) {
      if (typeof body[k] !== 'string') throw badRequest('Employee details must be text.');
      body[k] = body[k].trim();
      if (['name','email'].includes(k) && !body[k]) throw badRequest('Name and email are required.');
    }
    if (Object.hasOwn(body,'department')) {
      if (body.department === '' || body.department === null) body.department = null;
      else if (typeof body.department !== 'string' || !/^[a-f0-9]{24}$/i.test(body.department) || !await Department.exists({_id:body.department,isActive:{$ne:false}}))
        throw badRequest('Select an active department from the department master.');
    }
    if (body.email !== undefined && body.email.toLowerCase() !== String(doc.email).toLowerCase() &&
        await User.exists({email:body.email.toLowerCase(),_id:{$ne:doc._id}})) throw badRequest('That email already belongs to another employee.');
    /* Round 121: a new address is not verified. Its old verification and Gmail connection end here,
       before the save — if the save then fails, the worst case is verifying again, never a
       verification that carries over to an address nobody checked. */
    if (body.email !== undefined && String(body.email || '').trim().toLowerCase() !== String(doc.email || '').toLowerCase()) {
      const { addressChanged } = await import('../../services/mail/mailCentre.js');
      await addressChanged({ userId: doc._id, from: doc.email, to: String(body.email || '').trim(), actor: req?.user });
    }
    if (body.password) {
      doc.passwordHash = await argon2.hash(body.password);
      doc.mustChangePassword = true;
      /* A reset ends the user's existing sessions — the usual reason for one is a compromised account. */
      doc.passwordChangedAt = new Date();
      doc.refreshTokenHash = undefined;
      doc.sessions = [];
      delete body.password;
    }
  }
}));

router.use('/roles', asyncHandler(async (_req, _res, next) => {
  await ensureSystemRolesOnce().catch(() => {});
  next();
}), crudRouter({ model: Role, module: 'admin', entityType: 'Role', searchable: ['code', 'name'] }));
router.use('/departments', crudRouter({ model: Department, module: 'admin', entityType: 'Department', searchable: ['code', 'name'] }));
/* A second plant ends "the company's only plant" (tenancy/plantScope.js solePlant) at once. */
router.use('/plants', crudRouter({ model: Plant, module: 'admin', entityType: 'Plant', searchable: ['code', 'name'], afterCreate: () => forgetSolePlant() }));
router.use('/warehouses', crudRouter({ model: Warehouse, module: 'admin', entityType: 'Warehouse', searchable: ['code', 'name'], filters: ['type', 'plant'], populate: [{ path: 'plant', select: 'code name' }] }));
router.use('/bins', crudRouter({ model: Bin, module: 'admin', entityType: 'Bin', searchable: ['code'], filters: ['warehouse'] }));
router.use('/work-centers', crudRouter({ model: WorkCenter, module: 'admin', entityType: 'WorkCenter', searchable: ['code', 'name'] }));
/*
 * A unit's conversion is one level deep and positive: 1 GM = 0.001 KG (base KG).
 * A unit that is its own base, a base that has a base of its own, or a factor
 * of zero would give BOM explosions a wrong or meaningless factor
 * (services/bomRequirement.js), so they are refused here.
 */
async function checkUomConversion(body, existing) {
  const baseId = Object.hasOwn(body, 'baseUom') ? body.baseUom : existing?.baseUom;
  const factor = Object.hasOwn(body, 'conversionToBase') ? body.conversionToBase : existing?.conversionToBase;
  if (!baseId) return;
  if (existing && String(baseId) === String(existing._id)) throw badRequest('A unit cannot be its own base unit.');
  const base = await Uom.findById(baseId).select('code baseUom').lean();
  if (!base) throw badRequest('That base unit does not exist.');
  if (base.baseUom) throw badRequest(`${base.code} is itself converted to another unit — choose that unit as the base instead.`);
  if (!(Number(factor) > 0)) throw badRequest(`Say how many ${base.code} one of this unit is (greater than zero).`);
}
router.use('/uoms', crudRouter({
  model: Uom, module: 'admin', entityType: 'Uom', searchable: ['code', 'name'],
  beforeCreate: (payload) => checkUomConversion(payload, null),
  beforeUpdate: (existing, body) => checkUomConversion(body, existing),
}));
router.use('/taxes', crudRouter({ model: Tax, module: 'admin', entityType: 'Tax', searchable: ['code', 'name'] }));
router.use('/number-series', crudRouter({ model: NumberSeries, module: 'admin', entityType: 'NumberSeries', searchable: ['documentType', 'prefix'] }));
router.use('/fiscal-periods', crudRouter({ model: FiscalPeriod, module: 'admin', entityType: 'FiscalPeriod', searchable: ['name'] }));
router.use('/document-types', crudRouter({ model: DocumentType, module: 'admin', entityType: 'DocumentType', searchable: ['code', 'label'] }));
router.use('/approval-policies', crudRouter({
  model: ApprovalPolicy, module: 'admin', entityType: 'ApprovalPolicy',
  searchable: ['module', 'documentType', 'name'], filters: ['module', 'documentType', 'enabled'],
  populate: [{ path: 'steps.role', select: 'code name' }, { path: 'steps.user', select: 'name email' }]
}));

/*
 * The catalogue, with the human half attached.
 *
 * This used to return bare key strings, which meant any screen built on it had
 * to carry its own copy of the labels — and a second copy of a label is a second
 * thing to update when "Post" becomes "Commit to ledger". MODULE_META,
 * ACTION_META and ROLE_META already exist server-side; sending them is free and
 * makes the access screen's vocabulary the same vocabulary as the guards.
 *
 * Tiers come along too. The access screen greys nothing, but it does need to
 * know that `read` is a different kind of grant from `approve`, so that handing
 * someone a read permission and handing them an approval look different at the
 * moment of the click rather than after the audit.
 */
/* What requests cost on this server since it started (round 117, services/perf.js): per route —
   count, average and slowest time, database queries, CPU, size — the last slow requests and the
   process (memory, event-loop delay). In memory only; a restart starts it again. */
router.get('/performance', authenticate, requirePermission('admin.read'), asyncHandler(async (req, res) => {
  const perf = await import('../../services/perf.js');
  const cache = await import('../../services/cache.js').catch(() => null);
  ok(res, { ...perf.snapshot({ sort: req.query.sort, limit: req.query.limit }), cache: cache?.stats ? await cache.stats() : null });
}));
router.post('/performance/reset', authenticate, requirePermission('admin.update'), asyncHandler(async (req, res) => {
  (await import('../../services/perf.js')).reset();
  ok(res, { reset: true });
}));

router.get('/permissions', authenticate, requirePermission('admin.read'), asyncHandler(async (req, res) =>
  ok(res, {
    permissions: ALL_PERMISSIONS,
    roleTemplates: ROLE_TEMPLATES,
    modules: MODULES,
    actions: ACTIONS,
    moduleMeta: MODULE_META,
    actionMeta: ACTION_META,
    roleMeta: ROLE_META,
    roleHierarchy: ROLE_HIERARCHY,
    tiers: TIERS
  })));

router.get('/audit-events', authenticate, requirePermission('admin.read'), asyncHandler(async (req, res) => {
  const q = parseQuery(req, { searchable: ['entityNumber', 'message'], allowed: ['module', 'entityType', 'entityId', 'action', 'actor'] });
  const result = await paginate(AuditEvent, q, [{ path: 'actor', select: 'name email' }]);
  ok(res, result.data, result.meta);
}));

router.get('/login-history', authenticate, requirePermission('admin.read'), asyncHandler(async (req, res) => {
  const q = parseQuery(req, { searchable: ['email'], allowed: ['user', 'success'] });
  const result = await paginate(LoginHistory, q, [{ path: 'user', select: 'name email' }]);
  ok(res, result.data, result.meta);
}));

/**
 * Changing what a user may do.
 *
 * This used to happen through `PATCH /admin/users/:id` like any other field,
 * which meant three things were true at once: an unvalidated key could be
 * written and would silently never match, an administrator could raise their own
 * access with no second pair of eyes, and the change landed in the audit trail as
 * an ordinary UPDATE indistinguishable from a phone-number edit. All three are
 * the kind of thing an auditor asks about.
 *
 * So access changes get their own endpoint: keys validated against the
 * catalogue, self-edits refused, and the event recorded with before and after so
 * "who gave them that" is answerable.
 */
/**
 * The production shop floors a user works (Setup › Access): their work-order queue and the
 * handovers they see are limited to those floors' product groups. Empty = no floor for restricted Production/Design users.
 */
// Explicit, audited repair for a National HR login with an absent department.
router.post('/users/:id/repair-hr-department', authenticate, requirePermission('admin.update'), asyncHandler(async (req,res)=>{
  if(req.body?.confirm !== true) throw badRequest('Confirm that the shared HR department reference may be created if missing.');
  const result=await withLock('admin:hr-department-repair',async()=>{
    const user=await User.findById(req.params.id).populate('roles','code');
    if(!user) throw badRequest('User not found');
    const ctx=await employeeWorkspace(user._id);
    if(!ctx.nationalWorkspace || !ctx.targetNational || ctx.targetShared) throw forbidden('This repair is only for an employee assigned exclusively to National.');
    if(!(user.roles||[]).some(r=>['HR_MANAGER','HR_EXECUTIVE'].includes(r.code))) throw badRequest('This login does not have an HR role.');
    if(user.department) throw badRequest('The employee already has a department. Use Edit employee to change it.');
    const matches=await Department.find({$or:[{code:/^HR$/i},{name:/^(HR|Human Resources?)$/i}]}).limit(2);
    if(matches.length>1 || matches.some(d=>d.isActive===false)) throw badRequest('Review the existing HR department records in Plant setup before assigning one.');
    let department=matches[0];
    if(!department){
      department=await Department.create({code:'HR',name:'Human Resources',createdBy:req.user._id});
      await recordAudit({action:'CREATE',module:'admin',entityType:'Department',entityId:department._id,entityNumber:department.code,actor:req.user,ip:req.ip,requestId:req.id,message:'Created missing shared HR reference from National employee repair.'});
    }
    // Compare-and-set: do not overwrite an administrator's concurrent assignment.
    const written=await User.updateOne({_id:user._id,department:null},{$set:{department:department._id,updatedBy:req.user._id}});
    if(written.modifiedCount!==1) throw badRequest('The employee was updated by another administrator. Reload and review.');
    await recordAudit({action:'UPDATE',module:'admin',entityType:'User',entityId:user._id,entityNumber:user.email,actor:req.user,ip:req.ip,requestId:req.id,before:{department:null},after:{department:department._id},message:'Assigned existing or newly created HR department to National HR login.'});
    return {_id: department._id, code:department.code, name:department.name};
  });
  ok(res,result);
}));

router.post('/users/:id/shopfloors', authenticate, requirePermission('admin.update'), asyncHandler(async (req, res) => {
  if(String(req.params.id)===String(req.user._id)) throw forbidden('Ask another administrator to change your shop-floor access.');
  const { SHOPFLOOR_KEYS } = await import('../../services/shopfloors.js');
  const keys = Array.isArray(req.body?.shopfloors) ? [...new Set(req.body.shopfloors.map(String))] : null;
  if (!keys) throw badRequest('Send the shop floors: { shopfloors: ["HT_PANEL", …] } — an empty list blocks restricted production/design users.');
  const bad = keys.filter((k) => !SHOPFLOOR_KEYS.includes(k));
  if (bad.length) throw badRequest(`Not a shop floor: ${bad.join(', ')}. Use ${SHOPFLOOR_KEYS.join(', ')}.`);
  const user = await User.findById(req.params.id);
  if (!user) throw badRequest('User not found');
  const before = [...(user.shopfloors || [])];
  const context = await employeeWorkspace(user._id);
  const problem = floorAssignmentError({before,next:keys,...context});
  if (problem) throw badRequest(problem);
  user.shopfloors = keys;
  user.updatedBy = req.user._id;
  await user.save();
  const synced = await syncUserDivisionsFromShopfloors(user._id, {
    shopfloors: keys,
    actor: req.user,
    reason: req.body?.reason || 'Shopfloor assignment updated (Setup › Assign employee access)',
  });
  await recordAudit({
    action: 'UPDATE', module: 'admin', entityType: 'User', entityId: user._id, entityNumber: user.email, actor: req.user, ip: req.ip, requestId: req.id,
    before: { shopfloors: before }, after: { shopfloors: keys, divisions: synced?.divisions || [], primaryDivision: synced?.primaryDivision || null },
    message: `Shop floors: ${before.join(', ') || 'unassigned'} → ${keys.join(', ') || 'unassigned'} (divisions synced: ${(synced?.divisions || []).join(', ') || 'none'})${req.body?.reason ? ` — ${req.body.reason}` : ''}`,
  });
  ok(res, {
    id: user._id,
    shopfloors: keys,
    divisions: synced?.divisions || [],
    primaryDivision: synced?.primaryDivision || null,
    operationalDivisions: synced?.operationalDivisions || keys,
  });
}));

router.post('/users/:id/access', authenticate, requirePermission('admin.update'), asyncHandler(async (req, res) => {
  const { roles, extraPermissions, deniedPermissions, reason } = req.body;

  if (String(req.params.id) === String(req.user._id)) {
    throw forbidden(
      'You cannot change your own access. Ask another administrator — that is the ' +
      'whole point of the rule, and it is the first thing an audit looks for.'
    );
  }

  const invalid = [...(extraPermissions || []), ...(deniedPermissions || [])]
    .filter((p) => p !== '*' && !p.endsWith('.*') && !ALL_PERMISSIONS.includes(p));
  if (invalid.length) {
    throw badRequest(
      `These are not permissions this system recognises: ${invalid.join(', ')}. ` +
      'A key that does not exist never matches, so granting it looks like it worked and changes nothing.'
    );
  }

  const user = await User.findById(req.params.id).populate('roles', 'code name');
  if (!user) throw badRequest('User not found');

  const before = {
    roles: (user.roles || []).map((r) => r.code || String(r)),
    extraPermissions: [...(user.extraPermissions || [])],
    deniedPermissions: [...(user.deniedPermissions || [])]
  };

  if (roles) {
    const found = await Role.find({ _id: { $in: roles }, isActive: true }).select('_id code').lean();
    if (found.length !== roles.length) throw badRequest('One or more of those roles does not exist or is inactive');
    user.roles = found.map((r) => r._id);
  }
  if (extraPermissions) user.extraPermissions = [...new Set(extraPermissions)];
  if (deniedPermissions) user.deniedPermissions = [...new Set(deniedPermissions)];
  user.updatedBy = req.user._id;
  await user.save();

  const after = await User.findById(user._id).populate('roles', 'code name').lean();
  await recordAudit({
    action: 'UPDATE', module: 'admin', entityType: 'User', entityId: user._id,
    entityNumber: user.email, actor: req.user, ip: req.ip, requestId: req.id,
    before, after: {
      roles: (after.roles || []).map((r) => r.code),
      extraPermissions: after.extraPermissions,
      deniedPermissions: after.deniedPermissions
    },
    message: `Access changed${reason ? ` — ${reason}` : ''}`
  });

  ok(res, { id: user._id, roles: (after.roles || []).map((r) => r.code), extraPermissions: after.extraPermissions, deniedPermissions: after.deniedPermissions });
}));

router.post('/fiscal-periods/:id/lock', authenticate, requirePermission('admin.update', 'accounts.post'), asyncHandler(async (req, res) => {
  const period = await FiscalPeriod.findById(req.params.id);
  if (!period) throw badRequest('Period not found');
  period.isLocked = req.body.locked !== false;
  period.lockedBy = req.user._id;
  period.lockedAt = new Date();
  await period.save();
  await recordAudit({
    action: 'UPDATE', module: 'admin', entityType: 'FiscalPeriod', entityId: period._id,
    entityNumber: period.name, actor: req.user, message: period.isLocked ? 'Period locked' : 'Period unlocked'
  });
  ok(res, period);
}));

export default router;

