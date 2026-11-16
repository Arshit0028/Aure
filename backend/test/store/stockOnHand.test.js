import test from 'node:test';
import assert from 'node:assert/strict';
import { itemFigures, matchesFilter, ISSUE_TYPES } from '../../src/services/stockOnHand.js';

/* Stock on Hand figures from balance rows: on hand, usable, reserved, available, status, low. */
const W = (id, code, type = 'RAW') => ({ _id: id, code, name: code, type });
const RAW = W('w1', 'RM'); const FG = W('w2', 'FG', 'FG'); const SCRAP = W('w3', 'SCR', 'SCRAP');
const unusable = new Set(['w3']);

test('no balance rows: zero stock, every figure 0', () => {
  const f = itemFigures({ reorderLevel: 0 }, [], { unusable });
  assert.equal(f.onHand, 0); assert.equal(f.available, 0); assert.equal(f.status, 'ZERO'); assert.equal(f.low, false);
  assert.deepEqual(f.stores, []);
});

test('usable excludes scrap; available = usable − reserved; value and average cost', () => {
  const f = itemFigures({ reorderLevel: 0 }, [
    { warehouse: RAW, batchNo: 'GRN/1', quantity: 10, reserved: 4, valuation: 1000 },
    { warehouse: RAW, batchNo: 'GRN/2', quantity: 5, reserved: 0, valuation: 600 },
    { warehouse: SCRAP, batchNo: '', quantity: 3, reserved: 0, valuation: 0 },
  ], { unusable });
  assert.equal(f.onHand, 18); assert.equal(f.usable, 15); assert.equal(f.reserved, 4); assert.equal(f.available, 11);
  assert.equal(f.value, 1600); assert.equal(f.avgCost, Math.round((1600 / 18) * 10000) / 10000);
  assert.equal(f.status, 'AVAILABLE');
  assert.equal(f.stores.length, 2); assert.equal(f.stores[0].warehouse.code, 'RM'); assert.equal(f.stores[0].quantity, 15); assert.equal(f.stores[0].batches, 2);
});

test('exactly zero available (fully reserved) is ZERO, not negative', () => {
  const f = itemFigures({}, [{ warehouse: RAW, quantity: 6, reserved: 6, valuation: 60 }], { unusable });
  assert.equal(f.available, 0); assert.equal(f.status, 'ZERO');
});

test('a balance below zero is NEGATIVE with the reason; so is reserving more than usable', () => {
  const a = itemFigures({}, [{ warehouse: RAW, quantity: 5, valuation: 50 }, { warehouse: FG, quantity: -2, valuation: -20 }], { unusable });
  assert.equal(a.status, 'NEGATIVE'); assert.match(a.negativeReason, /1 balance below zero/);
  const b = itemFigures({}, [{ warehouse: RAW, quantity: 2, reserved: 5, valuation: 20 }], { unusable });
  assert.equal(b.status, 'NEGATIVE'); assert.match(b.negativeReason, /More reserved/);
});

test('low = reorder level set and available below it (zero included, at the level is not low)', () => {
  assert.equal(itemFigures({ reorderLevel: 10 }, [{ warehouse: RAW, quantity: 9, valuation: 9 }], { unusable }).low, true);
  assert.equal(itemFigures({ reorderLevel: 10 }, [{ warehouse: RAW, quantity: 10, valuation: 10 }], { unusable }).low, false);
  assert.equal(itemFigures({ reorderLevel: 10 }, [], { unusable }).low, true);
  assert.equal(itemFigures({ minStock: 4 }, [{ warehouse: RAW, quantity: 3, valuation: 3 }], { unusable }).low, true, 'minimum stock when no reorder level');
  assert.equal(itemFigures({ reorderLevel: 0 }, [], { unusable }).low, false, 'no level → never low');
});

test('filters: each item lands in exactly one of available / zero / negative; all shows everything', () => {
  const rows = [{ status: 'AVAILABLE', low: true }, { status: 'ZERO', low: true }, { status: 'NEGATIVE', low: false }, { status: 'AVAILABLE', low: false }];
  const n = (f) => rows.filter((r) => matchesFilter(r, f)).length;
  assert.equal(n('all'), 4); assert.equal(n('available'), 2); assert.equal(n('zero'), 1); assert.equal(n('negative'), 1); assert.equal(n('low'), 2);
  assert.equal(n('available') + n('zero') + n('negative'), n('all'));
});

test('issued counts use, not transfers or adjustments', () => {
  for (const t of ['ISSUE', 'PRODUCTION_CONSUME', 'MRO_ISSUE', 'GATE_PASS_OUT', 'SALES_DELIVERY']) assert.ok(ISSUE_TYPES.includes(t), t);
  for (const t of ['TRANSFER_OUT', 'ADJUSTMENT', 'RETURN_OUT']) assert.ok(!ISSUE_TYPES.includes(t), t);
});
