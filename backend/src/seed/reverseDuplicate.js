import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { withoutPlantScope } from '../tenancy/plantScope.js';
import { connectDb } from '../config/db.js';
import '../models/index.js';

/**
 * A store issue posted twice to the ledger (a retry after a timeout): the work
 * order says 9 were issued, the ledger says 18. The ledger is never edited —
 * the duplicated row is reversed by an equal and opposite posting against the
 * same issue document, at the same cost, with the reason in the remarks.
 *
 *   node src/seed/reverseDuplicate.js --work-order WO/2026/00011 --item RM-TRF-0403
 *       lists that order's ledger rows for the item, and which one looks duplicated
 *   node src/seed/reverseDuplicate.js --entry <ledger id> --reason "posted twice — shelf count 826"
 *       preview of the reversal
 *   ... --apply
 *       posts it (RETURN_IN for an issue): balance, value and the work-order check agree again
 *
 * Decide with a physical count first: if the shelf holds the higher quantity the
 * second posting was a duplicate; if not, the material really went out and the
 * work order is what needs correcting (a return or a further issue).
 */
const args = process.argv.slice(2);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const APPLY = args.includes('--apply');
const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const when = (d) => new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });

async function main() {
  await connectDb();
  await withoutPlantScope(async () => {
    const { StockLedgerEntry, WorkOrder, MaterialIssue, Item } = mongoose.models;
    if (val('--entry')) {
      const id = val('--entry');
      if (!mongoose.isValidObjectId(id)) throw new Error('That is not a ledger entry id.');
      const e = await StockLedgerEntry.findById(id).lean();
      if (!e) throw new Error('No ledger entry with that id.');
      const reason = String(val('--reason') || '').trim();
      if (reason.length < 5) throw new Error('Give --reason "…" (at least 5 characters); it is written on the reversal.');
      const already = await StockLedgerEntry.findOne({ remarks: new RegExp(`Reversal of ledger entry ${id}`) }).lean();
      if (already) throw new Error(`Entry ${id} was already reversed on ${when(already.postedAt)}.`);
      const it = await Item.findById(e.item).select('sku').lean();
      const dir = e.direction === 'OUT' ? 'IN' : 'OUT';
      console.log(`\n  Reverse ${e.direction} ${e.quantity} × ${inr(e.unitCost)} of ${it?.sku} (${e.referenceType} ${e.referenceNumber || e.referenceId}, ${when(e.postedAt)})`);
      console.log(`  → ${dir} ${e.quantity} × ${inr(e.unitCost)} = ${inr(e.quantity * e.unitCost)}, same reference, reason: ${reason}`);
      if (!APPLY) { console.log('\n  Nothing posted. Add --apply.\n'); return; }
      const { postMovementLine } = await import('../services/stockService.js');
      await postMovementLine({
        item: e.item, warehouse: e.warehouse, bin: e.bin, batchNo: e.batchNo || '', direction: dir, quantity: e.quantity, unitCost: e.unitCost,
        movementType: e.direction === 'OUT' ? 'RETURN_IN' : 'RETURN_OUT', referenceType: e.referenceType, referenceId: e.referenceId, referenceNumber: e.referenceNumber,
        remarks: `Reversal of ledger entry ${id} — ${reason}`.slice(0, 500), allowNegative: false,
      });
      try { (await import('../services/audit.js')).recordAudit({ action: 'POST', module: 'inventory', entityType: 'StockLedgerEntry', entityNumber: String(id), message: `Reversed ${e.direction} ${e.quantity} of ${it?.sku} — ${reason}` }); } catch { /* best effort */ }
      console.log('\n  ✔ Reversed. Run src/seed/checkStore.js again.\n');
      return;
    }

    const wo = await WorkOrder.findOne({ number: val('--work-order') }).select('number components').lean();
    const it = await Item.findOne({ sku: String(val('--item') || '').toUpperCase() }).select('sku name').lean();
    if (!wo || !it) throw new Error('Give --work-order <number> --item <code> (both must exist).');
    const issues = await MaterialIssue.find({ workOrder: wo._id }).select('number createdAt').lean();
    const rows = await StockLedgerEntry.find({ referenceType: 'MaterialIssue', referenceId: { $in: issues.map((i) => i._id) }, item: it._id }).sort({ postedAt: 1 }).lean();
    const book = wo.components.filter((c) => String(c.item) === String(it._id)).reduce((s, c) => s + Number(c.issuedQty || 0) - Number(c.returnedQty || 0), 0);
    console.log(`\n  ${wo.number} · ${it.sku} — work order says ${book} issued (net of returns)\n`);
    for (const r of rows) console.log(`  ${String(r._id)}  ${when(r.postedAt)}  ${r.referenceNumber || ''}  ${r.direction} ${r.quantity} × ${inr(r.unitCost)}  ${r.remarks || ''}`);
    const net = rows.reduce((s, r) => s + (r.direction === 'OUT' ? 1 : -1) * r.quantity, 0);
    console.log(`\n  Ledger net issue ${net}. ${net > book ? `${net - book} more than the work order.` : net < book ? `${book - net} less than the work order.` : 'Agrees.'}`);
    const outs = rows.filter((r) => r.direction === 'OUT');
    const dup = outs.find((r, i) => outs.slice(0, i).some((p) => p.quantity === r.quantity && String(p.referenceId) === String(r.referenceId) && Math.abs(new Date(r.postedAt) - new Date(p.postedAt)) < 10 * 60e3));
    if (net > book && dup) {
      console.log(`  The later of two identical postings looks duplicated: ${dup._id}`);
      console.log(`  Count the shelf first. If it confirms, reverse it:\n    node src/seed/reverseDuplicate.js --entry ${dup._id} --reason "issue posted twice — shelf count confirms" --apply\n`);
    } else console.log('');
  });
}
main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
