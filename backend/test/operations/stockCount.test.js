import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planCount } from '../../src/seed/stockCount.js';

/* Your check's findings as cases: a stale balance, zero-cost stock, placeholder 1000s. */
const items = { 'RM-TRF-0403': { _id: 'i1', sku: 'RM-TRF-0403' }, 'RM-TRF-0546': { _id: 'i2', sku: 'RM-TRF-0546' }, 'RM-PNL-0033': { _id: 'i3', sku: 'RM-PNL-0033' }, 'RM-NEW': { _id: 'i4', sku: 'RM-NEW', standardCost: 1 } };
const stores = { FFS01: { _id: 'w1', code: 'FFS01' }, RM: { _id: 'w2', code: 'RM' } };
const bal = { 'i1|w1|': { quantity: 817, avgCost: 12.5 }, 'i2|w2|': { quantity: 10, avgCost: 0 }, 'i3|w1|': { quantity: 1000, avgCost: 165000 } };
const ctx = { balanceOf: (i, w, b) => bal[`${i}|${w}|${b}`], itemOf: (s) => items[s], storeOf: (c) => stores[c] };

test('count: more → IN at average cost; less → OUT; blank rows untouched', () => {
  const { actions, errors } = planCount([
    { row: 2, sku: 'RM-TRF-0403', store: 'FFS01', counted: 820 },
    { row: 3, sku: 'RM-PNL-0033', store: 'FFS01', counted: 4 },
    { row: 4, sku: 'RM-TRF-0403', store: 'RM', counted: '' },
  ], ctx);
  assert.deepEqual(errors, []);
  assert.deepEqual(actions.map((a) => [a.kind, a.qty, a.rate, a.value]), [['IN', 3, 12.5, 37.5], ['OUT', 996, 165000, -164340000]]);
});

test('zero-cost stock is revalued only with a rate; an increase with no cost is refused', () => {
  const ok = planCount([{ row: 2, sku: 'RM-TRF-0546', store: 'RM', counted: 10, rate: 245 }], ctx);
  assert.deepEqual(ok.actions.map((a) => [a.kind, a.qty, a.value]), [['REVALUE', 10, 2450]]);
  assert.match(planCount([{ row: 2, sku: 'RM-TRF-0546', store: 'RM', counted: 10 }], ctx).errors[0], /give a Rate/);
  assert.match(planCount([{ row: 2, sku: 'RM-NEW', store: 'FFS01', counted: 5 }], ctx).errors[0], /no cost — give a Rate/, 'a ₹1 placeholder is not a cost');
});

test('bad rows are named and nothing is guessed', () => {
  const { errors } = planCount([
    { row: 2, sku: 'NOPE', store: 'FFS01', counted: 1 }, { row: 3, sku: 'RM-TRF-0403', store: 'XX', counted: 1 },
    { row: 4, sku: 'RM-TRF-0403', store: 'FFS01', counted: -1 },
    { row: 5, sku: 'RM-TRF-0403', store: 'FFS01', counted: 817 }, { row: 6, sku: 'RM-TRF-0403', store: 'FFS01', counted: 818 },
  ], ctx);
  assert.equal(errors.length, 4);
  assert.match(errors.join('|'), /not on the Item master.*store code not found.*zero or more.*counted twice/);
});
