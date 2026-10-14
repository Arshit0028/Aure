import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitTotals, supplyTypeOf, stateFromGstin, supplierStateCode } from '../../src/services/purchaseTax.js';

test('supplier state comes from the GSTIN, else the state code', () => {
  assert.equal(stateFromGstin('27AAPFU0939F1ZV'), '27');
  assert.equal(stateFromGstin('99XXXXX0000X1Z1'), null);
  assert.equal(supplierStateCode({ gstin: '', stateCode: '24' }), '24');
  assert.equal(supplierStateCode({}), null);
});

test('same state is CGST + SGST, other state is IGST, unknown is null', () => {
  assert.equal(supplyTypeOf('27', '27'), 'INTRA');
  assert.equal(supplyTypeOf('24', '27'), 'INTER');
  assert.equal(supplyTypeOf(null, '27'), null);
});

test('intra-state: tax split half and half, totals match the old formula', () => {
  const t = splitTotals([{ quantity: 10, rate: 100, discountPct: 10, taxRate: 18 }, { quantity: 3, rate: 33.33, taxRate: 5 }], 'INTRA');
  assert.equal(t.subTotal, 999.99);           // 900 + 99.99
  assert.equal(t.taxTotal, 167);              // 162 + 5.00
  assert.equal(t.cgstTotal + t.sgstTotal, t.taxTotal);
  assert.equal(t.igstTotal, 0);
  assert.equal(t.grandTotal, Math.round(999.99 + 167));
  assert.equal(t.lines[0].cgstAmount, 81);
  assert.equal(t.lines[0].sgstAmount, 81);
});

test('inter-state: all tax is IGST', () => {
  const t = splitTotals([{ quantity: 2, rate: 1000, taxRate: 18 }], 'INTER');
  assert.equal(t.igstTotal, 360);
  assert.equal(t.cgstTotal + t.sgstTotal, 0);
  assert.equal(t.lines[0].lineTotal, 2360);
});
