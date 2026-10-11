import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';
import '../models/hr.js';
import { nextEmployeeCode } from '../services/hr.js';
import { missingForSubmit, isPlaceholderEmail } from '../services/hrOnboarding.js';

/**
 * Every ERP login on the HR rolls — one person, one employee record.
 *
 *   node src/seed/linkUsersToEmployees.js                      plan (writes nothing)
 *   node src/seed/linkUsersToEmployees.js --apply
 *     --skip-domain factory.local      leave out logins at these domains (shared desks, demo accounts)
 *     --skip a@x.in,b@y.in             leave out these logins
 *     --home NEMR001                   the plant for all-plants logins with no home plant (management, admin)
 *     --no-details                     do NOT ask them for their details at next sign-in
 *
 * For each active login with no employee record:
 *   - an employee record HR keyed in earlier with the same e-mail is LINKED, not duplicated;
 *   - otherwise a new one is made in the login's home plant (Setup › Access), code NEMR001-00xx,
 *     joining date = the day the login was created (HR corrects it), department from the login;
 *   - the employee code becomes their User ID too (they can sign in with it or their e-mail);
 *   - unless --no-details, at their next sign-in they are asked to fill in their own details
 *     (date of birth, phone, address, emergency contact, PAN / UAN / bank), which HR then verifies.
 */
const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const APPLY = has('--apply');
const ASK = !has('--no-details');
const SKIP_DOMAINS = String(val('--skip-domain') || '').toLowerCase().split(',').map((d) => d.trim().replace(/^@/, '')).filter(Boolean);
const SKIP = new Set(String(val('--skip') || '').toLowerCase().split(',').map((e) => e.trim()).filter(Boolean));
const S = (v) => String(v?._id || v || '');

/** Pure: what to do with each login. Tested. */
export function planLinks({ users, employees, access, plants, home = null, skipDomains = [], skip = new Set() }) {
  const linkedUsers = new Set(employees.filter((e) => e.user).map((e) => S(e.user)));
  const byEmail = new Map(employees.filter((e) => !e.user && e.email).map((e) => [String(e.email).toLowerCase(), e]));
  const live = new Set(plants.filter((p) => p.isActive !== false).map((p) => S(p._id)));
  const accessOf = new Map(access.map((a) => [S(a.user), a]));
  const out = { already: [], link: [], create: [], skip: [], decide: [] };
  for (const u of users) {
    const email = String(u.email || '').toLowerCase();
    if (u.isActive === false) continue;
    if (linkedUsers.has(S(u._id))) { out.already.push({ user: u }); continue; }
    if (skip.has(email) || skipDomains.some((d) => email.endsWith(`@${d}`))) { out.skip.push({ user: u, why: 'skipped as asked' }); continue; }
    const match = byEmail.get(email);
    if (match) { out.link.push({ user: u, employee: match }); byEmail.delete(email); continue; }
    const a = accessOf.get(S(u._id));
    const candidate = [a?.defaultPlant, ...(a?.plants || [])].map(S).find((p) => live.has(p)) || (a?.allPlants || !a ? (home && live.has(S(home)) ? S(home) : null) : null);
    if (!candidate) {
      out.decide.push({ user: u, why: a?.allPlants ? 'works in all plants with no home plant — add --home <PLANT>' : 'no plant assigned — give them one on Setup › Access, or add --home <PLANT>' });
      continue;
    }
    out.create.push({ user: u, plant: candidate });
  }
  return out;
}

