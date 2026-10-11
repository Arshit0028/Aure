import crypto from 'node:crypto';
import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { invalidatePlantScope } from '../tenancy/plantScope.js';
import { connectDb } from '../config/db.js';
import '../models/index.js';
import '../models/hr.js';
import { UserPlantAccess } from '../models/userPlantAccess.js';
import { ROLE_TEMPLATES } from '../utils/permissions.js';

/**
 * Gate and HR desks per plant — set up like the other plant desks
 * (store.nemr001@…, planner.nils002@…): one login per plant, that plant only.
 *
 *   node src/seed/setupPlantDesks.js                       plan for every active plant (writes nothing)
 *   node src/seed/setupPlantDesks.js --apply               create / repair gate.<plant>@… and hr.<plant>@…
 *     --desks gate,hr            which desks (default both)
 *     --domain factory.local     e-mail domain of the desk logins (default factory.local)
 *     --gate-role GATE_SECURITY  the role the gate logins get — use your own if you already made one
 *                                (e.g. --gate-role GATE); it is used as it is, never changed
 *     --hr-role HR_EXECUTIVE     or HR_MANAGER (default HR_EXECUTIVE: records, attendance, leave on behalf;
 *                                HR_MANAGER also approves leave, exits, bank details)
 *     --password '…'             password for NEW logins (default: a random one each, printed once;
 *                                they must change it at first sign-in)
 *
 *   node src/seed/setupPlantDesks.js --person lal@nemr.in --desk gate --plant NEMR001 [--apply]
 *                              an existing person becomes that plant's gate (or hr) desk: the role is
 *                              added (their other roles stay) and the plant is added to their plants
 *
 * What each desk sees — the dashboards follow the plant:
 *   gate   /gate: vehicles in and out, inward against that plant's POs, its gate passes. Every
 *          business line (Transformer / Medical) — a guard logs every vehicle at their gate.
 *   hr     /hr: that plant's employees, attendance, leave, holidays; Users & access shows only
 *          that plant's logins (and people not yet given a plant) and can give only that plant.
 * Existing desk logins keep their password. Re-running is safe.
 */
const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const APPLY = has('--apply');
const DOMAIN = String(val('--domain') || 'factory.local').toLowerCase();
const DESKS = String(val('--desks') || 'gate,hr').toLowerCase().split(',').map((d) => d.trim()).filter(Boolean);
const HR_ROLE = String(val('--hr-role') || 'HR_EXECUTIVE').toUpperCase();
const GATE_ROLE = String(val('--gate-role') || 'GATE_SECURITY').toUpperCase();
const GATE_PERMS = ['gate.read', 'gate.create', 'gate.update'];
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '');
const S = (v) => String(v?._id || v || '');

const DESK = {
  gate: { role: GATE_ROLE, local: 'gate', label: 'Gate security' },
  hr: { role: HR_ROLE, local: 'hr', label: HR_ROLE === 'HR_MANAGER' ? 'HR manager' : 'HR executive' },
};

/** Pure: the desk logins for these plants. Tested. */
export function deskAccounts(plants, { desks = ['gate', 'hr'], domain = 'factory.local', hrRole = 'HR_EXECUTIVE', gateRole = 'GATE_SECURITY' } = {}) {
  const spec = { gate: { role: gateRole, local: 'gate', label: 'Gate security' }, hr: { role: hrRole, local: 'hr', label: hrRole === 'HR_MANAGER' ? 'HR manager' : 'HR executive' } };
  return plants.flatMap((p) => desks.filter((d) => spec[d]).map((d) => ({
    desk: d, role: spec[d].role, plant: p, email: `${spec[d].local}.${slug(p.code)}@${domain}`, name: `${spec[d].label} (${p.code})`,
  })));
}

async function ensureRole(code) {
  const Role = mongoose.models.Role;
  let role = await Role.findOne({ code }).lean();
  if (role) return role;
  if (!APPLY) return { _id: null, code, missing: true };
  const permissions = code === GATE_ROLE ? GATE_PERMS : ROLE_TEMPLATES[code];
  if (!permissions) throw new Error(`Role ${code} does not exist and there is no template for it.`);
  role = await Role.findOneAndUpdate({ code }, { $setOnInsert: { code, name: code === GATE_ROLE ? 'Gate security' : DESK.hr.label, isSystem: true }, $set: { permissions } }, { upsert: true, new: true, setDefaultsOnInsert: true }).lean();
  console.log(`  ✔ role ${code} created (${permissions.length} permissions)`);
  return role;
}

