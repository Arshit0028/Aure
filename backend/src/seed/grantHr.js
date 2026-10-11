import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';
import '../models/hr.js';
import { ROLE_TEMPLATES } from '../utils/permissions.js';
import { DEFAULT_LEAVE_TYPES, istDay } from '../services/hr.js';

/**
 * Switches HR on.
 *
 *   node src/seed/grantHr.js                          roles + default leave types
 *   node src/seed/grantHr.js --import-users           also preview employee records from ERP logins
 *   node src/seed/grantHr.js --import-users --apply   create them
 *
 * Roles HR_MANAGER and HR_EXECUTIVE (adds, never removes). Leave types CL 8,
 * SL 8, EL 15 (carry forward 30), LOP — only if none exist; change them in
 * HR › Settings. --import-users makes one employee per active ERP login that
 * has a plant and no employee yet (code, department, plant, login linked);
 * joining date = the login's creation date until HR corrects it.
 */
const args = process.argv.slice(2);
async function main() {
  await connectDb();
  const { Role, User, Employee, LeaveType } = mongoose.models;
  for (const [code, label] of [['HR_MANAGER', 'HR manager'], ['HR_EXECUTIVE', 'HR executive']]) {
    const r = await Role.updateOne({ code }, { $setOnInsert: { code, name: label, isSystem: true }, $addToSet: { permissions: { $each: ROLE_TEMPLATES[code] } } }, { upsert: true });
    console.log(`  ✔ role ${code} ${r.upsertedCount ? 'created' : 'updated'}`);
  }
  if (!(await LeaveType.countDocuments())) { await LeaveType.insertMany(DEFAULT_LEAVE_TYPES); console.log('  ✔ leave types CL, SL, EL, LOP created'); }
  else console.log('  · leave types already set');

  if (args.includes('--import-users')) {
    const linked = new Set((await Employee.find({ user: { $ne: null } }).select('user').setOptions({ skipPlantScope: true }).lean()).map((e) => String(e.user)));
    const users = await User.find({}).select('name email phone employeeCode department plants createdAt').lean();
    const todo = users.filter((u) => !linked.has(String(u._id)) && u.plants?.length);
    const noPlant = users.filter((u) => !linked.has(String(u._id)) && !u.plants?.length);
    console.log(`\n  ${todo.length} login(s) to become employees${noPlant.length ? ` · ${noPlant.length} skipped (no plant): ${noPlant.slice(0, 10).map((u) => u.email).join(', ')}` : ''}`);
    let made = 0;
    for (const u of todo) {
      const plant = await mongoose.models.Plant.findById(u.plants[0]).select('code').lean();
      if (!plant) continue;
      const res = await mongoose.connection.db.collection('hr_counters').findOneAndUpdate({ _id: `emp:${plant._id}` }, { $inc: { seq: args.includes('--apply') ? 1 : 0 } }, { upsert: true, returnDocument: 'after' });
      const code = u.employeeCode?.toUpperCase() || `${plant.code}-${String((res?.value?.seq ?? res?.seq ?? 0) || 1).padStart(4, '0')}`;
      console.log(`    ${code.padEnd(16)} ${u.name} <${u.email}>`);
      if (!args.includes('--apply')) continue;
      if (await Employee.exists({ code }).setOptions({ skipPlantScope: true })) { console.log(`      ! ${code} exists — skipped`); continue; }
      await Employee.create({ code, name: u.name, email: u.email, phone: u.phone, department: u.department, plant: plant._id, user: u._id, dateOfJoining: u.createdAt || new Date(`${istDay()}T00:00:00Z`), status: 'ACTIVE' });
      made += 1;
    }
    console.log(args.includes('--apply') ? `\n  ✔ ${made} employee(s) created and linked to their logins.` : '\n  Preview only — add --apply to create them.');
  }
  console.log('\n  Next: Setup › Users — give HR staff the "HR manager" / "HR executive" role. They land on the HR workspace when they sign in.\n');
}
main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
