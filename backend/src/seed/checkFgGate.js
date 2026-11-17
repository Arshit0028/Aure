/**
 * Why is nothing reaching the finished-goods store? — read only, changes nothing.
 *
 *   npm run check:fg-gate
 *
 * The finished-goods receipt on quality release needs one thing: a warehouse of type FG in the
 * plant to receive into. A warehouse of type QUARANTINE is where output waits for inspection; it
 * is recommended but not required. This prints, per plant, whether those exist and are active, and
 * then lists every work order that quality has accepted but whose output has not fully reached the
 * store — with the exact reason for each, which is what to fix. It is the first thing to run when
 * "quality approved but the goods are not in FG".
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import '../tenancy/plantScope.js';
import { connectDb } from '../config/db.js';
import '../models/index.js';
import fgAuto from '../services/fgAutoRelease.js';

await connectDb();
const Warehouse = mongoose.model('Warehouse');
const Plant = mongoose.model('Plant');
const WorkOrder = mongoose.model('WorkOrder');

const plants = await Plant.find({}).select('name code').lean();
console.log('\n=== Finished-goods gate, per plant ===\n');
for (const p of plants.length ? plants : [{ _id: null, name: 'All', code: '' }]) {
  const filter = p._id ? { plant: p._id, isActive: true } : { isActive: true };
  const fg = await Warehouse.findOne({ ...filter, type: 'FG' }).lean();
  const quar = await Warehouse.findOne({ ...filter, type: 'QUARANTINE' }).lean();
  const wip = await Warehouse.findOne({ ...filter, type: 'WIP' }).lean();
  const mark = (w, kind) => (w ? `✓ ${w.code}` : `✗ none  <-- ${kind}`);
  console.log(`${p.name} (${p.code || '—'})`);
  console.log(`   FG store      : ${mark(fg, 'REQUIRED — create a warehouse of type FG, nothing can be received without it')}`);
  console.log(`   Quarantine    : ${quar ? `✓ ${quar.code}` : 'none  (optional — output then posts to WIP/target and moves to FG on release)'}`);
  console.log(`   Work-in-prog. : ${wip ? `✓ ${wip.code}` : 'none  (optional)'}`);
  console.log('');
}

/* Work orders quality has accepted that have not fully reached FG. */
const candidates = await WorkOrder.find({
  $expr: { $gt: [{ $ifNull: ['$producedQty', 0] }, { $ifNull: ['$releasedToFgQty', 0] }] },
  productionStage: { $in: ['INSPECTION', 'QC_PASSED', 'INVOICING', 'DISPATCHED'] },
}).select('_id number').limit(200).lean();

console.log('=== Work orders with output not fully in finished goods ===\n');
let stuck = 0;
for (const wo of candidates) {
  const st = await fgAuto.fgReceiptStatus(wo._id).catch((e) => ({ error: e.message }));
  if (st.error) { console.log(`   ${wo.number}: could not read — ${st.error}`); continue; }
  if (st.toReceive > 0) {
    stuck += 1;
    console.log(`   ${wo.number}: ${st.status}`);
    console.log(`      built ${st.built}, accepted ${st.accepted}, released ${st.released}, to receive ${st.toReceive}`);
    if (st.reason) console.log(`      → ${st.reason}`);
    console.log(`      fix: resolve the above, then POST /api/production/work-orders/${wo._id}/fg-receipt/retry (or the Retry button on the inspection), which is duplicate-safe.`);
  }
}
if (!stuck) console.log('   None — every accepted work order has reached the finished-goods store.\n');
else console.log(`\n${stuck} work order(s) have accepted output not yet in FG. The reason beside each is what to fix.\n`);

await mongoose.disconnect();
