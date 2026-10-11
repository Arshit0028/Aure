import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';
import { reconcilePurchaseOrder } from '../services/procurement/poPosition.js';
import { needsInspection } from '../services/procurement/receiving.js';

/**
 * Procure-to-pay health check, and the one-time repair of existing POs.
 *
 *   node src/seed/checkProcurement.js            report
 *   node src/seed/checkProcurement.js --apply    also bring every PO's status in line with its documents
 *
 * Reports: GRNs posted at rate 0 (stock valued at nothing), raw material that
 * went to stock without inspection, draft GRNs with no rate (fixed when they
 * are posted), POs whose status disagrees with their GRNs (e.g. stuck PARTIAL).
 */

const APPLY = process.argv.includes('--apply');
const U = { skipPlantScope: true };
const line = (m) => console.log(`  ${m}`);

async function main() {
  await connectDb();
  const Grn = mongoose.models.Grn;
  const PO = mongoose.models.PurchaseOrder;
  if (!Grn || !PO) throw new Error('Grn / PurchaseOrder models not loaded.');

  console.log('\nGoods receipts');
  const zeroPosted = await Grn.find({ status: 'POSTED', purchaseOrder: { $ne: null }, lines: { $elemMatch: { rate: { $in: [0, null] }, acceptedQty: { $gt: 0 } } } }).select('number date').setOptions(U).lean();
  line(`${zeroPosted.length ? '✘' : '✔'} ${zeroPosted.length} posted PO receipt(s) valued at rate 0${zeroPosted.length ? `: ${zeroPosted.slice(0, 20).map((g) => g.number).join(', ')} — stock value and costing are understated; correct with a revaluation entry in accounts` : ''}`);
  const zeroDraft = await Grn.countDocuments({ status: { $nin: ['POSTED', 'CANCELLED'] }, purchaseOrder: { $ne: null }, 'lines.rate': { $in: [0, null] } }).setOptions(U);
  line(`${zeroDraft ? '!' : '✔'} ${zeroDraft} draft PO receipt(s) without a rate — filled from the PO when posted`);

  const posted = await Grn.find({ status: 'POSTED', purchaseOrder: { $ne: null }, qcStatus: { $in: ['NOT_REQUIRED', null] } }).select('number lines.item').populate('lines.item', 'sku type category inspectionRequired qcRequired').setOptions(U).limit(2000).lean();
  const skipped = posted.filter((g) => (g.lines || []).some((l) => needsInspection(l.item)));
  line(`${skipped.length ? '!' : '✔'} ${skipped.length} posted receipt(s) of material that needs inspection went to stock without QC${skipped.length ? `: ${skipped.slice(0, 20).map((g) => g.number).join(', ')}` : ''}`);

  console.log(`\nPurchase orders${APPLY ? ' — reconciling' : ' (dry run)'}`);
  const pos = await PO.find({ status: { $nin: ['DRAFT', 'PENDING_APPROVAL', 'REJECTED', 'CANCELLED'] } }).select('_id number').setOptions(U).lean();
  let changed = 0;
  for (const p of pos) {
    if (!APPLY) continue;
    const r = await reconcilePurchaseOrder(p._id);
    if (r?.changed?.length) { changed += 1; line(`${p.number}: ${r.changed.join(', ')} → ${r.position.receiptState}`); }
  }
  line(APPLY ? `✔ ${changed} of ${pos.length} PO(s) brought in line with their documents` : `${pos.length} issued PO(s). Run with --apply to bring their status in line with gate entries, GRNs, closures and invoices.`);
  console.log('');
}
main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
