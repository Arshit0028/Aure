import { Router } from 'express';
import { recordsWithoutPlant } from '../../services/plantIsolation.js';
import mongoose from 'mongoose';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { badRequest, notFound } from '../../utils/errors.js';
import { recordAudit } from '../../services/audit.js';
import { UserPlantAccess } from '../../models/userPlantAccess.js';
import { SS_FLOORS } from '../../tenancy/shopfloorPolicy.js';
import { invalidatePlantScope, currentPlantScope, assignedPlantScope, withoutPlantScope, strictPlantScope, unrestrictedRoles } from '../../tenancy/plantScope.js';

/**
 * /api/plant-access — which plants each person may see.
 *
 * Kept off generic user CRUD for the same reasons the role/permission
 * endpoint is: validated keys, an audit line that says what changed, and
 * separation of duties — nobody changes their own plant access.
 */
const router = Router();

const Plant = () => {
  const m = mongoose.models.Plant;
  if (!m) throw badRequest('No Plant master is registered.');
  return m;
};
const ids = (list) => [...new Set((list || []).map(String))].filter((v) => mongoose.isValidObjectId(v));

async function plantList() {
  return withoutPlantScope(() => Plant().find({ isActive: { $ne: false } }).select('code name').sort({ code: 1 }).lean());
}

/* What the signed-in user may use — drives plant pickers and the header badge. */
router.get('/me', authenticate, asyncHandler(async (req, res) => {
  /* Assigned plants (not narrowed by the working plant), so the picker can offer each of them. */
  const [{ scope, selected, selectedIgnored }, all] = await Promise.all([assignedPlantScope(), plantList()]);
  const mine = scope ? all.filter((p) => scope.ids.some((id) => String(id) === String(p._id))) : all;
  ok(res, {
    allPlants: !scope,
    plants: mine,
    defaultPlant: scope?.default ? String(scope.default) : null,
    /* The working plant this request ran in (X-Plant), or the one refused because it is not theirs. */
    selected: selected && mine.some((p) => String(p._id) === selected) ? selected : null,
    selectedIgnored: selectedIgnored || (selected && !mine.some((p) => String(p._id) === selected) ? selected : null),
  });
}));

/* Every plant, for the assignment screen. */
router.get('/plants', authenticate, requirePermission('admin.read'),
  asyncHandler(async (req, res) => ok(res, await plantList())));

/* Assignment for every user, keyed by user id — the roster shows a badge from this. */
router.get('/users', authenticate, requirePermission('admin.read'), asyncHandler(async (req, res) => {
  const rows = await UserPlantAccess.find().select('user allPlants plants defaultPlant version updatedAt').lean();
  ok(res, Object.fromEntries(rows.map((r) => [String(r.user), r])));
}));

router.get('/users/:id', authenticate, requirePermission('admin.read'), asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw notFound('User not found');
  ok(res, await UserPlantAccess.findOne({ user: req.params.id }).lean());
}));

/**
 * Sets one person's plant access — the single write path (this screen, the bulk assign below and
 * a new user's plants on Setup › Users). Same checks everywhere: plants exist, a restricted
 * administrator hands out only their own plants, nobody changes their own, one audit line each.
 */
/*
 * Whether the signed-in administrator may grant these plants: they exist, and a granter restricted
 * to some plants hands out only those. Also used before a new user is saved (Setup › Users), so a
 * grant that would be refused stops the user being created without plants.
 */
export async function checkPlantGrant({ allPlants: all, plants: list, defaultPlant: wanted }) {
  const allPlants = Boolean(all);
  const plants = allPlants ? [] : ids(list);
  /* Restricted users: default must be one of theirs (schema enforces).
     All-plants users: an optional home plant for records they create. */
  const requested = wanted && mongoose.isValidObjectId(wanted) ? String(wanted) : null;
  const defaultPlant = allPlants ? requested || undefined : (requested && plants.includes(requested) ? requested : plants[0]);
  if (allPlants && defaultPlant) {
    const exists = await withoutPlantScope(() => Plant().exists({ _id: defaultPlant }));
    if (!exists) throw badRequest('The home plant does not exist.');
  }

  if (!allPlants && plants.length) {
    const known = await withoutPlantScope(() => Plant().countDocuments({ _id: { $in: plants } }));
    if (known !== plants.length) throw badRequest('One or more plants do not exist.');
  }

  /* An administrator restricted to some plants may only hand out those plants. */
  const granter = (await assignedPlantScope()).scope; // what they hold, not the plant they are working in
  if (granter) {
    if (allPlants) throw Object.assign(new Error('Only an administrator with all plants can grant all plants.'), { status: 403, statusCode: 403, expose: true });
    const outside = plants.filter((p) => !granter.ids.some((g) => String(g) === p));
    if (outside.length) throw Object.assign(new Error('You can only assign plants you are assigned to yourself.'), { status: 403, statusCode: 403, expose: true });
  }
  return { allPlants, plants, defaultPlant };
}

