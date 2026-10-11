import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { invalidatePlantScope } from '../tenancy/plantScope.js';
import { connectDb } from '../config/db.js';
import '../models/index.js';
import { UserPlantAccess } from '../models/userPlantAccess.js';

/**
 * One plant-access collection, the one the runtime reads.
 *
 * The plant layer (tenancy/plantScope.js) reads `user_plant_access` — the
 * UserPlantAccess model's own collection. setupPlants.js --assign wrote to a
 * hand-typed `userplantaccesses` instead, and the Plant setup panel's strict-mode
 * pre-flight read from it. Because that collection started empty, the pre-flight
 * listed EVERY non-admin as "unassigned", so `--assign NEMR001 --unassigned`
 * gave NEMR001 to all of them at once — NILS002 staff included — in the stray
 * collection, and stamped it on their user record (users.plants, a display copy).
 * The runtime never read either, so nobody actually saw another plant's data.
 *
 *   node src/seed/migratePlantAccess.js                          plan (writes nothing)
 *   node src/seed/migratePlantAccess.js --retire-only --apply    RECOMMENDED when the stray rows came from that
 *                                                                blanket run: no access changes; the stray
 *                                                                collection is renamed <name>_retired_<date>, and
 *                                                                users.plants is corrected to what the runtime grants
 *   node src/seed/migratePlantAccess.js --apply                  merge the stray rows into the runtime, then retire
 *   node src/seed/migratePlantAccess.js --apply --only a@x,b@y   merge only these people's rows, then retire
 *
 * Merge rule — never widens access beyond what the stray row says:
 *   no runtime row        → created from the stray row (its plants, its default plant)
 *   runtime has plants    → the stray row's missing plants are ADDED
 *   runtime is all-plants → nothing to add
 *   stray says all-plants → not applied automatically; listed for a decision
 * Plants that no longer exist and users that no longer exist / are inactive are skipped and listed.
 * The retired collection is kept, not dropped.
 */
const APPLY = process.argv.includes('--apply');
const RETIRE_ONLY = process.argv.includes('--retire-only');
const arg = (k) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : null; };
const ONLY = new Set(String(arg('--only') || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean));
const S = (v) => String(v?._id || v || '');
const today = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');

/** Pure: what to do with each stray row. Tested. */
export function planMerge({ stray, runtime, plantIds, users }) {
  const runtimeBy = new Map(runtime.map((r) => [S(r.user), r]));
  const userBy = new Map(users.map((u) => [S(u._id), u]));
  const live = new Set(plantIds.map(S));
  const out = { create: [], add: [], same: [], decide: [], skip: [] };
  for (const s of stray) {
    const u = userBy.get(S(s.user));
    if (!u) { out.skip.push({ user: S(s.user), why: 'user no longer exists' }); continue; }
    if (u.isActive === false) { out.skip.push({ user: S(s.user), email: u.email, why: 'user is inactive' }); continue; }
    const plants = [...new Set((s.plants || []).map(S))].filter((p) => live.has(p));
    const gone = (s.plants || []).map(S).filter((p) => !live.has(p));
    const r = runtimeBy.get(S(s.user));
    if (s.allPlants && !r?.allPlants) { out.decide.push({ user: S(s.user), email: u.email, why: 'the stray row grants ALL plants; the runtime does not — decide on Setup › Access' }); continue; }
    if (!r) {
      if (!plants.length) { out.skip.push({ user: S(s.user), email: u.email, why: `no existing plant in the stray row${gone.length ? ` (${gone.length} deleted plant(s))` : ''}` }); continue; }
      const def = plants.includes(S(s.defaultPlant)) ? S(s.defaultPlant) : plants[0];
      out.create.push({ user: S(s.user), email: u.email, plants, defaultPlant: def });
      continue;
    }
    if (r.allPlants) { out.same.push({ user: S(s.user), email: u.email, why: 'already all plants' }); continue; }
    const have = new Set((r.plants || []).map(S));
    const missing = plants.filter((p) => !have.has(p));
    if (!missing.length) { out.same.push({ user: S(s.user), email: u.email, why: 'runtime already has these plants' }); continue; }
    out.add.push({ user: S(s.user), email: u.email, plants: missing, setDefault: r.defaultPlant ? null : missing[0] });
  }
  return out;
}

/**
 * Pure: user records whose display copy of their plants (users.plants) disagrees with
 * what the runtime grants. Only restricted users — an all-plants user's copy is not read.
 * Tested.
 */
