/**
 * Work-order material against the BOM, explained — read only, changes nothing.
 *
 *   npm run check:wo-requirements
 *
 * For every open work order (not completed, closed or cancelled) with a BOM:
 * every component's required quantity worked out again from the BOM revision
 * the work order is locked to and its quantity (services/bomRequirement.js),
 * and compared with what the work order holds. The same check runs when a
 * work order is moved to production, and refuses it while anything differs —
 * so this lists, ahead of time, which work orders would be held and why.
 *
 * Fix one by "Recalculate from BOM" on the work order (while nothing is
 * issued; logged), or by an approved change for that order.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import '../tenancy/plantScope.js';
import { connectDb } from '../config/db.js';
import '../models/index.js';
import { reconcileWorkOrder } from '../services/woMaterialPlan.js';

await connectDb();
const wos = await mongoose.model('WorkOrder').find({
  status: { $nin: ['COMPLETED', 'CLOSED', 'CANCELLED'] },
  productionStage: { $nin: ['COMPLETED', 'INSPECTION', 'QC_PASSED', 'INVOICING', 'CLOSED', 'CANCELLED'] },
  bom: { $ne: null },
}).select('number productionStage').sort({ number: 1 }).lean();

let held = 0;
let legacy = 0;
for (const w of wos) {
  const r = await reconcileWorkOrder(w._id);
  const old = r.lines.filter((l) => l.status === 'LEGACY_ROUNDING').length;
  if (old) legacy += 1;
  if (r.ok) {
    console.log(`   ok   ${w.number.padEnd(18)} ${String(w.productionStage).padEnd(18)} BOM v${r.bom?.version}${r.bom?.superseded ? ' (locked, superseded)' : ''}${old ? ` · ${old} line(s) on the old 2-decimal rounding` : ''}`);
  } else {
    held += 1;
    console.log(` ⚠ held ${w.number.padEnd(18)} ${String(w.productionStage).padEnd(18)}`);
    for (const b of r.blockers) console.log(`        ${b}`);
  }
}
console.log(`\n${wos.length} open work order(s) with a BOM · ${held} would be held at "Move to production" · ${legacy} raised under the old rounding (accepted as raised).`);
console.log('Nothing was changed.\n');
await mongoose.disconnect();
