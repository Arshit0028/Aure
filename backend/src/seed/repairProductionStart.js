import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // registers plant scoping before models compile, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';
import { recordAudit } from '../services/audit.js';

/**
 * Work orders that had output booked before production was started.
 *
 *   node src/seed/repairProductionStart.js            report (dry run)
 *   node src/seed/repairProductionStart.js --apply    repair
 *
 * Before the start gate, the booking panel accepted output against a work order
 * still waiting on material. Those work orders show "Production started:
 * pending" on the board although they were built, have no actual start date,
 * and cannot be marked complete (the ladder only completes a started job).
 *
 * The repair, per work order:
 *   - actualStart  ← the date of its earliest production entry (what really happened)
 *   - stage        ← IN_PRODUCTION, if it is still at a material stage, so
 *                    "Mark complete" → quality → accounts follow in order
 *
 * Nothing else is touched — quantities, stock and entries stay as posted.
 * Each repair is written to the audit log.
 */

const APPLY = process.argv.includes('--apply');
const PRE_START = ['MATERIAL_READY', 'MATERIAL_CHECK', 'MATERIAL_SHORTAGE', 'READY_FOR_PRODUCTION'];

async function main() {
  await connectDb();
  const WorkOrder = mongoose.model('WorkOrder');
  const PE = mongoose.model('ProductionEntry');

  const booked = await PE.distinct('workOrder', { status: { $ne: 'CANCELLED' } }).setOptions({ skipPlantScope: true });
  const wos = await WorkOrder.find({
    _id: { $in: booked },
    $or: [{ actualStart: null }, { actualStart: { $exists: false } }, { productionStage: { $in: PRE_START } }],
  }).select('number productionStage status actualStart producedQty quantity').setOptions({ skipPlantScope: true }).lean();

  if (!wos.length) { console.log('\n✔ No work order has output booked before its start.\n'); return; }

  console.log(`\n${APPLY ? 'Repairing' : 'Dry run'} — ${wos.length} work order(s) booked before they were started:\n`);
  for (const wo of wos) {
    const first = await PE.findOne({ workOrder: wo._id, status: { $ne: 'CANCELLED' } })
      .sort({ date: 1, createdAt: 1 }).select('number date createdAt').setOptions({ skipPlantScope: true }).lean();
    const startAt = wo.actualStart || first?.date || first?.createdAt || new Date();
    const moveStage = PRE_START.includes(wo.productionStage);
    const $set = {};
    if (!wo.actualStart) $set.actualStart = startAt;
    if (moveStage) $set.productionStage = 'IN_PRODUCTION';

    console.log(`  ${wo.number.padEnd(16)} ${String(wo.productionStage).padEnd(18)} built ${wo.producedQty || 0}/${wo.quantity}` +
      `${$set.actualStart ? ` · start ← ${new Date(startAt).toLocaleDateString('en-IN')} (${first?.number || 'no entry date'})` : ''}` +
      `${moveStage ? ' · stage → IN_PRODUCTION' : ''}`);

    if (APPLY && Object.keys($set).length) {
      await WorkOrder.updateOne({ _id: wo._id }, { $set }).setOptions({ skipPlantScope: true });
      await recordAudit({
        action: 'UPDATE', module: 'production', entityType: 'WorkOrder', entityId: wo._id, entityNumber: wo.number,
        message: `Repaired: output had been booked before production was started.${$set.actualStart ? ` Actual start set to first entry ${first?.number || ''}.` : ''}${moveStage ? ' Stage moved to IN_PRODUCTION.' : ''}`,
      }).catch(() => {});
    }
  }
  console.log(APPLY
    ? '\n✔ Done. Open each work order and use "Mark complete" (then quality) to continue the chain.\n'
    : '\nDry run — add --apply.\n');
}

main()
  .catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
