import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';
import { fingerprint, bomNumberFor, designNumberFor } from '../services/bomNumbering.js';

/**
 * Gives existing BOMs and design packages their register numbers, and reports
 * duplicate BOM versions. Changes nothing without --apply; deletes nothing ever.
 *
 *   node src/seed/numberRegisters.js            report
 *   node src/seed/numberRegisters.js --apply    number them
 *
 * BOMs: one number per product family (all versions share it), in each
 * plant's sequence by first creation: BOM/NEMR001/0001 … Designs: DES/NEMR001/0001 …
 */
const APPLY = process.argv.includes('--apply');
const U = { skipPlantScope: true };

async function main() {
  await connectDb();
  const { Bom, DesignPackage, WorkOrder } = mongoose.models;
  const boms = await Bom.find({}).select('item plant number fingerprint components version status code isDefault createdAt').populate('item', 'sku').sort({ createdAt: 1 }).setOptions(U).lean();
  const families = new Map();
  for (const b of boms) { const k = String(b.item?._id || b.item); families.set(k, [...(families.get(k) || []), b]); }
  console.log(`\nBOM register${APPLY ? '' : ' (REPORT — add --apply to number)'}\n`);
  let dupGroups = 0;
  for (const versions of families.values()) {
    const first = versions[0];
    const number = versions.find((v) => v.number)?.number || (APPLY ? await bomNumberFor({ item: first.item?._id || first.item, plant: first.plant }) : '(next number)');
    const fps = new Map();
    for (const v of versions) { const f = v.fingerprint || fingerprint(v.components); fps.set(f, [...(fps.get(f) || []), v]); }
    const dups = [...fps.values()].filter((g) => g.length > 1);
    console.log(`  ${String(number).padEnd(20)} ${first.item?.sku || '?'}  ${versions.map((v) => `v${v.version} ${v.status.toLowerCase()}${v.isDefault ? '*' : ''}`).join(', ')}`);
    for (const g of dups) { dupGroups += 1; console.log(`      ! identical: ${g.map((v) => `v${v.version} (${v.status.toLowerCase()})`).join(' = ')} — keep one; reject or leave the others unused`); }
    if (APPLY) {
      for (const v of versions) {
        const $set = {};
        if (!v.number) $set.number = number;
        if (!v.fingerprint) $set.fingerprint = fingerprint(v.components);
        if (Object.keys($set).length) await Bom.collection.updateOne({ _id: v._id }, { $set });
      }
    }
  }
  const woCount = await WorkOrder.countDocuments({ bom: { $ne: null } }).setOptions(U);
  console.log(`\n  ${families.size} product BOM famil${families.size === 1 ? 'y' : 'ies'} · ${boms.length} version(s) · ${dupGroups} group(s) of identical versions · ${woCount} work order(s) point at a BOM`);

  const designs = await DesignPackage.find({ $or: [{ number: null }, { number: { $exists: false } }] }).select('code workOrder plant').sort({ createdAt: 1 }).setOptions(U).lean();
  console.log(`\nDesign register: ${designs.length} package(s) without a number`);
  for (const d of designs) {
    const n = APPLY ? await designNumberFor(d) : '(next number)';
    console.log(`  ${String(n).padEnd(20)} ${d.code}`);
  }
  console.log(APPLY ? '\n  ✔ Numbered.\n' : '\n  Nothing changed. Run again with --apply.\n');
}
main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
