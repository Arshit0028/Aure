import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // before models compile, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';

/**
 * Re-derives every sales order's state from the facts.
 *
 *   node src/seed/reconcileSalesOrders.js
 *
 * Fixes orders whose stored state lagged behind what happened to them —
 * confirmed and in production but still "Draft", invoiced but "Not invoiced".
 * Same function the live hooks call; forward-only; audited; safe to re-run.
 */
async function main() {
  await connectDb();
  /* Sales v2 adds its fields when its install runs; load the app so the
     SalesOrder model is the upgraded one. */
  const { createApp } = await import('../app.js');
  createApp();
  const { reconcileSalesOrder } = await import('../services/salesOrderLifecycle.js');

  const ids = await mongoose.model('SalesOrder').collection.find({}, { projection: { _id: 1 } }).toArray();
  console.log(`\nReconciling ${ids.length} sales order(s)…\n`);
  let changed = 0;
  for (const { _id } of ids) {
    const r = await reconcileSalesOrder(_id, { trigger: 'reconcileSalesOrders.js' });
    if (r?.changed) {
      changed += 1;
      console.log(`  ✔ ${r.salesOrder.padEnd(16)} ${(r.notes || []).join('; ') || 'roll-up refreshed'}`);
    }
  }
  console.log(changed ? `\n${changed} order(s) updated.\n` : '\n✔ Every order already matches its facts.\n');
}

main()
  .catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
