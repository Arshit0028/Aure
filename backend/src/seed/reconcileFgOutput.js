import mongoose from 'mongoose';
import { connectDb } from '../config/db.js';
import '../models/index.js';
import fgs from '../services/finishedGoods.js';
import { postMovementLine } from '../services/stockService.js';

/**
 * Where did a work order's output go, and move what quality accepted into FG.
 *
 *   node src/seed/reconcileFgOutput.js WO/2026/00005            # report only
 *   node src/seed/reconcileFgOutput.js WO/2026/00005 --apply    # do it
 *
 * For work orders whose production entries posted output somewhere other than
 * the quarantine store (the entry carried no plant, so the quarantine lookup
 * missed and output fell through to the work order's default warehouse).
 *
 * What --apply does, per warehouse holding the item, until the accepted-but-
 * unreleased quantity is covered:
 *
 *   QUARANTINE  → normal release (finishedGoods.releaseToFinishedGoods)
 *   FG          → already in the FG store; records it as released, no movement
 *   anything else → TRANSFER_OUT from there, TRANSFER_IN to FG, records released
 *
 * Never moves more than quality accepted minus what is already released.
 * Warehouses that received this work order's PRODUCTION_OUTPUT are used first.
 * Stock in FG is "marked" only up to what this work order's own production put
 * into FG and nothing has claimed (finishedGoods.fgFromProduction) — never
 * opening stock or another work order's output. Stock not traced to this work
 * order is skipped unless --include-untraced is given, and the report says so.
 */

const [woNumber] = process.argv.slice(2);
const APPLY = process.argv.includes('--apply');
const INCLUDE_UNTRACED = process.argv.includes('--include-untraced');
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

if (!woNumber) {
  console.error('Usage: node src/seed/reconcileFgOutput.js <WO number> [--apply]');
  process.exit(1);
}

async function outputEvidence(wo) {
  const entries = await mongoose.model('ProductionEntry').find({ workOrder: wo._id })
    .select('number status okQty targetWarehouse plant').lean();
  const ids = entries.map((e) => e._id);
  for (const name of ['StockMovement', 'StockLedger', 'StockLedgerEntry', 'InventoryMovement', 'StockTransaction']) {
    const Model = mongoose.models[name];
    if (!Model) continue;
    const rows = await Model.find({ referenceType: 'ProductionEntry', referenceId: { $in: ids } })
      .select('warehouse quantity direction movementType batchNo').lean();
    if (rows.length) return { model: name, entries, rows };
  }
  return { model: null, entries, rows: [] };
}

