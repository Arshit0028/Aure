import mongoose from 'mongoose';
import '../tenancy/plantScope.js';
import { connectDb } from '../config/db.js';
import '../models/index.js';

/**
 * Puts each warehouse in its plant — the link every store record is scoped by.
 *
 *   node src/seed/assignWarehousePlant.js                         list warehouses and their plant
 *   node src/seed/assignWarehousePlant.js RM01=PLANT1 FG02=NILS002   dry run
 *   node src/seed/assignWarehousePlant.js RM01=PLANT1 FG02=NILS002 --apply
 *
 * Explicit per warehouse on purpose: a blanket "all unassigned → plant 1"
 * would silently hand Plant 2's stock to Plant 1's storekeeper.
 * Moving a warehouse that already has a plant needs --move as well, because it
 * moves that warehouse's whole stock history with it.
 */

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const MOVE = args.includes('--move');
const pairs = args.filter((a) => a.includes('=')).map((a) => a.split('='));

async function main() {
  await connectDb();
  const Warehouse = mongoose.model('Warehouse');
  if (!Warehouse.schema.path('plant')) throw new Error('Warehouse has no plant field in this install.');
  const plants = await mongoose.model('Plant').find().select('code name').lean();
  const pcode = (id) => plants.find((p) => String(p._id) === String(id))?.code;
  const whs = await Warehouse.find().select('code name type plant').setOptions({ skipPlantScope: true }).sort({ code: 1 }).lean();

  console.log('\nWarehouses');
  for (const w of whs) console.log(`  ${(w.code || '').padEnd(10)} ${(w.type || '').padEnd(12)} ${(w.name || '').padEnd(30)} ${pcode(w.plant) || '— none'}`);
  console.log(`\nPlants: ${plants.map((p) => `${p.code} (${p.name})`).join(', ')}`);
  if (!pairs.length) { console.log('\nAssign with: node src/seed/assignWarehousePlant.js <WAREHOUSE>=<PLANT> ... [--apply]\n'); return; }

  console.log(`\n${APPLY ? 'Applying' : 'Dry run'}:`);
  let refused = 0;
  for (const [wc, pc] of pairs) {
    const w = whs.find((x) => x.code === wc);
    const p = plants.find((x) => x.code === pc);
    if (!w) { console.log(`  ✘ ${wc}: no such warehouse`); refused += 1; continue; }
    if (!p) { console.log(`  ✘ ${wc}: no such plant ${pc}`); refused += 1; continue; }
    if (w.plant && String(w.plant) === String(p._id)) { console.log(`  = ${wc} already in ${pc}`); continue; }
    if (w.plant && !MOVE) { console.log(`  ✘ ${wc} is in ${pcode(w.plant)}; add --move to move it (its stock history moves too)`); refused += 1; continue; }
    if (APPLY) await Warehouse.updateOne({ _id: w._id }, { $set: { plant: p._id } }).setOptions({ skipPlantScope: true });
    console.log(`  ✔ ${wc} → ${pc}${w.plant ? ` (from ${pcode(w.plant)})` : ''}`);
  }
  console.log(APPLY ? '\nDone. Restart the backend so cached scopes refresh.\n' : '\nDry run — add --apply.\n');
  if (refused) process.exitCode = 1;
}

main()
  .catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
