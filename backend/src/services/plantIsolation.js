import mongoose from 'mongoose';
import { MODES, derivePlant } from '../tenancy/plantScope.js';
import { invalidateAccess, loadAccess } from '../tenancy/divisionScope.js';
import { recordAudit } from './audit.js';
import { UserPlantAccess } from '../models/userPlantAccess.js';

/* The ONE collection the runtime reads (plantScope.js → UserPlantAccess). Never a hand-typed name:
   'userplantaccesses' (Mongoose's default) is not it — the model sets collection 'user_plant_access'. */
const accessCollection = () => UserPlantAccess.collection;

/**
 * Plant isolation — each plant's data stays with the plant.
 *
 * The plant layer (tenancy/plantScope.js) already filters every plant-held
 * record by the signed-in user's plants. What was missing: a way to see who
 * works where, which records have no plant, and to switch on STRICT mode
 * (a user with no plant assignment sees no plant) safely from the screen,
 * plus guards on the plant record itself — a plant that holds data cannot be
 * deleted, and a plant's GSTIN cannot change once invoices carry it.
 */
const db = () => mongoose.connection.db;
const S = (v) => String(v?._id || v || '');
const E = (status, message, code, details) => Object.assign(new Error(message), { status, statusCode: status, expose: true, code, details });
const ALWAYS_ALL = () => String(process.env.VISIBILITY_ALL_ROLES || 'ADMIN,MANAGEMENT').split(',').map((s) => s.trim().toUpperCase());
const isAdmin = (u) => Boolean(u?.permissionSet?.has?.('admin.update') || (u?.roleCodes || []).some((r) => ALWAYS_ALL().includes(r)));
/** Plant-held models (own plant field or one added by the plant layer). */
const plantModels = () => [...MODES.entries()].filter(([, m]) => m === 'plant' || m === 'added').map(([n]) => n).filter((n) => mongoose.models[n]);

/** Pure: who would lose all access if strict were on. Tested. */
export function usersWithoutPlant(users, accessByUser, roleCodesOf) {
  return users.filter((u) => u.isActive !== false
    && !roleCodesOf(u).some((r) => ALWAYS_ALL().includes(r))
    && !(accessByUser.get(S(u._id))?.allPlants || accessByUser.get(S(u._id))?.plants?.length));
}

export async function overview() {
  const [plants, users, access, roles, warehouses] = await Promise.all([
    db().collection('plants').find({}).sort({ code: 1 }).toArray(),
    db().collection('users').find({}).project({ name: 1, email: 1, isActive: 1, roles: 1 }).toArray(),
    accessCollection().find({}).toArray(),
    db().collection('roles').find({}).project({ code: 1 }).toArray(),
    db().collection('warehouses').find({}).project({ plant: 1 }).toArray(),
  ]);
  const roleCode = new Map(roles.map((r) => [S(r._id), r.code]));
  const codesOf = (u) => (u.roles || []).map((r) => roleCode.get(S(r))).filter(Boolean);
  const acc = new Map(access.map((a) => [S(a.user), a]));
  const counts = {};
  for (const name of ['SalesOrder', 'WorkOrder', 'PurchaseOrder', 'SalesInvoice', 'Grn', 'Employee']) {
    const M = mongoose.models[name];
    if (!M) continue;
    for (const r of await M.collection.aggregate([{ $group: { _id: '$plant', n: { $sum: 1 } } }]).toArray()) {
      counts[S(r._id)] ||= {}; counts[S(r._id)][name] = r.n;
    }
  }
  const { policy } = await loadAccess();
  const unassigned = usersWithoutPlant(users, acc, codesOf);
  const missing = [];
  for (const name of plantModels()) {
    const n = await mongoose.models[name].collection.countDocuments({ $or: [{ plant: null }, { plant: { $exists: false } }] });
    if (n) missing.push({ model: name, withoutPlant: n });
  }
  return {
    strict: process.env.PLANT_SCOPE_STRICT === 'true' || Boolean(policy?.plantStrict), strictFromEnv: process.env.PLANT_SCOPE_STRICT === 'true',
    plants: plants.map((p) => ({
      _id: p._id, code: p.code, name: p.name, city: p.city || p.address?.city || '', gstin: p.gstin || '',
      people: users.filter((u) => u.isActive !== false && (acc.get(S(u._id))?.allPlants || (acc.get(S(u._id))?.plants || []).some((x) => S(x) === S(p._id)))).map((u) => u.name),
      warehouses: warehouses.filter((w) => S(w.plant) === S(p._id)).length, records: counts[S(p._id)] || {},
    })),
    unassigned: unassigned.map((u) => ({ _id: u._id, name: u.name, email: u.email })), documentsWithoutPlant: missing,
    ready: !unassigned.length && !missing.length,
  };
}