async function main() {
  await connectDb();
  const WorkOrder = mongoose.model('WorkOrder');
  const Warehouse = mongoose.model('Warehouse');
  const StockBalance = mongoose.model('StockBalance');

  const wo = await WorkOrder.findOne({ number: woNumber }).select('number item quantity producedQty releasedToFgQty plant warehouseTarget productionStage').lean();
  if (!wo) throw new Error(`${woNumber} not found`);

  const st = await fgs.quarantineStatus(wo._id);
  const need = r3(Math.max(0, (st.acceptedQty || 0) - (st.releasedQty || 0)));
  const item = wo.item;

  console.log(`\n${wo.number}  stage ${wo.productionStage}`);
  console.log(`  ordered ${wo.quantity} · produced ${wo.producedQty} · QC accepted ${st.acceptedQty ?? 0} · released to FG ${st.releasedQty ?? 0}`);
  console.log(`  quarantine ${st.quarantine?.code || 'none'} holds ${st.inQuarantine ?? 0} · FG store ${st.fg?.code || 'none'}`);
  console.log(`  still to release: ${need}`);

  const ev = await outputEvidence(wo);
  console.log(`\nProduction entries: ${ev.entries.map((e) => `${e.number} ${e.status} ok=${e.okQty} target=${e.targetWarehouse || '—'}`).join(' | ') || 'none'}`);
  const evidenceWh = new Set();
  if (ev.model) {
    for (const r of ev.rows) {
      const wh = await Warehouse.findById(r.warehouse).select('code type').lean();
      evidenceWh.add(String(r.warehouse));
      console.log(`  ${ev.model}: ${r.movementType} ${r.direction} ${r.quantity} → ${wh?.code} (${wh?.type})${r.batchNo ? ` batch ${r.batchNo}` : ''}`);
    }
  } else {
    console.log('  (no stock-movement model found to trace postings; using balances only)');
  }

  const balances = await StockBalance.find({ item, quantity: { $gt: 0 } }).lean();
  const whs = await Warehouse.find({ _id: { $in: balances.map((b) => b.warehouse) } }).select('code type').lean();
  const whOf = (id) => whs.find((w) => String(w._id) === String(id));
  console.log('\nBalances of this item:');
  for (const b of balances) {
    const w = whOf(b.warehouse);
    console.log(`  ${w?.code || b.warehouse} (${w?.type || '?'})  ${b.quantity}${b.batchNo ? `  batch ${b.batchNo}` : ''}${evidenceWh.has(String(b.warehouse)) ? '  ← this WO posted here' : ''}`);
  }
  if (!balances.length) console.log('  none — the output never reached stock. Check the production entries were POSTED.');

  if (!(need > 0)) { console.log('\nNothing left to release.'); return; }
  if (!st.fg) throw new Error('No FG warehouse is configured.');

  /* Plan: quarantine first, then warehouses this WO posted into, then FG, then others. */
  const rank = (b) => {
    const t = whOf(b.warehouse)?.type;
    if (t === 'QUARANTINE') return 0;
    if (evidenceWh.has(String(b.warehouse))) return 1;
    if (t === 'FG') return 2;
    return 3;
  };
  const plan = [];
  let left = need;
  /* FG "mark" claims only this work order's own production output into FG. */
  let markable = r3(Math.max(0, ((await fgs.fgFromProduction([wo._id])).get(String(wo._id)) || 0) - Number(wo.releasedToFgQty || 0)));
  const skipped = [];
  for (const b of [...balances].sort((a, z) => rank(a) - rank(z))) {
    if (!(left > 0)) break;
    const w = whOf(b.warehouse);
    if (rank(b) === 3 && !INCLUDE_UNTRACED) { skipped.push(`${b.quantity} in ${w?.code}`); continue; }
    let qty = r3(Math.min(left, b.quantity));
    if (w?.type === 'FG') { qty = r3(Math.min(qty, markable)); markable = r3(markable - qty); }
    if (!(qty > 0)) { if (w?.type === 'FG') skipped.push(`${b.quantity} in ${w?.code} (not made by ${wo.number})`); continue; }
    plan.push({ balance: b, wh: w, qty, how: w?.type === 'QUARANTINE' ? 'release' : w?.type === 'FG' ? 'mark' : 'transfer', fromEvidence: rank(b) <= 1 });
    left = r3(left - qty);
  }

  console.log('\nPlan:');
  for (const p of plan) {
    console.log(`  ${p.how.padEnd(8)} ${p.qty} from ${p.wh?.code} (${p.wh?.type})${p.fromEvidence ? '' : '  ⚠ not traced to this WO'}`);
  }
  if (skipped.length) console.log(`  skipped (not traced to ${wo.number}): ${skipped.join(', ')}${INCLUDE_UNTRACED ? '' : ' — add --include-untraced only if you are sure it is this order\'s output'}`);
  if (left > 0) console.log(`  ⚠ ${left} not found in stock traced to this work order.`);

  if (!APPLY) { console.log('\nDry run. Re-run with --apply to perform it.'); return; }

  for (const p of plan) {
    if (p.how === 'release') {
      await fgs.releaseToFinishedGoods({ workOrder: wo._id, quantity: p.qty, remarks: 'Reconciliation: released after final inspection' });
      continue;
    }
    if (p.how === 'transfer') {
      const base = {
        item, batchNo: p.balance.batchNo, quantity: p.qty,
        referenceType: 'WorkOrder', referenceId: wo._id, referenceNumber: wo.number,
        remarks: `Reconciliation: ${wo.number} output moved to FG after final inspection`,
      };
      await postMovementLine({ ...base, warehouse: p.balance.warehouse, direction: 'OUT', movementType: 'TRANSFER_OUT' }, null);
      await postMovementLine({ ...base, warehouse: st.fg._id, direction: 'IN', movementType: 'TRANSFER_IN' }, null);
    }
    await WorkOrder.updateOne({ _id: wo._id }, { $inc: { releasedToFgQty: p.qty }, $set: { lastFgReleaseAt: new Date() } });
  }

  const after = await fgs.quarantineStatus(wo._id);
  console.log(`\n✔ Done. Released to FG: ${after.releasedQty}. "Send to accounts" will now pass the FG gate.`);
}

main()
  .catch((e) => { console.error(`\n✘ ${e.message}`); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
