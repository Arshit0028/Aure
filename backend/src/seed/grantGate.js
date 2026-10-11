import crypto from 'node:crypto';
import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';
import { UserPlantAccess } from '../models/userPlantAccess.js';

/**
 * Gate security: the GATE_SECURITY role (gate.read · gate.create · gate.update and
 * nothing else) and, optionally, a login for the guard.
 *
 *   node src/seed/grantGate.js
 *   node src/seed/grantGate.js --email gate.nemr001@nemr.in --name "Main gate NEMR001" --plants NEMR001 [--password …]
 *
 * The guard lands on /gate and every other API refuses them (no other permission).
 * Give them the plant(s) of their gate and the division(s) whose deliveries they log.
 */
const args = process.argv.slice(2);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const PERMS = ['gate.read', 'gate.create', 'gate.update'];

async function main() {
  await connectDb();
  const { Role, User, Plant } = mongoose.models;
  const role = await Role.findOneAndUpdate({ code: 'GATE_SECURITY' }, { $set: { name: 'Gate security', description: 'Vehicles in and out, inward entries, outward gate passes — nothing else.', permissions: PERMS } }, { upsert: true, new: true, setDefaultsOnInsert: true });
  console.log(`\n  ✔ Role GATE_SECURITY: ${PERMS.join(', ')}`);
  const email = val('--email');
  if (!email) { console.log('  (add --email … to create the guard\'s login)\n'); return; }
  const codes = String(val('--plants') || '').split(',').map((c) => c.trim().toUpperCase()).filter(Boolean);
  const plants = codes.length ? await Plant.find({ code: { $in: codes } }).select('code').lean() : [];
  if (codes.length && plants.length !== codes.length) throw new Error(`Unknown plant in ${codes.join(', ')}.`);
  const password = val('--password') || crypto.randomBytes(9).toString('base64url');
  const argon2 = (await import('argon2')).default;
  let user = await User.findOne({ email: email.toLowerCase() }).select('+passwordHash');
  const isNewUser = !user;
  if (user) { user.roles = [role._id]; user.isActive = true; } else user = new User({ email: email.toLowerCase(), name: val('--name') || 'Gate security', passwordHash: await argon2.hash(password), roles: [role._id], plants: plants.map((p) => p._id) });
  if (User.schema.path('mustChangePassword') && !val('--password')) user.mustChangePassword = true;
  await user.save();
  if (plants.length) await UserPlantAccess.findOneAndUpdate({ user: user._id }, { $set: { allPlants: false, plants: plants.map((p) => p._id), defaultPlant: plants[0]._id, reason: 'grantGate.js' } }, { upsert: true, setDefaultsOnInsert: true });
  const division = val('--division');
  if (division) await mongoose.connection.db.collection('users').updateOne({ _id: user._id }, { $set: { divisions: division.toUpperCase().split(','), primaryDivision: division.toUpperCase().split(',')[0] } });
  console.log(`  ✔ ${email} — role GATE_SECURITY${plants.length ? ` · plants ${codes.join(', ')}` : ''}${division ? ` · division ${division.toUpperCase()}` : ''}`);
  if (!isNewUser && !val('--password')) console.log('    (existing login: password unchanged)');
  else console.log(`    Password: ${password}${val('--password') ? '' : '  (shown once — they change it at first sign-in)'}`);
  console.log('');
}
main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
