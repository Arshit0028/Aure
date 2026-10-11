import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { withoutPlantScope } from '../tenancy/plantScope.js';
import { connectDb } from '../config/db.js';
import '../models/index.js';
import '../models/procurementControl.js';

/**
 * Purchase-order money trail check.
 *
 *   node src/seed/checkPurchase.js                          report (changes nothing)
 *   node src/seed/checkPurchase.js --reconcile --apply       header status / receipt / billing from the documents
 *   node src/seed/checkPurchase.js --fix-totals --apply      header totals from the lines (only orders not invoiced)
 *
 * For every issued PO:
 *   1. header subtotal / tax / grand total = its lines
 *   2. header status and receipt state = what the gate entries, GRNs and closures say
 *   3. ordered = received + pending + short-closed (or an over-receipt is named)
 *   4. GRNs counted but not posted that would receive more than ordered (entered twice?)
 *   5. GRNs posted at ₹0 although the PO has a rate (stock valued at nothing)
 * GRN cancellation and per-PO corrections are on the PO page (Receipts and closure).
 */
const has = (f) => process.argv.includes(f);
const APPLY = has('--apply');
const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
let problems = 0;
const flag = (title, rows, fmt) => {
  if (!rows.length) { console.log(`  ✔ ${title}`); return; }
  problems += rows.length;
  console.log(`  ✘ ${title}: ${rows.length}`);
  rows.slice(0, 15).forEach((r) => console.log(`      ${fmt(r)}`));
  if (rows.length > 15) console.log(`      … and ${rows.length - 15} more`);
};

async function main() {
  await connectDb();
  await withoutPlantScope(async () => {
    const pos = await import('../services/procurement/poPosition.js');
    const list = await mongoose.models.PurchaseOrder.find({ status: { $nin: ['DRAFT', 'PENDING_APPROVAL', 'REJECTED', 'CANCELLED'] } }).select('_id number status receiptStatus procurementState').sort({ number: 1 }).lean();
    console.log(`\nPurchase-order check — ${list.length} issued order(s)\n`);
    const totals = []; const stale = []; const unbalanced = []; const excess = []; const zero = [];
    /* A dropped connection (ECONNRESET after the Mac wakes, a restarted mongod) is retried, not fatal. */
    const transient = (e) => /ECONNRESET|ETIMEDOUT|EPIPE|MongoNetwork|PoolCleared|not primary|connection.*closed/i.test(`${e?.name} ${e?.message} ${e?.code}`);
    const positionWithRetry = async (id, number) => {
      for (let attempt = 1; ; attempt += 1) {
        try { return await pos.positionOf(id); } catch (e) {
          if (!transient(e) || attempt >= 4) { e.message = `${number}: ${e.message}`; throw e; }
          console.log(`  · ${number}: ${e.message} — retrying (${attempt}/3)`);
          await new Promise((r) => setTimeout(r, 1500 * attempt));
        }
      }
    };
    for (const o of list) {
      const { po, facts, position: p } = await positionWithRetry(o._id, o.number);
      const t = p.checks.totals;
      if (!t.ok) totals.push({ o, t, billed: p.checks.billed });
      const want = p.receiptState === 'RECEIVED' ? 'COMPLETED' : p.receiptState === 'SHORT_CLOSED' ? 'CLOSED' : null;
      if ((want && o.status !== want) || (!want && ['COMPLETED', 'CLOSED'].includes(o.status)) || o.procurementState !== p.receiptState) stale.push({ o, p });
      if (!p.totals.balanced) unbalanced.push({ o, p });
      for (const d of p.checks.inProcess) if (d.overReceipt) excess.push({ o, d });
      for (const g of facts.grns.filter((x) => x.status === 'POSTED')) {
        for (const gl of g.lines || []) {
          const pl = p.lines.find((l) => String(l._id) === String(gl.purchaseOrderLine));
          if (pl && pl.rate > 0 && !(Number(gl.rate) > 0)) zero.push({ o, g, pl, qty: Number(gl.acceptedQty ?? gl.receivedQty ?? 0) });
        }
      }
      void po;
    }
    flag('header totals = lines', totals, (x) => `${x.o.number}: header ${inr(x.t.header.grandTotal)} (tax ${inr(x.t.header.taxTotal)}) · lines ${inr(x.t.lines.grandTotal)} (tax ${inr(x.t.lines.taxTotal)})${x.billed ? ' · INVOICED — correct with a debit/credit note' : ''}`);
    flag('header status = the documents', stale, (x) => `${x.o.number}: status ${x.o.status} · receipt ${x.o.procurementState || '—'} → documents say ${x.p.receiptState}`);
    flag('ordered = received + pending + short-closed', unbalanced, (x) => `${x.o.number}: ordered ${inr(x.p.totals.ordered)} · received ${inr(x.p.totals.accepted)} · pending ${inr(x.p.totals.pending)} · short-closed ${inr(x.p.totals.shortClosed)}`);
    flag('unposted GRNs that would receive more than ordered', excess, (x) => `${x.o.number}: ${x.d.number} (${x.d.qty}) — cancel it on the PO page if it was entered twice`);
    flag('GRNs posted at ₹0 against a priced PO', zero, (x) => `${x.o.number} ${x.g.number}: ${x.pl.sku || x.pl.description} × ${x.qty} at ₹0 (PO rate ${inr(x.pl.rate)}) — revalue with stockCount.js (Rate column)`);

    if (has('--reconcile')) {
      console.log(`\n  ${APPLY ? 'Reconciling' : 'Would reconcile'} ${stale.length} order(s).`);
      if (APPLY) for (const x of stale) await pos.reconcilePurchaseOrder(x.o._id);
    }
    if (has('--fix-totals')) {
      const fixable = totals.filter((x) => !x.billed);
      console.log(`\n  ${APPLY ? 'Recalculating' : 'Would recalculate'} the totals of ${fixable.length} order(s) not yet invoiced.`);
      if (APPLY) {
        const { recalculateTotals } = await import('../services/procurement/receiving.js');
        for (const x of fixable) await recalculateTotals({ poId: x.o._id, reason: 'checkPurchase.js --fix-totals: header did not equal its lines', actor: null });
      }
    }
    if ((has('--reconcile') || has('--fix-totals')) && !APPLY) console.log('  Add --apply to do it.');
    console.log(problems ? `\n  ${problems} finding(s).\n` : '\n  ✔ Every purchase order agrees with its documents.\n');
  });
}
main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
