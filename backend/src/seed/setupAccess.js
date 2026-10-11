import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';
import '../models/salesCrm.js';
import '../models/costing.js';
import '../models/procurementControl.js';
import { DEFAULT_DIVISIONS, defaultLevel, backfillDivisions, preflight, setPolicy } from '../services/accessControl.js';
import { MODULES } from '../tenancy/ownerScope.js';
import { invalidateAccess } from '../tenancy/divisionScope.js';

/**
 * Roll-out of access control, step by step. Each step reports first; --apply writes.
 *
 *   node src/seed/setupAccess.js                         report: divisions, role levels, people, documents, readiness
 *   node src/seed/setupAccess.js --apply                 create the divisions, write starting role levels (only roles with none),
 *                                                        give documents their division (assign people FIRST — a record
 *                                                        with no parent or product takes its creator's division)
 *   node src/seed/setupAccess.js --apply --default TRANSFORMER   …and whatever still has none takes TRANSFORMER
 *   node src/seed/setupAccess.js --assign TRANSFORMER --unassigned --apply     every active user without a division → TRANSFORMER
 *   node src/seed/setupAccess.js --assign MEDICAL --users a@x.in,b@x.in --apply
 *   node src/seed/setupAccess.js --activate              switch isolation on (refuses until ready)
 *   node src/seed/setupAccess.js --deactivate            emergency off-switch
 */
const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const APPLY = has('--apply');
const SYSTEM = { _id: null, name: 'setupAccess.js', permissionSet: new Set(['admin.update']), roleCodes: ['ADMIN'] };

async function main() {
  await connectDb();
  const db = mongoose.connection.db;
  if (has('--activate') || has('--deactivate')) {
    const out = await setPolicy({ activate: has('--activate'), reason: `setupAccess.js ${has('--activate') ? '--activate' : '--deactivate'}`, actor: SYSTEM }).catch((e) => { console.log(`\n  ✘ ${e.message}\n`); process.exitCode = 1; return null; });
    if (out) console.log(`\n  ✔ Access isolation is ${out.policy.divisionEnforced ? 'ON' : 'OFF'} (ownership default: ${out.policy.ownerDefault === 'OWN' ? 'own records' : 'all records'}).\n`);
    return;
  }
  if (val('--assign')) {
    const div = String(val('--assign')).toUpperCase();
    if (!(await db.collection('divisions').findOne({ code: div }))) throw new Error(`No division ${div}. Run with --apply first to create the divisions.`);
    const filter = has('--unassigned') ? { isActive: { $ne: false }, allDivisions: { $ne: true }, $or: [{ divisions: { $exists: false } }, { divisions: { $size: 0 } }] }
      : { email: { $in: String(val('--users') || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean) } };
    const users = await db.collection('users').find(filter).project({ name: 1, email: 1, divisions: 1 }).toArray();
    console.log(`\n  ${APPLY ? 'Assigning' : 'Would assign'} ${div} to ${users.length} user(s): ${users.map((u) => u.email).join(', ') || '—'}`);
    if (APPLY) {
      for (const u of users) await db.collection('users').updateOne({ _id: u._id }, { $set: { divisions: [...new Set([...(has('--unassigned') ? [] : u.divisions || []), div])], primaryDivision: div } });
      await db.collection('auditevents').insertOne({ action: 'UPDATE', module: 'security', entityType: 'User', entityNumber: div, message: `setupAccess.js: ${div} assigned to ${users.map((u) => u.email).join(', ')}`, createdAt: new Date(), updatedAt: new Date() });
      invalidateAccess();
    }
    console.log(APPLY ? '  ✔ Done.\n' : '  Add --apply.\n');
    return;
  }

  console.log(`\nAccess control roll-out${APPLY ? '' : ' (REPORT — add --apply)'}\n`);
  /* 1. divisions */
  for (const d of DEFAULT_DIVISIONS) {
    const have = await db.collection('divisions').findOne({ code: d.code });
    console.log(`  Division ${d.code.padEnd(12)} ${have ? 'exists' : APPLY ? 'created' : 'to create'} — ${d.note}`);
    if (!have && APPLY) await db.collection('divisions').insertOne({ ...d, active: true, createdAt: new Date() });
  }
  invalidateAccess();
  /* 2. starting levels per role (roles that already have rules are left alone) */
  const roles = await db.collection('roles').find({}).project({ code: 1, permissions: 1 }).sort({ code: 1 }).toArray();
  const rules = await db.collection('visibilityrules').find({}).toArray();
  console.log('\n  Starting record visibility (roles without rules):');
  for (const r of roles) {
    if (/^(ADMIN|MANAGEMENT)$/.test(r.code)) continue;
    const plan = Object.keys(MODULES).map((m) => [m, rules.find((x) => x.role === r.code && x.module === m) ? null : defaultLevel(r.code, r.permissions || [], m)]).filter(([, l]) => l);
    if (!plan.length) continue;
    console.log(`    ${r.code.padEnd(22)} ${plan.map(([m, l]) => `${m}: ${l}`).join(' · ')}`);
    if (APPLY) for (const [m, l] of plan) await db.collection('visibilityrules').updateOne({ role: r.code, module: m }, { $setOnInsert: { level: l, createdAt: new Date(), source: 'setupAccess.js' } }, { upsert: true });
  }
  /* 3. documents */
  console.log('\n  Documents without a division:');
  const def = val('--default') ? String(val('--default')).toUpperCase() : null;
  const docs = await backfillDivisions({ apply: APPLY, defaultDivision: def });
  if (!docs.length) console.log('    none');
  for (const d of docs) {
    console.log(`    ${d.model.padEnd(20)} ${String(d.missing).padStart(4)} → ${d.derived} from parent / product / creator${d.defaulted ? ` + ${d.defaulted} → ${def}` : ''}${APPLY ? ' (written)' : ''}${d.unresolved.length ? ` · ${d.unresolved.length} still open (${d.unresolved.slice(0, 4).join(', ')})` : ''}${d.mixed.length ? ` · ${d.mixed.length} MIXED: ${d.mixed.slice(0, 2).join('; ')}` : ''}`);
  }
  const open = docs.reduce((a, d) => a + d.unresolved.length, 0);
  if (open && !def) console.log(`\n    ${open} record(s) have no parent, no division product and a creator without a division. Add --default TRANSFORMER to give them one.`);
  /* 4. readiness */
  const p = await preflight();
  console.log(`\n  People without a division: ${p.unassigned.length}${p.unassigned.length ? ` — ${p.unassigned.slice(0, 10).map((u) => u.email).join(', ')}` : ''}`);
  console.log(`  Isolation is ${p.policy.divisionEnforced ? 'ON' : 'OFF'}. ${p.ready ? 'Ready to activate: node src/seed/setupAccess.js --activate' : 'Not ready yet: assign divisions (--assign … --apply) and resolve the documents above.'}\n`);
}
main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
