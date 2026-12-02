import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { availableQtyMany } from '../../src/services/stockService.js';

/*
 * Round 117, level 3 — the work order's material check reads stock for every component at once
 * (availableQtyMany) instead of two queries per component. A component whose item is missing
 * (null, or a product deleted since) has no stock: it must read as zero, never break the read.
 */
test('availableQtyMany: nothing to look up → no query, an empty answer', async () => {
  const m = await availableQtyMany([null, undefined, '', 'undefined', 'not-an-id']);
  assert.equal(m.size, 0);
});

test('availableQtyMany: the same id given twice, or as a populated item, is asked once', async () => {
  const id = new mongoose.Types.ObjectId();
  const StockBalance = mongoose.model('StockBalance');
  const original = StockBalance.find;
  let asked = null;
  StockBalance.find = (filter) => { asked = filter; return { lean: async () => [{ item: id, quantity: 7, reserved: 2 }, { item: id, quantity: 3, reserved: 0 }] }; };
  try {
    const m = await availableQtyMany([id, { _id: id }, String(id), null], new mongoose.Types.ObjectId());
    assert.deepEqual(asked.item.$in, [String(id)]);
    assert.deepEqual(m.get(String(id)), { quantity: 10, reserved: 2, free: 8 }, 'every batch counts');
  } finally { StockBalance.find = original; }
});
