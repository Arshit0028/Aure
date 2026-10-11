import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // plugin registered before models compile, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';
import { UserPlantAccess } from '../models/userPlantAccess.js';
import { invalidatePlantScope } from '../tenancy/plantScope.js';

/**
 * Recreates the user roster with plant access — including the administrator.
 *
 * Users ONLY. It does not touch roles, permissions, masters or transactions —
 * unlike `npm run seed`, which also replaces every role's permissions.
 *
 *   node src/seed/seedUsersWithPlants.js --list            roles, plants, users as they are now
 *   node src/seed/seedUsersWithPlants.js --dry-run         what would be created, writes nothing
 *   node src/seed/seedUsersWithPlants.js                   create / repair
 *   ... --password 'Something@123'                         password for NEW accounts (default Admin@12345)
 *   ... --reset-passwords                                  also reset passwords of existing seeded emails
 *   ... --home PLANT1                                      home plant for the all-plants accounts: records
 *                                                          they create with nothing to inherit from land here
 *
 * ── The roster ────────────────────────────────────────────────────────────
 *
 * scope 'ALL'   one account, every plant (admin, management, accounts, sales,
 *               purchase, design). These desks work across plants.
 * scope 'EACH'  one account PER PLANT for shop-floor desks (store, planner,
 *               operator, quality, maintenance, dispatch), e.g.
 *                 store.plant1@factory.local    → PLANT1 only
 *                 store.nils002@factory.local   → NILS002 only
 *               Sign in as each to see isolation working: the Baddi storekeeper
 *               cannot see a single National record.
 *
 * Edit ROSTER below to change who gets what. Re-running is safe: existing
 * accounts keep their password (unless --reset-passwords) and have their role
 * and plant access brought back in line with the roster.
 *
 * Passwords are hashed with argon2, the same as the application's own seed.
 * These are development accounts with a printed password; change them before
 * anyone outside the team can reach the server.
 */

const ROSTER = [
  { role: 'ADMIN', name: 'Administrator', email: 'admin@factory.local', scope: 'ALL' },
  { role: 'MANAGEMENT', name: 'Priya Menon', email: 'management@factory.local', scope: 'ALL' },
  { role: 'ACCOUNTS', name: 'Meera Iyer', email: 'accounts@factory.local', scope: 'ALL' },
  { role: 'SALES', name: 'Rahul Sharma', email: 'sales@factory.local', scope: 'ALL' },
  { role: 'PURCHASE', name: 'Anita Desai', email: 'purchase@factory.local', scope: 'ALL' },
  { role: 'DESIGN_ENGINEERING', name: 'Arjun Nair', email: 'design@factory.local', scope: 'ALL' },

  { role: 'STORE', name: 'Vikram Singh', local: 'store', scope: 'EACH' },
  { role: 'PRODUCTION_PLANNER', name: 'Suresh Patel', local: 'planner', scope: 'EACH' },
  { role: 'PRODUCTION_OPERATOR', name: 'Ramesh Kumar', local: 'operator', scope: 'EACH' },
  { role: 'QUALITY', name: 'Kavita Rao', local: 'quality', scope: 'EACH' },
  { role: 'MAINTENANCE', name: 'Deepak Joshi', local: 'maintenance', scope: 'EACH' },
  { role: 'DISPATCH', name: 'Sunita Verma', local: 'dispatch', scope: 'EACH' },
];

const DOMAIN = 'factory.local';
const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const DRY = has('--dry-run');
const PASSWORD = val('--password') || 'Admin@12345';
const RESET = has('--reset-passwords');
const HOME = val('--home');

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '');

async function hash(plain) {
  try {
    const argon2 = (await import('argon2')).default;
    return argon2.hash(plain);
  } catch {
    throw new Error('argon2 is not installed in backend/ — the app signs users in with argon2, so a different hash would create accounts nobody can use. Run: npm i argon2');
  }
}

/** Sets a value only if the User schema has that path — schemas differ between installs. */
const setIf = (User, doc, path, value) => { if (User.schema.path(path) && value !== undefined) doc[path] = value; };

async function list() {
  const roles = await mongoose.model('Role').find().select('code name').sort({ code: 1 }).lean();
  const plants = await mongoose.model('Plant').find().select('code name isActive').sort({ code: 1 }).lean();
  const users = await mongoose.model('User').find().select('name email roles isActive').lean();
  const access = await UserPlantAccess.find().lean();
  console.log('\nROLES');
  for (const r of roles) console.log(`  ${(r.code || '').padEnd(24)} ${r.name || ''}`);
  console.log('\nPLANTS');
  for (const p of plants) console.log(`  ${(p.code || '').padEnd(12)} ${p.name}${p.isActive === false ? '  [inactive]' : ''}`);
  console.log(`\nUSERS (${users.length})`);
  for (const u of users) {
    const a = access.find((x) => String(x.user) === String(u._id));
    const scope = !a ? 'not assigned' : a.allPlants ? 'all plants'
      : a.plants.map((id) => plants.find((p) => String(p._id) === String(id))?.code || '?').join(', ');
    const rc = (u.roles || []).map((id) => roles.find((r) => String(r._id) === String(id))?.code || '?').join(', ');
    console.log(`  ${(u.email || '').padEnd(34)} ${rc.padEnd(22)} ${scope}${u.isActive === false ? '  [inactive]' : ''}`);
  }
  console.log('');
}

