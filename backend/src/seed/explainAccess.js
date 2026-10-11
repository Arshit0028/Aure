import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';
import '../models/hr.js';
import { plantContext, invalidatePlantScope, MODES } from '../tenancy/plantScope.js';
import { withoutDivisionScope, loadAccess, userDivisions, PARENTS } from '../tenancy/divisionScope.js';
import { withoutOwnerScope, OWNED } from '../tenancy/ownerScope.js';
import { loadUserWithPermissions } from '../middleware/auth.js';

/**
 * Why can (or can't) this person see this record? Read-only.
 *
 *   node src/seed/explainAccess.js lal@nemr.in
 *   node src/seed/explainAccess.js lal@nemr.in GE/2026/00001
 *   node src/seed/explainAccess.js lal@nemr.in GE/2026/00001 --plant NEMR001   as if that working plant were picked
 *
 * Walks the four layers every API request goes through — permission, plant,
 * division, ownership — for the person, then asks the database for the record
 * AS that person (same request context the API builds), so the answer is what
 * the screen would get, not a guess from configuration.
 */
const [email, number] = process.argv.slice(2).filter((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--plant');
const arg = (k) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : null; };
if (!email) { console.error('Usage: node src/seed/explainAccess.js <email> [<document number>] [--plant CODE]'); process.exit(1); }
const S = (v) => String(v?._id || v || '');
const ALL = () => String(process.env.VISIBILITY_ALL_ROLES || 'ADMIN,MANAGEMENT').split(',').map((r) => r.trim().toUpperCase());

const asUser = (user, headers, fn) => new Promise((resolve, reject) => {
  plantContext({ user, headers }, {}, () => { fn().then(resolve, reject); });
});

async function main() {
  await connectDb();
  const db = mongoose.connection.db;
  const raw = await db.collection('users').findOne({ email: email.toLowerCase() });
  if (!raw) throw new Error(`No login ${email}.`);
  const user = await loadUserWithPermissions(raw._id);
  const plants = await db.collection('plants').find({}).project({ code: 1, name: 1 }).toArray();
  const code = (id) => plants.find((p) => S(p._id) === S(id))?.code || S(id);
  const out = (s = '') => console.log(s);
  out(`\n${raw.name || ''} <${raw.email}> — ${raw.isActive === false ? '✘ INACTIVE (cannot sign in)' : 'active'}`);
  if (!user) { out(''); return; }

  /* 1 permission */
  const perms = [...user.permissionSet];
  const areas = [...new Set(perms.map((p) => p.split('.')[0]))].sort();
  out(`  Roles        ${user.roleCodes.join(', ') || '✘ none'}`);
  out(`  Can use      ${areas.join(', ') || '✘ nothing'}`);

  /* 2 plant */
  const policy = (await loadAccess()).policy || {};
  const strict = process.env.PLANT_SCOPE_STRICT === 'true' || Boolean(policy.plantStrict);
  const acc = await db.collection('user_plant_access').findOne({ user: raw._id });
  const unrestrictedRole = user.permissionSet.has('admin.update') || user.roleCodes.some((r) => ALL().includes(r));
  const plantLine = acc?.allPlants ? 'all plants'
    : acc?.plants?.length ? acc.plants.map(code).join(', ')
      : unrestrictedRole ? 'none assigned — sees every plant (administrator / management)'
        : strict ? '✘ NONE — strict plant isolation is ON, so every plant-owned record is hidden from them'
          : 'none assigned — sees every plant until strict isolation is switched on';
  out(`  Plants       ${plantLine}`);

  /* 3 division */
  const div = await userDivisions(user);
  const divLine = !policy.divisionEnforced ? 'not enforced'
    : unrestrictedRole || div.all ? 'enforced · all divisions'
      : `enforced · ${[...div.own, ...div.granted].join(', ') || '✘ none — hides every Transformer / Medical document (the gate desk and HR attendance ignore division)'}`;
  out(`  Division     ${divLine}`);

  const selCode = arg('--plant');
  const sel = selCode ? plants.find((p) => p.code === selCode.toUpperCase()) : null;
  if (selCode && !sel) throw new Error(`No plant ${selCode}.`);
  const headers = sel ? { 'x-plant': S(sel._id) } : {};
  if (sel) out(`  Working in   ${sel.code} (as if picked in the plant switcher)`);

  if (!number) { out(''); return; }

  /* The record, wherever it lives. */
  let hit = null;
  for (const [name, model] of Object.entries(mongoose.models)) {
    if (!model.schema.path('number')) continue;
    const d = await model.collection.findOne({ number }, { projection: { number: 1, plant: 1, division: 1, owner: 1, createdBy: 1, warehouse: 1 } });
    if (d) { hit = { name, model, d }; break; }
  }
  if (!hit) { out(`\n  ${number}: no document has this number.\n`); return; }
  const { name, model, d } = hit;
  out(`\n  ${number} is a ${name} · plant ${d.plant ? code(d.plant) : '— (none)'}${PARENTS[name] ? ` · division ${d.division || '— (none)'}` : ''}${OWNED[name] ? ` · owner ${S(d.owner || d.createdBy) === S(raw._id) ? 'them' : 'someone else'}` : ''}`);
  out(`    scoped by    plant (${MODES.get(name) || '?'})${PARENTS[name] ? ' · division' : ''}${OWNED[name] ? ' · ownership' : ''}`);

  invalidatePlantScope(raw._id);
  const seen = await asUser(user, headers, () => model.findById(d._id).select('_id').lean()).catch((e) => ({ error: e.message }));
  const viaDesk = ['GateEntry', 'GatePass'].includes(name)
    ? await asUser(user, headers, () => withoutOwnerScope(() => withoutDivisionScope(() => model.findById(d._id).select('_id').lean()))).catch(() => null)
    : undefined;
  const plantOnly = await asUser(user, headers, () => withoutOwnerScope(() => withoutDivisionScope(() => model.findById(d._id).select('_id').lean()))).catch(() => null);
  out(`    on ERP screens  ${seen?._id ? '✔ visible' : `✘ hidden${seen?.error ? ` (${seen.error})` : ''}`}`);
  if (viaDesk !== undefined) out(`    on the gate desk ${viaDesk?._id ? '✔ visible' : '✘ hidden'}`);
  if (!seen?._id) {
    const label = viaDesk?._id ? 'why (ERP screens)' : 'why           ';
    if (!plantOnly?._id) out(`    why            plant: ${d.plant ? `${code(d.plant)} is not one of their plants` : 'the record has no plant (run src/seed/backfillPlant.js)'}`);
    else if (PARENTS[name] && policy.divisionEnforced) out(`    ${label} division: ${d.division || 'none'} is not one of theirs${viaDesk?._id ? ' — the gate desk shows it, which is what a guard uses' : ''}`);
    else if (OWNED[name]) out('    why            ownership: their role sees only their own records here (Setup › Record visibility)');
  }
  if (!plantOnly?._id && d.plant && !unrestrictedRole && !acc?.allPlants) {
    const desk = user.permissionSet.has('gate.read') && !user.permissionSet.has('inventory.read') ? 'gate' : user.permissionSet.has('hr.read') ? 'hr' : null;
    out(`\n  If they should see ${code(d.plant)}'s records: give them ${code(d.plant)} on Setup › Access${desk ? `, or:\n       node src/seed/setupPlantDesks.js --person ${raw.email} --desk ${desk} --plant ${code(d.plant)} --apply` : ''}`);
  }
  out('');
}

main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
