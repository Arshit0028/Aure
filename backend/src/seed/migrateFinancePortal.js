/**
 * Non-destructive, idempotent historical backfill & reconciliation migration
 * for the Enterprise Finance Portal (NEMR + National/NILS).
 *
 * Usage:
 *   node src/seed/migrateFinancePortal.js                 # dry-run preview (default)
 *   node src/seed/migrateFinancePortal.js --apply         # execute idempotent backfill + reconciliation
 *   node src/seed/migrateFinancePortal.js --apply --sync-divisions  # also sync shopfloor-derived operational divisions
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import '../tenancy/plantScope.js';
import { connectDb } from '../config/db.js';
import '../models/index.js';
import { Plant } from '../models/admin.js';
import { ensureSystemRoles } from '../services/ensureSystemRoles.js';
import { syncAllUsersFromShopfloors } from '../services/shopfloorDivisions.js';
import { syncAllHistoricalDocuments, reconcileFinancePortal } from '../modules/finance/syncService.js';
import { verifyFinanceAuditChain } from '../modules/finance/auditLedger.js';

const args = new Set(process.argv.slice(2));
const apply = args.has('--apply');
const syncDivisions = args.has('--sync-divisions');

async function main() {
  await connectDb();
  const plants = await Plant.find({ isActive: { $ne: false } }).select('_id code name').lean();
  console.log(`\n=== Enterprise Finance Portal Migration (${apply ? 'APPLY' : 'DRY-RUN'}) ===`);
  console.log(`Active plants: ${plants.map((p) => `${p.code} (${p.name})`).join(', ')}\n`);

  if (apply) {
    const roles = await ensureSystemRoles({ force: true });
    console.log('System roles ensured:', roles);
  }

  if (syncDivisions) {
    const divSync = await syncAllUsersFromShopfloors({
      dryRun: !apply,
      reason: 'CLI migration: align operational divisions with assigned shopfloors',
    });
    console.log('\nOperational Division Shopfloor Sync:', JSON.stringify({
      dryRun: divSync.dryRun,
      scanned: divSync.scanned,
      synced: divSync.synced,
      unchanged: divSync.unchanged,
      skippedManagement: divSync.skippedManagement,
      skippedSharedNoFloor: divSync.skippedSharedNoFloor,
    }, null, 2));
  }

  for (const plant of plants) {
    console.log(`\n--- Plant: ${plant.code} (${plant.name}) ---`);
    const before = await reconcileFinancePortal({ plantId: plant._id });
    console.log('Before reconciliation:', JSON.stringify(before.documents));

    const migration = await syncAllHistoricalDocuments({
      plantId: plant._id,
      dryRun: !apply,
      actor: { name: 'migrateFinancePortal-cli' },
    });
    console.log('Backfill summary:', JSON.stringify({
      dryRun: migration.dryRun,
      totalScanned: migration.totalScanned,
      totalSynced: migration.totalSynced,
      totalAlreadySynced: migration.totalAlreadySynced,
      totalErrors: migration.totalErrors,
    }));

    if (apply) {
      const after = await reconcileFinancePortal({ plantId: plant._id });
      const chain = await verifyFinanceAuditChain(plant._id);
      console.log('After reconciliation:', JSON.stringify(after.documents));
      console.log('Reconciliation healthy:', after.healthy, '| Audit chain valid:', chain.valid, `(${chain.checkedCount} entries)`);
    }
  }

  await mongoose.disconnect();
  console.log('\nDone.');
}

main().catch(async (err) => {
  console.error('Migration failed:', err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