async function setPlant(userId, plantId, { exact }) {
  const acc = await UserPlantAccess.findOne({ user: userId });
  if (acc?.allPlants && !exact) return 'already all plants — they pick the plant in the plant switcher';
  if (!acc) {
    await UserPlantAccess.create({ user: userId, allPlants: false, plants: [plantId], defaultPlant: plantId, reason: 'setupPlantDesks.js' });
  } else {
    const before = acc.plants.map(S);
    acc.allPlants = false;
    acc.plants = exact ? [plantId] : [...new Set([...before, S(plantId)])];
    if (!acc.defaultPlant || exact) acc.defaultPlant = plantId;
    acc.version = (acc.version || 1) + 1;
    acc.reason = 'setupPlantDesks.js';
    await acc.save();
  }
  /* users.plants is the display copy (HR screens) — keep it equal to what the runtime reads. */
  const now = await UserPlantAccess.findOne({ user: userId }).lean();
  await mongoose.connection.db.collection('users').updateOne({ _id: userId }, { $set: { plants: now.allPlants ? [] : now.plants } });
  invalidatePlantScope(userId);
  return null;
}

async function main() {
  await connectDb();
  const { User, Plant } = mongoose.models;
  const plants = await Plant.find({ isActive: { $ne: false } }).select('code name').sort({ code: 1 }).lean();
  if (!plants.length) throw new Error('No active plants.');
  const codeOf = new Map(plants.map((p) => [S(p._id), p.code]));
  console.log(`\nPlant desks${APPLY ? '' : ' (PLAN — add --apply to write)'}\n`);

  /* ---------------------- an existing person becomes a desk ---------------------- */
  if (val('--person')) {
    const desk = DESK[String(val('--desk') || '').toLowerCase()];
    if (!desk) throw new Error('--desk gate or --desk hr');
    const plant = plants.find((p) => p.code === String(val('--plant') || '').toUpperCase());
    if (!plant) throw new Error(`--plant one of ${plants.map((p) => p.code).join(', ')}`);
    const user = await User.findOne({ email: String(val('--person')).toLowerCase() }).populate('roles', 'code').lean();
    if (!user) throw new Error(`No login ${val('--person')}.`);
    const role = await ensureRole(desk.role);
    const acc = await UserPlantAccess.findOne({ user: user._id }).lean();
    const roles = (user.roles || []).map((r) => r.code);
    console.log(`  ${user.email} (${user.name})`);
    console.log(`    roles   ${roles.join(', ') || 'none'}${roles.includes(desk.role) ? '' : ` → + ${desk.role}`}`);
    console.log(`    plants  ${acc?.allPlants ? 'all plants (unchanged — they pick the plant in the switcher)' : `${(acc?.plants || []).map((p) => codeOf.get(S(p))).join(', ') || 'none'}${(acc?.plants || []).some((p) => S(p) === S(plant._id)) ? '' : ` → + ${plant.code}`}`}`);
    if (user.isActive === false) console.log('    ! the login is inactive — re-activate it on Setup › Users or HR › Users & access');
    if (!APPLY) { console.log('\n  Add --apply.\n'); return; }
    if (!roles.includes(desk.role)) await User.updateOne({ _id: user._id }, { $addToSet: { roles: role._id } });
    const note = await setPlant(user._id, plant._id, { exact: false });
    await mongoose.connection.db.collection('auditevents').insertOne({
      action: 'UPDATE', module: 'security', entityType: 'User', entityId: user._id, entityNumber: user.email, actorName: 'setupPlantDesks.js',
      message: `${user.email}: ${desk.role} desk for ${plant.code}${note ? ` (${note})` : ''}`, createdAt: new Date(), updatedAt: new Date(),
    });
    console.log(`\n  ✔ ${user.email} is ${plant.code}'s ${desk.label.toLowerCase()} desk${note ? ` — ${note}` : ''}. It applies on their next click.\n`);
    return;
  }

  /* ------------------------------ one desk per plant ------------------------------ */
  const accounts = deskAccounts(plants, { desks: DESKS, domain: DOMAIN, hrRole: HR_ROLE, gateRole: GATE_ROLE });
  /* A gate role that exists must be gate-only, or every gate login would get more than the gate. */
  if (DESKS.includes('gate')) {
    const r = await mongoose.models.Role.findOne({ code: GATE_ROLE }).select('permissions').lean();
    /* Any gate.* action is still the gate (the desk uses read / create / update; the others open nothing
       more). Anything from another module — store, purchase, the "*" wildcard — is refused. */
    const extra = (r?.permissions || []).filter((p) => !/^gate\./.test(p) && !/^(notifications|profile|self)\./.test(p));
    if (extra.length) throw new Error(`Role ${GATE_ROLE} also grants ${extra.slice(0, 6).join(', ')}${extra.length > 6 ? ' …' : ''} — outside the gate. A gate login must not open other modules; remove those from the role (Setup › Roles) or pick another with --gate-role.`);
    const missing = GATE_PERMS.filter((p) => !(r?.permissions || []).some((x) => x === p || x === 'gate.*'));
    if (r && missing.length) throw new Error(`Role ${GATE_ROLE} lacks ${missing.join(', ')} — the gate desk needs read, create and update.`);
  }
  const roles = {};
  for (const r of [...new Set(accounts.map((a) => a.role))]) roles[r] = await ensureRole(r);
  const argon2 = APPLY ? (await import('argon2')).default : null;
  const printed = [];
  for (const a of accounts) {
    const role = roles[a.role];
    const user = await User.findOne({ email: a.email }).populate('roles', 'code').lean();
    const acc = user ? await UserPlantAccess.findOne({ user: user._id }).lean() : null;
    const rolesNow = (user?.roles || []).map((r) => r.code);
    const plantsNow = acc?.allPlants ? ['ALL'] : (acc?.plants || []).map((p) => codeOf.get(S(p)));
    const okRoles = rolesNow.length === 1 && rolesNow[0] === a.role;
    const okPlant = plantsNow.length === 1 && plantsNow[0] === a.plant.code;
    const status = !user ? 'create' : okRoles && okPlant && user.isActive !== false ? 'ok' : 'repair';
    console.log(`  ${a.email.padEnd(32)} ${a.role.padEnd(15)} ${a.plant.code.padEnd(9)} ${status === 'ok' ? '✔ in place' : status === 'create' ? '+ create' : `~ repair (${[!okRoles && `roles ${rolesNow.join('/') || 'none'} → ${a.role}`, !okPlant && `plants ${plantsNow.join('/') || 'none'} → ${a.plant.code}`, user.isActive === false && 're-activate'].filter(Boolean).join('; ')})`}`);
    if (!APPLY || status === 'ok') continue;
    let id = user?._id;
    if (!user) {
      const password = val('--password') || crypto.randomBytes(9).toString('base64url');
      const doc = new User({ email: a.email, name: a.name, passwordHash: await argon2.hash(password), roles: [role._id], isActive: true });
      if (User.schema.path('mustChangePassword') && !val('--password')) doc.mustChangePassword = true;
      await doc.save();
      id = doc._id;
      printed.push([a.email, password]);
    } else {
      await User.updateOne({ _id: id }, { $set: { roles: [role._id], isActive: true } });
    }
    await setPlant(id, a.plant._id, { exact: true });
  }
  if (APPLY) {
    await mongoose.connection.db.collection('auditevents').insertOne({
      action: 'UPDATE', module: 'security', entityType: 'User', entityNumber: 'plant desks', actorName: 'setupPlantDesks.js',
      message: `Plant desks (${DESKS.join(', ')}) set up for ${plants.map((p) => p.code).join(', ')}`, createdAt: new Date(), updatedAt: new Date(),
    });
    if (printed.length) {
      console.log(`\n  Passwords for the new logins (shown once${val('--password') ? '' : ' — they change it at first sign-in'}):`);
      printed.forEach(([e, p]) => console.log(`    ${e.padEnd(32)} ${p}`));
    }
    console.log('\n  ✔ Done. Gate logins land on /gate, HR logins on /hr — each sees only its plant.');
  } else console.log('\n  Add --apply.');
  console.log('');
}

if (process.argv[1] && process.argv[1].endsWith('setupPlantDesks.js')) {
  main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
}