export async function applyPlantAccess({ userId, allPlants: all, plants: list, defaultPlant: wanted, reason, actor }) {
  if (!mongoose.isValidObjectId(String(userId || ''))) throw notFound('User not found');
  if (String(userId) === String(actor?._id)) {
    throw Object.assign(new Error('Your own plant access has to be changed by a different administrator.'), { status: 403, statusCode: 403, expose: true });
  }
  const User = mongoose.models.User;
  if (User && !(await User.exists({ _id: userId }))) throw notFound('User not found');

  const { allPlants, plants, defaultPlant } = await checkPlantGrant({ allPlants: all, plants: list, defaultPlant: wanted });

  const before = await UserPlantAccess.findOne({ user: userId }).lean();
  const employee = User ? await User.findById(userId).select('shopfloors').lean() : null;
  if (employee?.shopfloors?.some(k=>SS_FLOORS.includes(k))) {
    const previous=(before?.plants || []).map(String);
    if (allPlants || plants.length!==1 || (before && (before.allPlants || previous.length!==1 || previous[0]!==plants[0])))
      throw badRequest('Remove SS and Clean Room floor assignments before changing this employee’s plant access; then assign floors in their new plant.');
  }
  let doc = await UserPlantAccess.findOne({ user: userId });
  if (!doc) doc = new UserPlantAccess({ user: userId });
  else doc.version += 1;
  doc.allPlants = allPlants;
  doc.plants = plants;
  doc.defaultPlant = defaultPlant;
  doc.reason = reason ? String(reason).slice(0, 300) : undefined;
  doc.updatedBy = actor?._id;
  try {
    await doc.save();
  } catch (err) {
    if (err?.name === 'ValidationError') throw badRequest(Object.values(err.errors).map((e) => e.message).join(' '));
    throw err;
  }
  invalidatePlantScope(userId);
  /* users.plants is the copy HR and the profile show — kept equal to what the runtime reads. */
  if (User) await User.updateOne({ _id: userId }, { $set: { plants: allPlants ? [] : plants } }).catch(() => {});

  const every = await plantList();
  const label = (l) => (l || []).map((id) => every.find((p) => String(p._id) === String(id))?.code || id).join(', ') || '—';
  await recordAudit({
    action: 'UPDATE', module: 'admin', entityType: 'UserPlantAccess', entityId: doc._id, entityNumber: String(userId), actor,
    message: `Plant access: ${before ? (before.allPlants ? 'all plants' : label(before.plants)) : `none (${strictPlantScope() ? 'saw no plant records' : 'legacy: all'})`} → ` +
      `${allPlants ? 'all plants' : label(plants)}${defaultPlant ? `; default ${label([defaultPlant])}` : ''}` +
      `${doc.reason ? ` — ${doc.reason}` : ''}`,
  });
  return doc.toObject();
}

/* PUT is the REST verb; POST is accepted too so screens using the shared
   post() helper need no client change. Same handler, same checks. */
const saveAccess = asyncHandler(async (req, res) => {
  ok(res, await applyPlantAccess({ userId: req.params.id, ...req.body, actor: req.user }));
});

/**
 * Who would see nothing. With strict plant access (production), a person with no plant
 * assignment sees no plant record at all — requisitions, POs, GRNs, bills, work orders, sales
 * orders — and nothing on the screen says why. Administrators and management are exempt.
 */
router.get('/status', authenticate, requirePermission('admin.read'), asyncHandler(async (req, res) => {
  const User = mongoose.models.User;
  const [users, rows, every] = await Promise.all([
    User.find({ isActive: { $ne: false } }).select('name email roles').populate('roles', 'code name').lean(),
    UserPlantAccess.find().select('user').lean(),
    plantList(),
  ]);
  const has = new Set(rows.map((r) => String(r.user)));
  const exempt = (u) => (u.roles || []).some((r) => unrestrictedRoles().includes(String(r?.code || '').toUpperCase()));
  const noAccess = users.filter((u) => !has.has(String(u._id)) && !exempt(u))
    .map((u) => ({ _id: u._id, name: u.name, email: u.email, roles: (u.roles || []).map((r) => r.name || r.code) }));
  /* Records with no plant are hidden from everyone assigned to a plant, however well people are assigned. */
  const missing = await recordsWithoutPlant();
  ok(res, {
    strict: strictPlantScope(), plants: every, activeUsers: users.length, noAccess, exemptRoles: unrestrictedRoles(),
    recordsWithoutPlant: missing.reduce((a, m) => a + m.withoutPlant, 0), recordsWithoutPlantBy: missing,
  });
}));

/** The same plants for many people at once (e.g. everyone the status above lists). */
router.post('/bulk', authenticate, requirePermission('admin.update'), asyncHandler(async (req, res) => {
  const people = ids(req.body?.users);
  if (!people.length) throw badRequest('Choose the people to assign.');
  if (!req.body?.allPlants && !ids(req.body?.plants).length) throw badRequest('Choose at least one plant, or All plants.');
  const done = [];
  const skipped = [];
  for (const userId of people) {
    if (String(userId) === String(req.user._id)) { skipped.push({ user: userId, reason: 'your own access is changed by another administrator' }); continue; }
    try {
      await applyPlantAccess({ userId, allPlants: req.body.allPlants, plants: req.body.plants, defaultPlant: req.body.defaultPlant, reason: req.body.reason || 'Assigned in bulk (Setup › Access)', actor: req.user });
      done.push(userId);
    } catch (e) {
      skipped.push({ user: userId, reason: e.message });
    }
  }
  ok(res, { assigned: done.length, skipped });
}));

router.put('/users/:id', authenticate, requirePermission('admin.update'), saveAccess);
router.post('/users/:id', authenticate, requirePermission('admin.update'), saveAccess);

export default router;

