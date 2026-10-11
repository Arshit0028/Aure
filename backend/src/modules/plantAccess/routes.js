import { Router } from 'express';
import mongoose from 'mongoose';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { badRequest, notFound } from '../../utils/errors.js';
import { recordAudit } from '../../services/audit.js';
import { UserPlantAccess } from '../../models/userPlantAccess.js';
import { invalidatePlantScope, currentPlantScope, assignedPlantScope, withoutPlantScope } from '../../tenancy/plantScope.js';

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
  const { scope, selected, selectedIgnored } = await assignedPlantScope();
  const all = await plantList();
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

/* PUT is the REST verb; POST is accepted too so screens using the shared
   post() helper need no client change. Same handler, same checks. */
const saveAccess = asyncHandler(async (req, res) => {
  const userId = req.params.id;
  if (!mongoose.isValidObjectId(userId)) throw notFound('User not found');
  if (String(userId) === String(req.user._id)) {
    throw Object.assign(new Error('Your own plant access has to be changed by a different administrator.'), { status: 403, statusCode: 403, expose: true });
  }
  const User = mongoose.models.User;
  if (User && !(await User.exists({ _id: userId }))) throw notFound('User not found');

  const allPlants = Boolean(req.body?.allPlants);
  const plants = allPlants ? [] : ids(req.body?.plants);
  /* Restricted users: default must be one of theirs (schema enforces).
     All-plants users: an optional home plant for records they create. */
  const requested = req.body?.defaultPlant && mongoose.isValidObjectId(req.body.defaultPlant) ? String(req.body.defaultPlant) : null;
  const defaultPlant = allPlants ? requested || undefined : requested || plants[0];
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

  const before = await UserPlantAccess.findOne({ user: userId }).lean();
  let doc = await UserPlantAccess.findOne({ user: userId });
  if (!doc) doc = new UserPlantAccess({ user: userId });
  else doc.version += 1;
  doc.allPlants = allPlants;
  doc.plants = plants;
  doc.defaultPlant = defaultPlant;
  doc.reason = req.body?.reason ? String(req.body.reason).slice(0, 300) : undefined;
  doc.updatedBy = req.user._id;
  try {
    await doc.save();
  } catch (err) {
    if (err?.name === 'ValidationError') throw badRequest(Object.values(err.errors).map((e) => e.message).join(' '));
    throw err;
  }
  invalidatePlantScope(userId);

  const all = await plantList();
  const label = (list) => (list || []).map((id) => all.find((p) => String(p._id) === String(id))?.code || id).join(', ') || '—';
  await recordAudit({
    action: 'UPDATE', module: 'admin', entityType: 'UserPlantAccess', entityId: doc._id, entityNumber: String(userId), actor: req.user,
    message: `Plant access: ${before ? (before.allPlants ? 'all plants' : label(before.plants)) : 'none (legacy: all)'} → ` +
      `${allPlants ? 'all plants' : label(plants)}${defaultPlant ? `; default ${label([defaultPlant])}` : ''}` +
      `${doc.reason ? ` — ${doc.reason}` : ''}`,
  });

  ok(res, doc.toObject());
});

router.put('/users/:id', authenticate, requirePermission('admin.update'), saveAccess);
router.post('/users/:id', authenticate, requirePermission('admin.update'), saveAccess);

export default router;