export function planMirror({ userIds, runtime, users }) {
  const runtimeBy = new Map(runtime.map((r) => [S(r.user), r]));
  const userBy = new Map(users.map((u) => [S(u._id), u]));
  const key = (xs) => [...new Set((xs || []).map(S))].sort().join(',');
  const out = [];
  for (const id of new Set(userIds.map(S))) {
    const u = userBy.get(id); const r = runtimeBy.get(id);
    if (!u || !r || r.allPlants) continue;
    if (key(u.plants) !== key(r.plants)) out.push({ user: id, email: u.email, from: (u.plants || []).map(S), to: (r.plants || []).map(S) });
  }
  return out;
}

async function main() {
  await connectDb();
  const db = mongoose.connection.db;
  const runtimeName = UserPlantAccess.collection.collectionName;
  const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name);
  const strayNames = names.filter((n) => n !== runtimeName && /^user_?plant_?access(es)?$/i.test(n));
  const mode = RETIRE_ONLY ? 'retire only — no access changes' : ONLY.size ? `merge only ${[...ONLY].join(', ')}` : 'merge';
  console.log(`\nPlant access — ${mode}${APPLY ? '' : ' (PLAN — add --apply to write)'}\n`);
  console.log(`  The runtime reads "${runtimeName}" (${await db.collection(runtimeName).countDocuments()} row(s)).`);
  if (!strayNames.length) console.log('  ✔ No stray plant-access collection. Nothing to merge.');

  const plants = await db.collection('plants').find({}).project({ code: 1 }).toArray();
  const codeOf = new Map(plants.map((p) => [S(p._id), p.code]));
  const codes = (ids) => ids.map((p) => codeOf.get(S(p)) || '?').join(', ') || '—';
  const users = await db.collection('users').find({}).project({ email: 1, isActive: 1, plants: 1 }).toArray();

  /* Where the stray rows came from — the blanket run leaves one audit event. */
  const runs = !strayNames.length ? [] : await db.collection('auditevents').find({ message: /^setupPlants\.js: / }).project({ message: 1, createdAt: 1 }).sort({ createdAt: 1 }).toArray();
  for (const r of runs) {
    const who = String(r.message).split(' assigned to ')[1] || '';
    const plant = String(r.message).split(' assigned to ')[0].replace('setupPlants.js: ', '');
    console.log(`  Source: setupPlants.js --assign ${plant} on ${new Date(r.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} gave ${plant} to ${who.split(',').filter(Boolean).length} people in one run`);
  }

  for (const name of strayNames) {
    const stray = await db.collection(name).find({}).toArray();
    const runtime = await db.collection(runtimeName).find({ user: { $in: stray.map((s) => s.user) } }).toArray();
    const plan = planMerge({ stray, runtime, plantIds: plants.map((p) => p._id), users });
    const picked = (x) => !ONLY.size || ONLY.has(String(x.email || '').toLowerCase());
    console.log(`\n  Stray "${name}": ${stray.length} row(s)`);
    for (const c of plan.create) console.log(`    + ${c.email}: no runtime access → create with ${codes(c.plants)} (home ${codeOf.get(c.defaultPlant)})${RETIRE_ONLY || !picked(c) ? '   [not applied]' : ''}`);
    for (const a of plan.add) console.log(`    + ${a.email}: WIDEN — add ${codes(a.plants)}${RETIRE_ONLY || !picked(a) ? '   [not applied]' : ''}`);
    for (const x of plan.same) console.log(`    = ${x.email}: ${x.why}`);
    for (const d of plan.decide) console.log(`    ? ${d.email}: ${d.why}`);
    for (const k of plan.skip) console.log(`    - ${k.email || k.user}: skipped — ${k.why}`);
    if (!RETIRE_ONLY && (plan.add.length || plan.create.length)) {
      console.log(`\n  ! ${plan.add.length + plan.create.length} row(s) marked + give people plants they cannot see today.`);
      console.log('    If those came from the blanket run above, they were never decided by anyone: use --retire-only.');
      console.log('    If some are real, merge just those with --only email,email and grant the rest on Setup › Access.');
    }

    const toCreate = RETIRE_ONLY ? [] : plan.create.filter(picked);
    const toAdd = RETIRE_ONLY ? [] : plan.add.filter(picked);
    /* The display copy on the user record, for everyone the old --assign wrote to. Computed after the merge. */
    const after = (rows) => rows.map((r) => {
      const a = toAdd.find((x) => x.user === S(r.user));
      return a ? { ...r, plants: [...(r.plants || []), ...a.plants] } : r;
    }).concat(toCreate.map((c) => ({ user: c.user, plants: c.plants, allPlants: false })));
    const mirror = planMirror({ userIds: stray.map((s) => s.user), runtime: after(runtime), users });
    for (const m of mirror) console.log(`    ~ ${m.email}: user record lists ${codes(m.from)} → corrected to ${codes(m.to)} (display copy only; access unchanged)`);
    if (!APPLY) continue;

    for (const c of toCreate) {
      await UserPlantAccess.create({ user: c.user, allPlants: false, plants: c.plants, defaultPlant: c.defaultPlant, reason: `migrated from ${name}` });
      invalidatePlantScope(c.user);
    }
    for (const a of toAdd) {
      const acc = await UserPlantAccess.findOne({ user: a.user });
      a.plants.forEach((p) => { if (!acc.plants.some((x) => S(x) === p)) acc.plants.push(p); });
      if (!acc.defaultPlant && a.setDefault) acc.defaultPlant = a.setDefault;
      acc.version = (acc.version || 1) + 1;
      acc.reason = `merged from ${name}`;
      await acc.save();
      invalidatePlantScope(a.user);
    }
    for (const m of mirror) {
      await db.collection('users').updateOne({ _id: new mongoose.Types.ObjectId(m.user) }, { $set: { plants: m.to.map((p) => new mongoose.Types.ObjectId(p)) } });
    }
    const retired = `${name}_retired_${today()}`;
    await db.collection(name).rename(retired);
    await db.collection('auditevents').insertOne({
      action: 'UPDATE', module: 'security', entityType: 'UserPlantAccess', entityNumber: runtimeName, actorName: 'migratePlantAccess.js',
      message: `${RETIRE_ONLY ? 'Retired' : 'Merged'} "${name}" (never read by the runtime): ${toCreate.length} created, ${toAdd.length} widened, ${plan.add.length + plan.create.length - toCreate.length - toAdd.length} not applied, ${plan.decide.length} left for a decision, ${mirror.length} user record(s) corrected to their runtime plants; renamed to "${retired}"`,
      createdAt: new Date(), updatedAt: new Date(),
    });
    console.log(`\n  ✔ Done: ${toCreate.length} created, ${toAdd.length} widened, ${mirror.length} user record(s) corrected. "${name}" renamed to "${retired}" — drop it once you are satisfied: db.${retired}.drop()`);
  }

  /* Who sees nothing right now, if strict is on. */
  const policy = await db.collection('accesspolicy').findOne({ _id: 'policy' });
  const strict = process.env.PLANT_SCOPE_STRICT === 'true' || Boolean(policy?.plantStrict);
  const roles = new Map((await db.collection('roles').find({}).project({ code: 1 }).toArray()).map((r) => [S(r._id), r.code]));
  const everyone = await db.collection('users').find({ isActive: { $ne: false } }).project({ email: 1, roles: 1 }).toArray();
  const assigned = new Set((await db.collection(runtimeName).find({ $or: [{ allPlants: true }, { 'plants.0': { $exists: true } }] }).project({ user: 1 }).toArray()).map((a) => S(a.user)));
  const ALL = String(process.env.VISIBILITY_ALL_ROLES || 'ADMIN,MANAGEMENT').split(',').map((r) => r.trim().toUpperCase());
  const without = everyone.filter((u) => !assigned.has(S(u._id)) && !(u.roles || []).some((r) => ALL.includes(roles.get(S(r)))));
  console.log(`\n  Strict plant isolation is ${strict ? 'ON' : 'OFF'}. Active people with no plant at runtime: ${without.length}${without.length ? ` — ${without.slice(0, 12).map((u) => `${u.email} (${(u.roles || []).map((r) => roles.get(S(r))).filter(Boolean).join('/') || 'no role'})`).join(', ')}` : ''}`);
  if (strict && without.length) console.log('  ✘ With strict on, those people see NO plant data right now. Assign them on Setup › Access, or: node src/seed/setupPlants.js --assign <PLANT> --users <email> --apply');
  console.log('');
}

if (process.argv[1] && process.argv[1].endsWith('migratePlantAccess.js')) {
  main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
}
