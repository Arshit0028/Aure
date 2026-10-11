import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // must load before models compile, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';
import { MODES, derivePlant, scopedModels } from '../tenancy/plantScope.js';

/**
 * Gives legacy records a plant, in every plant-owned collection.
 *
 * Records created before plant isolation have no plant. Unrestricted users
 * still see them; a restricted user does not. This assigns them using the same
 * derivation live writes use — a row takes the plant of the work order, sales
 * order, purchase order, requisition or warehouse it references (or, for audit
 * and journal lines, of the entity they are about). Only rows with nothing to
 * inherit from get the --plant you name.
 *
 *   node src/seed/backfillPlant.js                          report only
 *   node src/seed/backfillPlant.js --plant PLANT1           dry run
 *   node src/seed/backfillPlant.js --plant PLANT1 --apply   do it
 *   ... --models SalesOrder,PurchaseOrder                    limit to some collections
 *
 * Warehouses are never bulk-assigned (that would hand one plant's stock to the
 * other) — use assignWarehousePlant.js. Store collections are scoped through
 * their warehouse and need no backfill of their own.
 *
 * Order matters: parents are done before children (work orders before
 * inspections, sales orders before invoices) so children can inherit.
 */

const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
const APPLY = args.includes('--apply');
const plantCode = flag('plant');
const only = flag('models')?.split(',').map((s) => s.trim()).filter(Boolean);
const NO_PLANT = { $or: [{ plant: { $exists: false } }, { plant: null }] };
const PARENTS_FIRST = ['SalesOrder', 'Quotation', 'Lead', 'WorkOrder', 'MaterialRequest', 'Rfq', 'RFQ', 'PurchaseOrder', 'Grn', 'GRN',
  'ProductionEntry', 'Inspection', 'Shipment', 'DeliveryChallan', 'SalesInvoice', 'VendorBill', 'JournalEntry'];

async function main() {
  await connectDb();
  const { missed } = scopedModels();
  if (missed.length) console.log(`  ✘ not isolated (compiled before the plugin): ${missed.join(', ')}`);

  let fallback = null;
  if (plantCode) {
    fallback = await mongoose.model('Plant').findOne({ code: { $in: [plantCode, plantCode.toUpperCase()] } }).select('code name').lean();
    if (!fallback) throw new Error(`Plant ${plantCode} not found.`);
  }

  const owned = [...MODES.entries()].filter(([n, m]) => (m === 'plant' || m === 'added') && mongoose.models[n]).map(([n]) => n);
  const targets = owned
    .filter((n) => (only ? only.includes(n) : n !== 'Warehouse'))
    .sort((a, b) => {
      const ia = PARENTS_FIRST.indexOf(a); const ib = PARENTS_FIRST.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
    });

  console.log(`\nRecords without a plant${fallback ? ` — fallback ${fallback.code} (${fallback.name})` : ''}${APPLY ? '' : ' — DRY RUN'}\n`);
  console.log(`  ${'Collection'.padEnd(30)}${'missing'.padStart(8)}${'inherit'.padStart(9)}${'fallback'.padStart(10)}${'left'.padStart(7)}`);

  let leftTotal = 0;
  for (const name of targets) {
    const Model = mongoose.models[name];
    const missing = await Model.countDocuments(NO_PLANT).setOptions({ skipPlantScope: true });
    if (!missing) continue;

    let inherited = 0;
    let fell = 0;
    const cursor = Model.find(NO_PLANT).setOptions({ skipPlantScope: true }).lean().cursor();
    const ops = [];
    for await (const doc of cursor) {
      const p = await derivePlant(name, doc);
      if (p) inherited += 1; else if (fallback) fell += 1; else continue;
      ops.push({ updateOne: { filter: { _id: doc._id }, update: { $set: { plant: p || fallback._id } } } });
      if (APPLY && ops.length >= 500) await Model.bulkWrite(ops.splice(0), { ordered: false });
    }
    if (APPLY && ops.length) await Model.bulkWrite(ops, { ordered: false });
    const left = missing - inherited - fell;
    leftTotal += left;
    console.log(`  ${name.padEnd(30)}${String(missing).padStart(8)}${String(inherited).padStart(9)}${String(fell).padStart(10)}${String(left).padStart(7)}`);
  }

  /* Invoices raised from a work order also carry the plant in their billing block. */
  const inv = mongoose.models.SalesInvoice?.collection;
  if (inv && APPLY) {
    const rows = await inv.find({ plant: { $ne: null }, 'woBilling.plant': { $in: [null] }, 'woBilling.workOrder': { $exists: true } }).project({ plant: 1 }).toArray();
    for (const r of rows) await inv.updateOne({ _id: r._id }, { $set: { 'woBilling.plant': r.plant } });
  }

  if (!fallback && leftTotal) console.log(`\n  ${leftTotal} row(s) have nothing to inherit from — re-run with --plant <CODE> to place them.`);
  console.log(APPLY ? '\n✔ Applied.\n' : '\nDry run. Add --plant <CODE> --apply to assign.\n');
}

main()
  .catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
