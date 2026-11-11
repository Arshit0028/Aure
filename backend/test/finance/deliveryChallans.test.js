import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanLines } from '../../src/services/deliveryChallans.js';

const allowed = [
  { salesOrderLine: 'L1', item: 'I1', sku: 'A', description: 'Panel', hsn: '8537', uom: 'NOS', rate: 1000, max: 3 },
  { salesOrderLine: 'L2', item: 'I2', sku: 'B', description: 'Cable', hsn: '8544', uom: 'MTR', rate: 50, max: 10 },
];

test('a linked challan takes only lines from its source, never more than may still go', () => {
  const out = cleanLines([{ salesOrderLine: 'L1', quantity: 2 }], { source: 'SALES_ORDER', allowed });
  assert.deepEqual([out[0].sku, out[0].quantity, out[0].rate, out[0].value], ['A', 2, 1000, 2000]);
  assert.throws(() => cleanLines([{ salesOrderLine: 'L1', quantity: 4 }], { source: 'SALES_ORDER', allowed }), /at most 3/);
  assert.throws(() => cleanLines([{ salesOrderLine: 'X9', quantity: 1 }], { source: 'SALES_ORDER', allowed }), /not on the sales order/);
  assert.throws(() => cleanLines([{ salesOrderLine: 'L2', quantity: 1 }, { salesOrderLine: 'L2', quantity: 1 }], { source: 'SALES_ORDER', allowed }), /appears twice/);
});

test('the rate on a linked line comes from the source, not the form', () => {
  const out = cleanLines([{ salesOrderLine: 'L2', quantity: 4, rate: 1 }], { source: 'SALES_ORDER', allowed });
  assert.equal(out[0].rate, 50);
});

test('a manual challan needs a quantity above zero and an item or a description', () => {
  const out = cleanLines([{ description: 'Test jig', hsn: '8466', quantity: 1, rate: 2500 }], { source: 'MANUAL' });
  assert.deepEqual([out[0].description, out[0].uom, out[0].value], ['Test jig', 'NOS', 2500]);
  assert.throws(() => cleanLines([{ description: 'x', quantity: 0 }], { source: 'MANUAL' }), /above zero/);
  assert.throws(() => cleanLines([{ quantity: 1 }], { source: 'MANUAL' }), /item or describe/);
  assert.throws(() => cleanLines([{ description: 'x', quantity: 1, rate: -5 }], { source: 'MANUAL' }), /zero or more/);
  assert.throws(() => cleanLines([], { source: 'MANUAL' }), /at least one line/);
});
