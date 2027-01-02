import test from 'node:test';
import assert from 'node:assert/strict';
import { exactOrder, matchBill } from '../src/components/gateBillMatch.js';
import { invoiceLines } from '../src/components/receiptLines.js';
const line = { _id: 'A', item: 'RM1 · Copper', outstandingQty: 12, uom: 'KG' };
const order = { number: 'PO/1', supplier: 'ABC', lines: [line, { ...line, _id: 'B', item: 'RM2 · Tape' }] };
const row = { description: 'Copper', quantity: '3.25', uom: 'KGS' };
const bill = { supplier: 'abc', poNumber: 'PO/1', lines: [row] };
test('never chooses a PO by supplier alone or when identifiers conflict', () => {
  assert.equal(exactOrder(bill, [order]), order);
  assert.equal(exactOrder(bill, [order, order]), null);
  assert.equal(exactOrder({ ...bill, supplier: 'Other' }, [order]), null);
  assert.equal(exactOrder({ ...bill, poNumber: '' }, [order]), null);
});
test('partial invoice leaves all other PO lines unreserved', () => {
  assert.deepEqual(invoiceLines(order.lines, matchBill(bill, order).qty), [{ purchaseOrderLine: 'A', documentQty: 3.25 }]);
  assert.deepEqual(matchBill({ lines: [{ ...row, sku: 'RM2', description: '' }] }, order).qty, { B: '3.25' });
});
test('ambiguous, repeated, incompatible and excess lines need review', () => {
  for (const change of [{ uom: 'L' }, { quantity: '15' }, { quantity: '0.005' }, { quantity: '1,2' }, { sku: 'other' }])
    assert.deepEqual(matchBill({ lines: [{ ...row, ...change }] }, order).qty, {});
  assert.deepEqual(matchBill({ lines: [row, row] }, order).qty, {});
  assert.deepEqual(matchBill(bill, { lines: [line, line] }).qty, {});
});
