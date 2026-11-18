import mongoose from 'mongoose';
import { connectDb } from '../config/db.js';

/**
 * Make every product with an approved BOM buildable, by flagging a standard where none is set.
 *
 * A product can carry several approved BOMs, and exactly one is the "default" — the standard a
 * new work order copies and the one the readiness check looks for. From now on the first approved
 * BOM is made the default automatically (engineeringApproval.afterBomApproved). This heals the
 * products approved before that: a BOM that is APPROVED but where the product has no default at all
 * reads as "no approved standard BOM" on the product page even though the BOM tab shows it approved.
 *
 * For each product that has at least one APPROVED BOM but none flagged default, this makes the
 * newest-version approved BOM the default. It never changes a product that already has a default,
 * and never touches a draft or rejected BOM. Idempotent — safe to run more than once.
 *
 *   node src/seed/reconcileBomDefaults.js            # dry run: list what would change
 *   node src/seed/reconcileBomDefaults.js --commit   # apply it
 */

export async function reconcileBomDefaults({ commit = false } = {}) {
  const Bom = mongoose.model('Bom');
  const Item = mongoose.model('Item');

  /* Products that have an approved BOM but no approved default one. */
  const itemsWithApproved = await Bom.distinct('item', { status: 'APPROVED' });
  const changes = [];
  for (const itemId of itemsWithApproved) {
    // eslint-disable-next-line no-await-in-loop
    const hasDefault = await Bom.exists({ item: itemId, status: 'APPROVED', isDefault: true });
    if (hasDefault) continue;
    // eslint-disable-next-line no-await-in-loop
    const latest = await Bom.findOne({ item: itemId, status: 'APPROVED' }).sort({ version: -1 }).select('code version effectiveFrom').lean();
    if (!latest) continue;
    // eslint-disable-next-line no-await-in-loop
    const item = await Item.findById(itemId).select('sku name').lean();
    changes.push({ itemId, sku: item?.sku || String(itemId), bomId: latest._id, code: latest.code, version: latest.version, effectiveFrom: latest.effectiveFrom });
  }

  console.log(`\n${changes.length} product(s) have an approved BOM but no standard flagged:\n`);
  for (const c of changes) console.log(`  ${c.sku.padEnd(20)} → ${c.code} v${c.version} becomes the standard`);

  if (!changes.length) {
    console.log('\nNothing to reconcile — every product with an approved BOM already has a standard.\n');
    return { changed: 0 };
  }

  if (!commit) {
    console.log('\nDRY RUN — nothing was written. Re-run with --commit to apply.\n');
    return { dryRun: true, would: changes.length };
  }

  const now = new Date();
  for (const c of changes) {
    // eslint-disable-next-line no-await-in-loop
    await Bom.updateOne({ _id: c.bomId }, { $set: { isDefault: true, effectiveFrom: c.effectiveFrom || now, activatedAt: now } });
    console.log(`  set default: ${c.sku} → ${c.code} v${c.version}`);
  }
  console.log(`\nDone. ${changes.length} standard BOM(s) flagged. Those products now read as buildable.\n`);
  return { changed: changes.length };
}

export default reconcileBomDefaults;

if (process.argv[1]?.endsWith('reconcileBomDefaults.js')) {
  await connectDb();
  await import('../models/index.js').catch(() => {});
  await reconcileBomDefaults({ commit: process.argv.includes('--commit') });
  await mongoose.disconnect();
  process.exit(0);
}
