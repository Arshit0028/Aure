import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // registers the plugin before models compile, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';
import { UserPlantAccess } from '../models/userPlantAccess.js';
import { plantContext, scopedModels, invalidatePlantScope, MODES, STRICT_PARENTS } from '../tenancy/plantScope.js';

/**
 * What one user can actually see, collection by collection.
 *
 *   node src/seed/checkPlantIsolation.js store.plant1@factory.local
 *
 * Runs every count twice — unscoped, then inside a request context signed in
 * as that user, exactly as the API does — so "visible / total" is the real
 * answer, not a guess from configuration. Also reports the data that makes
 * isolation work or fail: warehouses without a plant, rows without a plant or
 * a warehouse (invisible to restricted users), and collections that are
 * shared because they carry neither.
 */

const email = process.argv[2];
if (!email) {
  console.error('Usage: node src/seed/checkPlantIsolation.js <user email>');
  process.exit(1);
}

const asUser = (user, fn) => new Promise((resolve, reject) => {
  plantContext({ user }, {}, () => { fn().then(resolve, reject); });
});

async function main() {
  await connectDb();
  const User = mongoose.model('User');
  const user = await User.findOne({ email }).select('name email').lean();
  if (!user) throw new Error(`No user ${email}.`);

  const plants = await mongoose.model('Plant').find().select('code name').lean();
  const code = (id) => plants.find((p) => String(p._id) === String(id))?.code || String(id);
  const access = await UserPlantAccess.findOne({ user: user._id }).lean();

  console.log(`\n${user.name} <${user.email}>`);
  console.log(`  plant access: ${!access ? 'NOT ASSIGNED (sees everything unless PLANT_SCOPE_STRICT=true)'
    : access.allPlants ? 'ALL plants (unrestricted)' : access.plants.map(code).join(', ')}`);
  console.log(`  PLANT_SCOPE_STRICT=${process.env.PLANT_SCOPE_STRICT === 'true'}`);

  /* Warehouses are the bridge for every store collection. */
  const Warehouse = mongoose.models.Warehouse;
  if (!Warehouse?.schema.path('plant')) {
    console.log('\n  ✘ Warehouse has no plant field — store data cannot be separated by plant. Paste models/index.js (Warehouse schema).');
  } else {
    const whs = await Warehouse.find().select('code name type plant').setOptions({ skipPlantScope: true }).lean();
    console.log('\nWarehouses');
    for (const w of whs) console.log(`  ${(w.code || '').padEnd(10)} ${(w.type || '').padEnd(12)} ${w.plant ? code(w.plant) : '✘ NO PLANT — invisible to restricted users'}`);
  }

  const { scoped, missed } = scopedModels();
  if (missed.length) console.log(`\n  ✘ NOT isolated (compiled before the plugin): ${missed.join(', ')}`);

  invalidatePlantScope(user._id);
  console.log(`\n${'Collection'.padEnd(34)}${'scoped by'.padEnd(12)}${'visible / total'.padEnd(18)}unassigned rows`);
  for (const [name, model] of Object.entries(mongoose.models).sort()) {
    const mode = model.schema.$plantScoped;
    if (!mode) continue;
    const paths = model.schema.$plantScopePaths || ['plant'];
    const total = await model.countDocuments({}).setOptions({ skipPlantScope: true });
    const visible = await asUser(user, () => model.countDocuments({}));
    const orphan = await model.countDocuments({ $and: paths.map((p) => ({ $or: [{ [p]: null }, { [p]: { $exists: false } }] })) }).setOptions({ skipPlantScope: true });
    console.log(`  ${name.padEnd(32)}${String(mode).padEnd(12)}${`${visible} / ${total}`.padEnd(18)}${orphan ? `${orphan} ✘` : '0'}`);
  }

  /* Accuracy: records whose plant contradicts their own work order / PO. */
  console.log('\nPlant accuracy (record vs its work order / PO)');
  let mismatches = 0;
  for (const [name, model] of Object.entries(mongoose.models).sort()) {
    if (!['plant', 'added'].includes(MODES.get(name))) continue;
    for (const p of STRICT_PARENTS) {
      const ref = model.schema.path(p)?.options?.ref;
      const Parent = ref && mongoose.models[ref];
      if (!Parent || !Parent.schema.path('plant')) continue;
      const [row] = await model.aggregate([
        { $match: { [p]: { $ne: null }, plant: { $ne: null } } },
        { $lookup: { from: Parent.collection.name, localField: p, foreignField: '_id', as: '__parent', pipeline: [{ $project: { plant: 1 } }] } },
        { $unwind: '$__parent' },
        { $match: { $expr: { $and: [{ $ne: ['$__parent.plant', null] }, { $ne: ['$plant', '$__parent.plant'] }] } } },
        { $count: 'n' },
      ]).option({ skipPlantScope: true });
      if (row?.n) { mismatches += row.n; console.log(`  ✘ ${name}: ${row.n} in a different plant from their ${p}`); }
    }
  }
  if (!mismatches) console.log('  ✔ every record agrees with its work order / PO');

  /* Classification, so nothing is assumed. */
  const by = (m) => [...MODES.entries()].filter(([, v]) => v === m).map(([k]) => k).sort();
  console.log(`\nScoped by plant:         ${by('plant').join(', ') || '—'}`);
  console.log(`Plant field added:       ${by('added').join(', ') || '—'}`);
  console.log(`Scoped via warehouse:    ${by('warehouse').join(', ') || '—'}`);
  console.log(`Shared (masters/system): ${by('shared').join(', ') || '—'}`);
  console.log('  Something plant-specific under Shared? Set PLANT_SCOPED_MODELS=Name in .env.');
  console.log('  Something company-wide under scoped? Set PLANT_SHARED_MODELS=Name in .env.\n');
}

main()
  .catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
