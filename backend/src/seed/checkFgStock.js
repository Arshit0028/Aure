/**
 * The finished-goods store, explained — read only, changes nothing.
 *
 *   npm run check:fg
 *
 * Same figures as Store › Finished goods › "what is in it and where it came
 * from": per item, what is in the FG store, how much of it production made
 * (traced through the ledger per work order) and how much came in some other
 * way — with the ledger rows that brought it in. Dispatch never ships the
 * "not from production" part; correct it with a stock adjustment if it is wrong.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import '../tenancy/plantScope.js';
import { connectDb } from '../config/db.js';
import '../models/index.js';
import fgs from '../services/finishedGoods.js';

await connectDb();
const { stores, items } = await fgs.fgReconciliation();
console.log(`\nFG stores: ${stores.map((s) => s.code).join(', ') || 'none configured'}\n`);
for (const i of items) {
  const flag = i.notFromProduction > 0.0005 ? '  ⚠' : '   ';
  console.log(`${flag} ${String(i.item.sku || '').padEnd(24)} in store ${String(i.inStore).padStart(6)} · from production ${String(i.fromProduction).padStart(6)} · not from production ${i.notFromProduction}`);
  for (const w of i.workOrders.filter((x) => x.inStore > 0)) console.log(`        ${w.number}: ${w.inStore} (made ${w.fromProduction}, dispatched ${w.dispatched})`);
  for (const s of i.sources) console.log(`        came in: ${s.movementType} ${s.referenceNumber || s.referenceType} +${s.quantity} on ${new Date(s.postedAt).toISOString().slice(0, 10)}`);
}
if (!items.length) console.log('   The FG store is empty.');
console.log('\nNothing was changed.\n');
await mongoose.disconnect();
