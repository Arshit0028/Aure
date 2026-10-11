import test from 'node:test';
import assert from 'node:assert/strict';
import { computeTotals } from '../src/utils/totals.js';

test('computeTotals applies discount then tax per line and rounds the grand total', () => {
  const doc = {
    lines: [
      { quantity: 10, rate: 100, discountPct: 10, taxRate: 18 },
      { quantity: 2, rate: 250.5, discountPct: 0, taxRate: 12 }
    ]
  };
  computeTotals(doc);

  assert.equal(doc.lines[0].taxAmount, 162);      // 900 net * 18%
  assert.equal(doc.lines[0].lineTotal, 1062);
  assert.equal(doc.subTotal, 1401);               // 900 + 501
  assert.equal(doc.discountTotal, 100);
  assert.equal(doc.taxTotal, 222.12);             // 162 + 60.12
  assert.equal(doc.grandTotal, 1623);
  assert.equal(Number((doc.subTotal + doc.taxTotal + doc.roundOff).toFixed(2)), doc.grandTotal);
});

test('computeTotals handles an empty document without throwing', () => {
  const doc = { lines: [] };
  computeTotals(doc);
  assert.equal(doc.grandTotal, 0);
});
