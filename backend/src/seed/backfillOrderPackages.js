import mongoose from 'mongoose';
import { connectDb } from '../config/db.js';

/**
 * Order packages for the work orders raised before they existed (round 99).
 *
 * Every work order raised on a customer sales order is put in its order line's package
 * (PKG/2026/00031-1), and the BOM and drawing it is on are recorded in that package as
 * "recorded from the WO". Nothing else is changed:
 *
 *   - no BOM, design package or revision is edited, re-numbered, split or moved
 *   - no work order changes its BOM, drawing, stage or status
 *   - a work order whose order line cannot be told apart (two lines of the same product and the
 *     work order does not say which) is listed and left alone
 *
 * It also lists the library drawings that more than one customer's work orders share. Those are
 * the drawings the old behaviour could move across customers; from round 99 a new revision of
 * one moves nobody by itself (it is flagged on each work order), and a change uploaded from a
 * work order becomes that order's own drawing.
 *
 * Idempotent — a second run finds nothing to do. Packages are also made on first read of a work
 * order, so running this is about having every package in place for the lists and the control
 * tower at once, not about correctness.
 *
 *   node src/seed/backfillOrderPackages.js          # dry run: what would be packaged
 *   node src/seed/backfillOrderPackages.js --apply  # do it
 */

const S = (v) => String(v?._id ?? v ?? '');

export async function backfillOrderPackages({ apply = false, log = console.log } = {}) {
  const WO = mongoose.model('WorkOrder');
  const SO = mongoose.model('SalesOrder');
  const OP = mongoose.model('OrderPackage');
  const op = await import('../services/orderPackages.js');

  const wos = await WO.find({ salesOrder: { $ne: null }, $or: [{ orderPackage: null }, { orderPackage: { $exists: false } }] })
    .select('number salesOrder salesOrderLine item bom designPackage productionStage status')
    .setOptions({ skipPlantScope: true }).lean();

  const soIds = [...new Set(wos.map((w) => S(w.salesOrder)))];
  const orders = new Map((await SO.find({ _id: { $in: soIds } }).select('number lines._id lines.item').setOptions({ skipPlantScope: true }).lean()).map((o) => [S(o._id), o]));

  const plan = [];
  const skipped = [];
  for (const w of wos) {
    const so = orders.get(S(w.salesOrder));
    if (!so) { skipped.push({ wo: w.number, why: 'its sales order no longer exists' }); continue; }
    let line = w.salesOrderLine && (so.lines || []).find((l) => S(l._id) === S(w.salesOrderLine));
    if (!line) {
      const inferred = op.inferLine(so.lines, w.item);
      line = inferred ? so.lines.find((l) => S(l._id) === S(inferred)) : null;
    }
    if (!line) { skipped.push({ wo: w.number, why: `${so.number} has no single line of this product to put it in` }); continue; }
    if (S(line.item) !== S(w.item)) { skipped.push({ wo: w.number, why: `its line on ${so.number} is for another product` }); continue; }
    plan.push({ w, so, line });
  }

  const newPackages = new Set();
  for (const p of plan) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await OP.exists({ salesOrder: p.so._id, salesOrderLine: p.line._id }).setOptions({ skipPlantScope: true }))) newPackages.add(`${S(p.so._id)}|${S(p.line._id)}`);
  }

  /* Library drawings live work orders of more than one customer share. */
  const shared = await WO.aggregate([
    { $match: { designPackage: { $ne: null }, productionStage: { $nin: ['COMPLETED', 'CLOSED', 'CANCELLED'] }, customer: { $ne: null } } },
    { $group: { _id: '$designPackage', customers: { $addToSet: '$customer' }, wos: { $push: '$number' } } },
    { $match: { 'customers.1': { $exists: true } } },
  ]);
  const sharedPkgs = shared.length ? await mongoose.model('DesignPackage').find({ _id: { $in: shared.map((s) => s._id) } }).select('code number orderPackage').lean() : [];

  log(`\nWork orders on customer orders without a package: ${wos.length}`);
  log(`  to package: ${plan.length} (into ${newPackages.size} new package(s), the rest into existing ones)`);
  log(`  left alone: ${skipped.length}`);
  for (const s of skipped.slice(0, 50)) log(`    ${s.wo}: ${s.why}`);
  if (skipped.length > 50) log(`    … and ${skipped.length - 50} more`);
  log(`\nLibrary drawings shared by more than one customer's live work orders: ${sharedPkgs.length}`);
  for (const d of sharedPkgs) {
    const g = shared.find((x) => S(x._id) === S(d._id));
    log(`  ${d.number || d.code}: ${g.customers.length} customers · ${g.wos.slice(0, 8).join(', ')}${g.wos.length > 8 ? ' …' : ''}`);
  }

  if (!apply) {
    log('\nDRY RUN — nothing was written. Re-run with --apply to package them.\n');
    return { dryRun: true, toPackage: plan.length, newPackages: newPackages.size, skipped: skipped.length, sharedDrawings: sharedPkgs.length };
  }

  let linked = 0;
  for (const p of plan) {
    // eslint-disable-next-line no-await-in-loop
    const out = await op.linkWorkOrderSafe({ ...p.w, salesOrderLine: p.line._id }, { source: 'BACKFILL' });
    if (out) linked += 1;
  }
  log(`\nDone. ${linked} work order(s) packaged; ${skipped.length} left alone (listed above).\n`);
  return { packaged: linked, skipped: skipped.length, sharedDrawings: sharedPkgs.length };
}

export default backfillOrderPackages;

if (process.argv[1]?.endsWith('backfillOrderPackages.js')) {
  await connectDb();
  await import('../models/index.js').catch(() => {});
  await backfillOrderPackages({ apply: process.argv.includes('--apply') });
  await mongoose.disconnect();
  process.exit(0);
}
