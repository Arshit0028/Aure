import crypto from 'node:crypto';
import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // plugin registered before models compile, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';
import '../models/hr.js';
import { UserPlantAccess } from '../models/userPlantAccess.js';
import { invalidatePlantScope } from '../tenancy/plantScope.js';
import { ROLE_TEMPLATES } from '../utils/permissions.js';
import { DEFAULT_LEAVE_TYPES } from '../services/hr.js';

/**
 * Creates an HR login. It lands on the HR workspace (/hr) when it signs in,
 * because its role carries HR permissions and no ERP module.
 *
 *   node src/seed/createHrUser.js
 *   node src/seed/createHrUser.js --email hr@nemr.in --name "Riya Sharma" --plants NEMR001,NILS002
 *   node src/seed/createHrUser.js --role HR_EXECUTIVE --email hr.nils@nemr.in --plants NILS002
 *   node src/seed/createHrUser.js --email hr@nemr.in --employee        also create her employee record
 *   node src/seed/createHrUser.js --email hr@nemr.in --reset-password  new password for an existing login
 *
 *   --email      default hr@factory.local
 *   --name       default "HR Manager"
 *   --role       HR_MANAGER (default: everything in HR) or HR_EXECUTIVE (no exits, PAN/bank, adjustments)
 *   --plants     plant codes; default all plants
 *   --password   at least 10 characters; default a generated one, printed once
 *   --employee   create the matching employee record (code in the plant's sequence) and link it
 *
 * Safe to run again: an existing login keeps its password (unless
 * --reset-password) and its other roles; the HR role and plants are added.
 * Also creates the HR roles and default leave types if they don't exist yet.
 */

const args = process.argv.slice(2);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const EMAIL = String(val('--email') || 'hr@factory.local').trim().toLowerCase();
const NAME = val('--name') || 'HR Manager';
const ROLE = String(val('--role') || 'HR_MANAGER').toUpperCase();
const PLANTS = (val('--plants') || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
const GIVEN = val('--password');
const RESET = args.includes('--reset-password');
const WITH_EMPLOYEE = args.includes('--employee');

/* Readable but strong: 4 groups, upper/lower/digit/symbol guaranteed. */
function generatePassword() {
  const pick = (set, n) => Array.from(crypto.randomBytes(n), (b) => set[b % set.length]).join('');
  return `${pick('ABCDEFGHJKLMNPQRSTUVWXYZ', 2)}${pick('abcdefghijkmnpqrstuvwxyz', 4)}-${pick('23456789', 4)}-${pick('@#%+=', 1)}${pick('abcdefghijkmnpqrstuvwxyz', 3)}`;
}

async function hash(plain) {
  try {
    const argon2 = (await import('argon2')).default;
    return argon2.hash(plain);
  } catch {
    throw new Error('argon2 is not installed in backend/ — run: npm i argon2');
  }
}

async function main() {
  if (!['HR_MANAGER', 'HR_EXECUTIVE'].includes(ROLE)) throw new Error('--role must be HR_MANAGER or HR_EXECUTIVE.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(EMAIL)) throw new Error(`"${EMAIL}" is not an e-mail address.`);
  if (GIVEN && GIVEN.length < 10) throw new Error('--password must be at least 10 characters.');
  await connectDb();
  const { Role, User, Plant, Employee, LeaveType } = mongoose.models;

  /* 1. The HR roles (adds permissions, never removes). */
  for (const [code, label] of [['HR_MANAGER', 'HR manager'], ['HR_EXECUTIVE', 'HR executive']]) {
    await Role.updateOne({ code }, { $setOnInsert: { code, name: label, isSystem: true }, $addToSet: { permissions: { $each: ROLE_TEMPLATES[code] } } }, { upsert: true });
  }
  const role = await Role.findOne({ code: ROLE }).lean();
  if (!(await LeaveType.countDocuments())) await LeaveType.insertMany(DEFAULT_LEAVE_TYPES);

  /* 2. Plants. */
  const all = await Plant.find({}).select('code name').sort({ code: 1 }).lean();
  if (!all.length) throw new Error('There are no plants yet. Create one under Setup › Plant setup first.');
  const chosen = PLANTS.length ? PLANTS.map((c) => all.find((p) => p.code.toUpperCase() === c) || c) : all;
  const unknown = chosen.filter((p) => typeof p === 'string');
  if (unknown.length) throw new Error(`Unknown plant code(s): ${unknown.join(', ')}. Known: ${all.map((p) => p.code).join(', ')}.`);

  /* 3. The login. */
  let user = await User.findOne({ email: EMAIL }).select('+passwordHash');
  const isNew = !user;
  let password = null;
  if (isNew || RESET) password = GIVEN || generatePassword();
  if (isNew) {
    user = new User({ email: EMAIL, name: NAME, passwordHash: await hash(password), roles: [role._id], plants: chosen.map((p) => p._id) });
  } else {
    if (RESET) user.passwordHash = await hash(password);
    if (!user.roles.some((r) => String(r) === String(role._id))) user.roles.push(role._id);
    user.plants = [...new Set([...(user.plants || []).map(String), ...chosen.map((p) => String(p._id))])];
    if (val('--name')) user.name = NAME;
  }
  if (User.schema.path('mustChangePassword') && password) user.mustChangePassword = true;
  if (User.schema.path('isActive')) user.isActive = true;
  await user.save();

  /* 4. Plant access (what the tenancy plugin reads). */
  const allPlants = !PLANTS.length;
  await UserPlantAccess.findOneAndUpdate(
    { user: user._id },
    { $set: { allPlants, plants: chosen.map((p) => p._id), defaultPlant: chosen[0]._id, reason: 'createHrUser.js' }, $inc: { version: 1 } },
    { upsert: true, runValidators: true },
  );
  invalidatePlantScope(user._id);

  /* 5. Optionally, the employee record behind the login. */
  let employee = null;
  if (WITH_EMPLOYEE) {
    employee = await Employee.findOne({ user: user._id }).setOptions({ skipPlantScope: true }).lean();
    if (!employee) {
      const plant = chosen[0];
      const res = await mongoose.connection.db.collection('hr_counters').findOneAndUpdate({ _id: `emp:${plant._id}` }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' });
      const code = `${plant.code.toUpperCase()}-${String(res?.value?.seq ?? res?.seq).padStart(4, '0')}`;
      employee = (await Employee.create({
        code, name: user.name, email: EMAIL, plant: plant._id, designation: ROLE === 'HR_MANAGER' ? 'HR Manager' : 'HR Executive',
        employmentType: 'PERMANENT', dateOfJoining: new Date(new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10)), user: user._id, status: 'ACTIVE',
      })).toObject();
    }
  }

  console.log(`\n  ✔ ${isNew ? 'Created' : 'Updated'} HR login\n`);
  console.log(`    E-mail     ${EMAIL}`);
  console.log(`    Password   ${password ? `${password}   ← shown once; change it after the first sign-in` : '(unchanged — add --reset-password to set a new one)'}`);
  console.log(`    Role       ${role.name} (${ROLE})`);
  console.log(`    Plants     ${allPlants ? 'all' : ''} ${chosen.map((p) => p.code).join(', ')}`);
  if (employee) console.log(`    Employee   ${employee.code} — linked (leave and My space work for this login)`);
  console.log('\n    Signs in to the HR workspace (/hr). Users must sign in again to pick up role changes.\n');
}

main()
  .catch((e) => { console.error(`\n✘ ${e.message}\n`); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
