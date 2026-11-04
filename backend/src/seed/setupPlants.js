import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';
import { overview, backfillPlants, setStrict } from '../services/plantIsolation.js';
import { invalidateAccess } from '../tenancy/divisionScope.js';
import { invalidatePlantScope } from '../tenancy/plantScope.js';
import { UserPlantAccess } from '../models/userPlantAccess.js';

/**
 * Plant isolation roll-out. Each step reports first; --apply writes.
 *
 *   node src/seed/setupPlants.js                                   report: plants, people, records without a plant
 *   node src/seed/setupPlants.js --assign NEMR001 --unassigned --apply     everyone without a plant → NEMR001
 *   node src/seed/setupPlants.js --assign NILS002 --users a@x.in,b@x.in --apply
 *   node src/seed/setupPlants.js --backfill [--default NEMR001] --apply    records without a plant: from their parent, else the default
 *   node src/seed/setupPlants.js --strict on | off                 strict mode (refuses "on" until ready)
 */
const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const APPLY = has('--apply');
const SYSTEM = { _id: null, name: 'setupPlants.js', permissionSet: new Set(['admin.update']), roleCodes: ['ADMIN'] };

async function main() {
  await connectDb();
  const db = mongoose.connection.db;
  const plantByCode = async (c) => { const p = await db.collection('plants').findOne({ code: String(c || '').toUpperCase() }); if (!p) throw new Error(`No plant with code ${c}.`); return p; };
  if (val('--strict')) {
    const out = await setStrict({ on: val('--strict') === 'on', reason: `setupPlants.js --strict ${val('--strict')}`, actor: SYSTEM }).catch((e) => { console.log(`\n  ✘ ${e.message}\n`); process.exitCode = 1; return null; });
    if (out) console.log(`\n  ✔ Strict plant isolation is ${out.strict ? 'ON' : 'OFF'}.\n`);
    return;
  }
  if (val('--assign')) {
    const p = await plantByCode(val('--assign'));
    const o = await overview();
    const targets = has('--unassigned') ? o.unassigned : await db.collection('users').find({ email: { $in: String(val('--users') || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean) } }).project({ name: 1, email: 1 }).toArray();
    console.log(`\n  ${APPLY ? 'Assigning' : 'Would assign'} ${p.code} to ${targets.length} user(s): ${targets.map((u) => u.email).join(', ') || '—'}`);
    if (APPLY) {
      /* Through the model — the collection the runtime reads (user_plant_access), with its own rules. */
      for (const u of targets) {
        const acc = await UserPlantAccess.findOne({ user: u._id });
        if (acc?.allPlants) continue; // already sees every plant
        if (acc) {
          if (!acc.plants.some((x) => String(x) === String(p._id))) acc.plants.push(p._id);
          if (!acc.defaultPlant) acc.defaultPlant = p._id;
          acc.version = (acc.version || 1) + 1;
          acc.reason = 'setupPlants.js';
          await acc.save();
        } else {
          await UserPlantAccess.create({ user: u._id, allPlants: false, plants: [p._id], defaultPlant: p._id, reason: 'setupPlants.js' });
        }
        await db.collection('users').updateOne({ _id: u._id }, { $addToSet: { plants: p._id } });
        invalidatePlantScope(u._id);
      }
      await db.collection('auditevents').insertOne({ action: 'UPDATE', module: 'security', entityType: 'UserPlantAccess', entityNumber: p.code, message: `setupPlants.js: ${p.code} assigned to ${targets.map((u) => u.email).join(', ')}`, createdAt: new Date(), updatedAt: new Date() });
      invalidateAccess();
    }
    console.log(APPLY ? '  ✔ Done.\n' : '  Add --apply.\n');
    return;
  }
  if (has('--backfill')) {
    const def = val('--default') ? (await plantByCode(val('--default')))._id : null;
    const out = await backfillPlants({ apply: APPLY, defaultPlant: def });
    console.log(`\nRecords without a plant${APPLY ? '' : ' (REPORT — add --apply)'}:`);
    if (!out.length) console.log('  none');
    for (const r of out) console.log(`  ${r.model.padEnd(22)} ${r.missing} → ${r.set} ${APPLY ? 'set' : 'can be set'}${r.unresolved.length ? ` · ${r.unresolvedCount ?? r.unresolved.length} unresolved (${r.unresolved.slice(0, 4).join(', ')}) — add --default <plant>` : ''}`);
    console.log('');
    return;
  }
  const o = await overview();
  console.log('\nPlant isolation\n');
  for (const p of o.plants) console.log(`  ${p.code.padEnd(10)} ${p.name.padEnd(26)} people ${String(p.people.length).padStart(3)} · stores ${p.warehouses} · ${Object.entries(p.records).map(([k, n]) => `${n} ${k}`).join(', ') || 'no records'}`);
  console.log(`\n  Active people with no plant: ${o.unassigned.length}${o.unassigned.length ? ` — ${o.unassigned.slice(0, 10).map((u) => u.email).join(', ')}` : ''}`);
  console.log(`  Records with no plant: ${o.documentsWithoutPlant.reduce((a, d) => a + d.withoutPlant, 0)}${o.documentsWithoutPlant.length ? ` (${o.documentsWithoutPlant.map((d) => `${d.model} ${d.withoutPlant}`).join(', ')})` : ''}`);
  console.log(`  Strict mode is ${o.strict ? 'ON' : 'OFF'}. ${o.ready ? 'Ready: node src/seed/setupPlants.js --strict on' : 'Not ready yet.'}\n`);
}
main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