export async function setStrict({ on, reason, actor }) {
  if (!isAdmin(actor)) throw E(403, 'Only management or an administrator can change plant isolation.', 'NOT_ACCESS_ADMIN');
  const why = String(reason || '').trim();
  if (why.length < 5) throw E(400, 'Give the reason (at least 5 characters).', 'REASON');
  if (on) {
    const o = await overview();
    if (!o.ready) throw E(409, `Not ready: ${o.unassigned.length} active user(s) have no plant (they would see nothing), ${o.documentsWithoutPlant.reduce((a, d) => a + d.withoutPlant, 0)} record(s) have no plant. Assign people on Setup › Access and run src/seed/setupPlants.js.`, 'NOT_READY', o);
  }
  await db().collection('accesspolicy').updateOne({ _id: 'policy' }, { $set: { plantStrict: Boolean(on), plantStrictChangedAt: new Date(), plantStrictChangedBy: actor?._id || null } }, { upsert: true });
  invalidateAccess();
  await recordAudit({ action: 'UPDATE', module: 'security', entityType: 'AccessPolicy', entityNumber: 'plant isolation', message: `Strict plant isolation ${on ? 'ON' : 'OFF'} — ${why}`,
    ...(actor?._id ? { actor } : { actorName: actor?.name || 'system' }) }).catch(() => {});
  return overview();
}

/** Before a plant is deleted: nothing may still belong to it. */
export async function guardPlantDelete(plantId) {
  if (!mongoose.isValidObjectId(String(plantId))) return;
  const id = new mongoose.Types.ObjectId(String(plantId));
  const held = [];
  for (const name of plantModels()) {
    const n = await mongoose.models[name].collection.countDocuments({ plant: id }, { limit: 1 });
    if (n) held.push(name);
  }
  const wh = await db().collection('warehouses').countDocuments({ plant: id }, { limit: 1 });
  if (held.length || wh) throw E(409, `This plant holds data (${[...(wh ? ['Warehouse'] : []), ...held].slice(0, 6).join(', ')}${held.length > 6 ? ' …' : ''}). A plant with records is never deleted — mark it inactive instead.`, 'PLANT_HAS_DATA');
}
/** A plant's GSTIN is on its invoices; once one is posted it cannot change here. */
export async function guardPlantIdentity(plantId, body = {}) {
  if (!mongoose.isValidObjectId(String(plantId))) return;
  const plant = await db().collection('plants').findOne({ _id: new mongoose.Types.ObjectId(String(plantId)) }, { projection: { gstin: 1, code: 1 } });
  if (!plant) return;
  const changing = ['gstin', 'code'].filter((k) => body[k] !== undefined && String(body[k]).trim().toUpperCase() !== String(plant[k] || '').trim().toUpperCase());
  if (!changing.length) return;
  const posted = await db().collection('salesinvoices').countDocuments({ plant: plant._id, status: { $in: ['POSTED', 'PARTIAL', 'PAID', 'CLOSED'] } }, { limit: 1 });
  if (posted) throw E(409, `${plant.code}'s ${changing.join(' and ')} appear on posted invoices and cannot be changed here. A new GSTIN means a new plant registration — create a new plant.`, 'PLANT_IDENTITY_LOCKED');
}

export async function backfillPlants({ apply = false, defaultPlant = null } = {}) {
  const out = [];
  for (const name of plantModels()) {
    const col = mongoose.models[name].collection;
    const rows = await col.find({ $or: [{ plant: null }, { plant: { $exists: false } }] }).limit(5000).toArray();
    if (!rows.length) continue;
    let set = 0; const unresolved = [];
    for (const r of rows) {
      const p = (await derivePlant(name, r).catch(() => null)) || defaultPlant;
      if (!p) { unresolved.push(r.number || r.code || S(r._id)); continue; }
      if (apply) await col.updateOne({ _id: r._id }, { $set: { plant: new mongoose.Types.ObjectId(S(p)) } });
      set += 1;
    }
    out.push({ model: name, missing: rows.length, set, unresolved });
  }
  return out;
}

export default { overview, setStrict, guardPlantDelete, guardPlantIdentity, backfillPlants, usersWithoutPlant };
