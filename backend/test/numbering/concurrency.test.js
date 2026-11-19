import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

/*
 * Handing out a shared sales-order number used to be "ask if it is free, then return it", which is
 * not atomic: two people creating a work order for the same order at the same moment — or one
 * person double-clicking — were both told the same number. The unique index still refused the
 * second insert, so nothing duplicate was ever stored, but the second caller got a duplicate-key
 * error instead of a number. The number is now claimed in its own uniquely-indexed collection, so
 * exactly one caller wins it and the rest move to the next suffix.
 *
 * This needs a real database to mean anything — a stubbed driver cannot race. It runs when one is
 * configured and skips otherwise, so it never fails a run that has no MongoDB.
 */
const URI = process.env.MONGO_URI || process.env.MONGODB_URI;

test('a shared sales-order number is never handed to two callers at once', async (t) => {
  if (!URI) return t.skip('no MONGO_URI — needs a real database to race against');
  try { await mongoose.connect(URI, { serverSelectionTimeoutMS: 4000 }); }
  catch { return t.skip('MongoDB not reachable'); }
  try {
    await import('../../src/models/index.js');
    const { numberFromSalesOrder } = await import('../../src/services/numberSeries.js');
    const order = `SO/2026/T${Date.now() % 100000}`;
    const N = 40;
    const out = await Promise.all(Array.from({ length: N }, () => numberFromSalesOrder('WorkOrder', order)));
    assert.equal(new Set(out).size, N, `${N} parallel callers must get ${N} distinct numbers`);
    assert.ok(out.some((v) => !v.includes('-')), 'exactly the first caller gets the unsuffixed number');
    assert.equal(out.filter((v) => !v.includes('-')).length, 1, 'and only one of them');
  } finally { await mongoose.disconnect().catch(() => {}); }
});