async function main() {
  await connectDb();
  if (has('--list')) return list();

  const User = mongoose.model('User');
  const Role = mongoose.model('Role');
  const plants = await mongoose.model('Plant').find({ isActive: { $ne: false } }).select('code name').sort({ code: 1 }).lean();
  if (!plants.length) throw new Error('No active plants. Create them in Setup › Plant setup first.');
  const home = HOME ? plants.find((p) => p.code === HOME || p.code === HOME.toUpperCase()) : null;
  if (HOME && !home) throw new Error(`--home ${HOME}: no such active plant (${plants.map((p) => p.code).join(', ')}).`);

  const roles = await Role.find().select('code name permissions').lean();
  const roleBy = (code) => roles.find((r) => r.code === code);

  /* The administrator must come back even if the ADMIN code was renamed:
     fall back to whichever role holds the wildcard permission. */
  if (!roleBy('ADMIN')) {
    const wildcard = roles.find((r) => (r.permissions || []).includes('*'));
    if (!wildcard) throw new Error('No ADMIN role and no role with "*" permission — roles were deleted too. Run: npm run seed, then node src/seed/extendRoles.js');
    ROSTER[0].role = wildcard.code;
  }

  /* Expand the roster into concrete accounts. */
  const accounts = [];
  for (const r of ROSTER) {
    if (r.scope === 'ALL') {
      accounts.push({ ...r, allPlants: true, plants: [] });
    } else {
      for (const p of plants) {
        accounts.push({
          ...r,
          email: `${r.local}.${slug(p.code)}@${DOMAIN}`,
          name: `${r.name} (${p.name})`,
          allPlants: false,
          plants: [p._id],
          plantCode: p.code,
        });
      }
    }
  }

  console.log(`\n${DRY ? 'DRY RUN — nothing will be written' : 'Seeding users'} · ${plants.length} plant(s): ${plants.map((p) => p.code).join(', ')}\n`);

  const passwordHash = DRY ? null : await hash(PASSWORD);
  const results = [];

  for (const a of accounts) {
    const role = roleBy(a.role);
    if (!role) {
      console.log(`  ! skip ${a.email.padEnd(34)} role ${a.role} does not exist`);
      continue;
    }

    let user = await User.findOne({ email: a.email });
    const isNew = !user;
    if (DRY) {
      results.push({ ...a, action: isNew ? 'would create' : 'would update' });
      continue;
    }

    try {

      if (isNew) {
        user = new User({ email: a.email });
        setIf(User, user, 'passwordHash', passwordHash);
        setIf(User, user, 'employeeCode', `EMP-${a.role.slice(0, 6)}${a.plantCode ? `-${a.plantCode}` : ''}`);
      } else if (RESET) {
        setIf(User, user, 'passwordHash', passwordHash);
      }
      setIf(User, user, 'name', a.name);
      setIf(User, user, 'isActive', true);
      if (User.schema.path('roles')) user.roles = [role._id];
      else setIf(User, user, 'role', role._id);
      await user.save();

      /* Explicit $unset: an undefined value inside $set is not a reliable way to clear a field. */
      const update = {
        $set: { allPlants: a.allPlants, plants: a.plants, reason: 'seedUsersWithPlants.js' },
        $inc: { version: 1 },
      };
      if (a.allPlants && home) update.$set.defaultPlant = home._id;
      else if (a.allPlants) update.$unset = { defaultPlant: 1 };
      else update.$set.defaultPlant = a.plants[0];
      await UserPlantAccess.findOneAndUpdate({ user: user._id }, update, { upsert: true, runValidators: true });
      invalidatePlantScope(user._id);
      results.push({ ...a, action: isNew ? 'created' : (RESET ? 'updated + password reset' : 'updated') });
    } catch (err) {
      /* One bad account (e.g. a field your User schema requires that this seed
         does not know) must not stop the administrator being restored. */
      const why = err?.name === 'ValidationError' ? Object.values(err.errors).map((e) => e.message).join('; ') : err.message;
      results.push({ ...a, action: `FAILED — ${why}` });
    }
  }

  /* Plant access left behind by deleted users. */
  const live = new Set((await User.find().select('_id').lean()).map((u) => String(u._id)));
  const orphans = (await UserPlantAccess.find().select('user').lean()).filter((x) => !live.has(String(x.user)));
  if (orphans.length && !DRY) await UserPlantAccess.deleteMany({ _id: { $in: orphans.map((o) => o._id) } });

  console.log(`  ${'EMAIL'.padEnd(36)}${'ROLE'.padEnd(22)}${'PLANTS'.padEnd(14)}RESULT`);
  for (const r of results) {
    console.log(`  ${r.email.padEnd(36)}${r.role.padEnd(22)}${(r.allPlants ? 'ALL' : r.plantCode).padEnd(14)}${r.action}`);
  }
  if (orphans.length) console.log(`\n  ${DRY ? 'Would remove' : 'Removed'} ${orphans.length} plant-access record(s) of deleted users.`);

  if (!DRY) {
    console.log(`\n  Password for new accounts: ${PASSWORD}`);
    console.log('  Existing accounts kept their password' + (RESET ? ' — except: reset requested, all seeded accounts now use it.' : '.'));
    console.log('  Sign in: admin@factory.local');
  }
  console.log('');
}

main()
  .catch((e) => { console.error(`\n✘ ${e.message}\n`); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