async function main() {
  await connectDb();
  const db = mongoose.connection.db;
  const { Employee, Plant, UserPlantAccess } = mongoose.models;
  const plants = await Plant.find({}).select('code isActive').lean();
  const code = (id) => plants.find((p) => S(p._id) === S(id))?.code || '?';
  const homeCode = val('--home');
  const home = homeCode ? plants.find((p) => p.code === homeCode.toUpperCase()) : null;
  if (homeCode && !home) throw new Error(`--home ${homeCode}: no such plant.`);
  const users = await db.collection('users').find({}).project({ name: 1, email: 1, isActive: 1, department: 1, createdAt: 1, roles: 1, username: 1 }).toArray();
  const roles = new Map((await db.collection('roles').find({}).project({ code: 1 }).toArray()).map((r) => [S(r._id), r.code]));
  const employees = await Employee.find({}).setOptions({ skipPlantScope: true }).select('code name email user plant onboarding gender dateOfBirth phone address emergencyContact').lean();
  const access = await UserPlantAccess.find({}).lean();
  const plan = planLinks({ users, employees, access, plants, home: home?._id, skipDomains: SKIP_DOMAINS, skip: SKIP });
  const who = (u) => `${u.name} <${isPlaceholderEmail(u.email) ? '(no e-mail)' : u.email}>`;
  const roleList = (u) => (u.roles || []).map((r) => roles.get(S(r))).filter(Boolean).join(', ') || 'no role';

  console.log(`\nLogins on the HR rolls${APPLY ? '' : ' (PLAN — add --apply to write)'}\n`);
  console.log(`  Active logins ${users.filter((u) => u.isActive !== false).length} · already on the rolls ${plan.already.length} · to link ${plan.link.length} · to add ${plan.create.length} · need a decision ${plan.decide.length} · skipped ${plan.skip.length}\n`);
  for (const x of plan.link) console.log(`  ~ ${who(x.user).padEnd(52)} link to existing employee ${x.employee.code} (same e-mail)`);
  for (const x of plan.create) console.log(`  + ${who(x.user).padEnd(52)} ${roleList(x.user).padEnd(26)} → ${code(x.plant)}`);
  for (const x of plan.decide) console.log(`  ? ${who(x.user).padEnd(52)} ${roleList(x.user).padEnd(26)} ${x.why}`);
  for (const x of plan.skip) console.log(`  - ${who(x.user).padEnd(52)} ${x.why}`);
  const demo = plan.create.filter((x) => /@factory\.local$/i.test(x.user.email || ''));
  if (demo.length && !SKIP_DOMAINS.length) console.log(`\n  ! ${demo.length} of them are @factory.local (seeded desk / demo logins). If those are not real people, add --skip-domain factory.local`);
  if (ASK) console.log('\n  At their next sign-in, everyone added or linked is asked for their own details; HR verifies them.');
  if (!APPLY) { console.log('\n  Add --apply.\n'); return; }

  let made = 0; let linked = 0;
  for (const x of plan.link) {
    const asked = ASK && missingForSubmit(x.employee).length ? { 'onboarding.status': 'DETAILS_PENDING', 'onboarding.invitedAt': new Date() } : {};
    await Employee.updateOne({ _id: x.employee._id, user: { $in: [null, undefined] } }, { $set: { user: x.user._id, ...asked } }).setOptions({ skipPlantScope: true });
    await db.collection('users').updateOne({ _id: x.user._id }, { $set: { employeeCode: x.employee.code, ...(x.user.username ? {} : { username: x.employee.code.toLowerCase() }) } });
    linked += 1;
  }
  for (const x of plan.create) {
    const empCode = await nextEmployeeCode(x.plant);
    await Employee.create({
      code: empCode, name: x.user.name, plant: x.plant, department: x.user.department || undefined,
      email: isPlaceholderEmail(x.user.email) ? undefined : x.user.email, dateOfJoining: x.user.createdAt || new Date(),
      user: x.user._id, status: 'ACTIVE', ...(ASK ? { onboarding: { status: 'DETAILS_PENDING', invitedAt: new Date() } } : {}),
    });
    await db.collection('users').updateOne({ _id: x.user._id }, { $set: { employeeCode: empCode, ...(x.user.username ? {} : { username: empCode.toLowerCase() }) } });
    made += 1;
  }
  await db.collection('users').createIndex({ username: 1 }, { unique: true, name: 'uniq_username', partialFilterExpression: { username: { $type: 'string' } } }).catch((e) => console.log(`  ! User ID index: ${e.message}`));
  await db.collection('auditevents').insertOne({
    action: 'CREATE', module: 'hr', entityType: 'Employee', entityNumber: 'logins → rolls', actorName: 'linkUsersToEmployees.js',
    message: `${made} employee record(s) created and ${linked} linked for existing logins${ASK ? '; details requested at next sign-in' : ''}`, createdAt: new Date(), updatedAt: new Date(),
  });
  console.log(`\n  ✔ ${made} added, ${linked} linked. Their employee code is now also their User ID.\n`);
}

if (process.argv[1] && process.argv[1].endsWith('linkUsersToEmployees.js')) {
  main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
}
