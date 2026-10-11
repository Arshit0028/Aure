import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';
import '../services/plantNumbering.js';
import { recordAudit } from '../services/audit.js';

/**
 * Cleans up after the "JV/… already exists" failures.
 *
 *   node src/seed/repairInvoiceNumbering.js            report
 *   node src/seed/repairInvoiceNumbering.js --apply    fix
 *
 * 1. Journal number series: moves the counter past the highest journal number
 *    already in the ledger, so it stops handing out numbers that are taken.
 * 2. Invoices withdrawn because posting failed (CANCELLED, "Posting failed: …",
 *    never posted, no journal, no money moved): removed — they were attempts,
 *    not invoices. Every other cancelled invoice is left alone.
 * 3. Invoice number series of each plant: rewound past the removed attempts, so
 *    the next invoice takes the next number after the last real one (no gap).
 *    Numbers are still checked against existing invoices before use.
 */
const APPLY = process.argv.includes('--apply');
const U = { skipPlantScope: true };
const tail = (n) => Number(/(\d+)\D*$/.exec(String(n || ''))?.[1] || 0);
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function main() {
  await connectDb();
  const { NumberSeries, JournalEntry, SalesInvoice, PlantNumberCounter } = mongoose.models;
  console.log(`\nInvoice and journal numbering${APPLY ? '' : ' (DRY RUN — add --apply to fix)'}\n`);

  /* 1. Journal series */
  const series = await NumberSeries.findOne({ documentType: 'JournalEntry' }).lean();
  if (series) {
    const scope = series.lastResetKey && series.resetPolicy !== 'NEVER' ? `/${series.lastResetKey}` : '';
    const rx = new RegExp(`^${esc(series.prefix)}${esc(scope)}/(\\d+)`);
    const jvs = await JournalEntry.find({ number: rx }).select('number').setOptions(U).lean();
    const max = jvs.reduce((m, j) => Math.max(m, tail(j.number)), 0);
    if (series.nextNumber <= max) {
      console.log(`  ✘ Journal series hands out ${series.prefix}${scope}/${String(series.nextNumber).padStart(series.padding || 5, '0')}, but journals go up to …/${String(max).padStart(series.padding || 5, '0')}.`);
      if (APPLY) { await NumberSeries.updateOne({ _id: series._id }, { $set: { nextNumber: max + 1 } }); console.log(`    → next journal number set to …/${String(max + 1).padStart(series.padding || 5, '0')}`); }
    } else console.log(`  ✔ Journal series is ahead of the ledger (next …/${series.nextNumber}).`);
  } else console.log('  · no journal number series yet');

  /* 2. Withdrawn attempts */
  const failed = await SalesInvoice.find({ status: 'CANCELLED', cancelReason: /^Posting failed/, $or: [{ journalEntry: null }, { journalEntry: { $exists: false } }] })
    .select('number plant date salesOrder grandTotal cancelReason').setOptions(U).lean();
  console.log(`\n  ${failed.length ? '✘' : '✔'} ${failed.length} invoice(s) withdrawn because posting failed${failed.length ? ':' : ''}`);
  for (const f of failed) console.log(`    ${f.number}  ₹${f.grandTotal}  — ${String(f.cancelReason).slice(0, 90)}`);

  /* 3. Rewind each plant's invoice counter past removed attempts at the end of its series */
  const plans = [];
  if (PlantNumberCounter && failed.length) {
    const counters = await PlantNumberCounter.find({ kind: 'SALES_INVOICE' }).lean();
    for (const c of counters) {
      const mine = failed.filter((f) => String(f.plant || '') === String(c.plant || '') && String(f.number).startsWith(c.prefix) && String(f.number).includes(String(c.fy || '').slice(0, 4)));
      if (!mine.length) continue;
      const removed = new Set(mine.map((f) => String(f._id)));
      /* Same series and year: the number up to its last digits, e.g. "INV/2026/". */
      const stem = String(mine[0].number).replace(/\d+\D*$/, '');
      const remaining = (await SalesInvoice.find({ plant: c.plant, number: new RegExp(`^${esc(stem)}\\d+`) }).select('number').setOptions(U).lean())
        .filter((i) => !removed.has(String(i._id)));
      const maxRemaining = remaining.reduce((m, i) => Math.max(m, tail(i.number)), 0);
      const lastIssued = Math.max(maxRemaining, ...mine.map((f) => tail(f.number)));
      const rewind = lastIssued - maxRemaining;
      if (rewind > 0 && c.seq >= rewind) plans.push({ c, rewind, next: maxRemaining + 1 });
    }
  }
  for (const p of plans) console.log(`  → ${p.c.prefix}… counter rewound by ${p.rewind}: the next invoice will be number ${p.next}`);

  if (!APPLY) { console.log('\n  Nothing changed. Run again with --apply.\n'); return; }
  if (failed.length) {
    await SalesInvoice.collection.deleteMany({ _id: { $in: failed.map((f) => f._id) } });
    for (const p of plans) await PlantNumberCounter.updateOne({ _id: p.c._id }, { $inc: { seq: -p.rewind } });
    await recordAudit({ action: 'DELETE', module: 'accounts', entityType: 'SalesInvoice', entityNumber: failed.map((f) => f.number).join(', '),
      message: `Removed ${failed.length} invoice attempt(s) withdrawn because posting failed (never posted, no journal). Numbering rewound.` }).catch(() => {});
    console.log(`\n  ✔ removed ${failed.length} withdrawn attempt(s)${plans.length ? '; numbering rewound' : ''}.`);
  }
  console.log('');
}
main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
