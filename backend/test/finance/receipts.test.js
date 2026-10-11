import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settle } from '../../src/services/customerReceipts.js';

const invoices = [
  { _id: 'i1', number: 'INV/2026/00002', outstanding: 106200 },
  { _id: 'i2', number: 'INV/2026/00016', outstanding: 250000 },
];

test('oldest first: ₹2,00,000 settles INV-00002 fully and ₹93,800 of INV-00016', () => {
  const s = settle({ amount: 200000, invoices, autoAllocate: true });
  assert.deepEqual(s.allocations, [{ invoice: 'i1', amount: 106200 }, { invoice: 'i2', amount: 93800 }]);
  assert.deepEqual([s.allocated, s.onAccount], [200000, 0]);
});

test('more than the invoices owe stays on account as an advance', () => {
  const s = settle({ amount: 400000, invoices, autoAllocate: true });
  assert.deepEqual([s.allocated, s.onAccount], [356200, 43800]);
});

test('refused: zero, an invoice over-settled, a stranger invoice, allocations beyond the amount, an invoice twice', () => {
  assert.throws(() => settle({ amount: 0, invoices }), (e) => e.code === 'AMOUNT');
  assert.throws(() => settle({ amount: 200000, allocations: [{ invoice: 'i1', amount: 106201 }], invoices }), (e) => e.code === 'OVER_ALLOCATED');
  assert.throws(() => settle({ amount: 1000, allocations: [{ invoice: 'other', amount: 10 }], invoices }), (e) => e.code === 'BAD_INVOICE');
  assert.throws(() => settle({ amount: 1000, allocations: [{ invoice: 'i1', amount: 800 }, { invoice: 'i2', amount: 300 }], invoices }), (e) => e.code === 'OVER_RECEIPT');
  assert.throws(() => settle({ amount: 1000, allocations: [{ invoice: 'i1', amount: 100 }, { invoice: 'i1', amount: 100 }], invoices }), (e) => e.code === 'DUP_INVOICE');
});
