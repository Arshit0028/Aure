import test from 'node:test';
import assert from 'node:assert/strict';
import { consignmentValue } from '../../src/services/o2c/logistics.js';

const so = { lines: [
  { _id: 'a', quantity: 2, rate: 275000, taxRate: 18 },
  { _id: 'b', quantity: 10, rate: 1000, discountPercent: 10, taxRate: 12 },
  { _id: 'c', quantity: 4, rate: 500, discountAmount: 200, taxRate: 0 },
] };

test('consignment value: shipment quantity at the order line net price, with GST', () => {
  assert.equal(consignmentValue(so, [{ salesOrderLine: 'a', quantity: 2 }]), 649000);
  assert.equal(consignmentValue(so, [{ salesOrderLine: 'a', quantity: 1 }]), 324500);
  /* 10 × 1000 less 10% = 9000 → 900 a unit; 5 of them with 12% GST */
  assert.equal(consignmentValue(so, [{ salesOrderLine: 'b', quantity: 5 }]), 5040);
  /* (4 × 500 − 200) / 4 = 450 a unit, no GST */
  assert.equal(consignmentValue(so, [{ salesOrderLine: 'c', quantity: 2 }]), 900);
});

test('consignment value: a first shipment is valued on its own — not on invoices raised so far', () => {
  /* The defect: the e-way bill rule read the order's existing invoices (₹0 before the first). */
  assert.ok(consignmentValue(so, [{ salesOrderLine: 'a', quantity: 1 }]) > 50000);
});

test('consignment value: lines not on the order, or zero-quantity order lines, add nothing', () => {
  assert.equal(consignmentValue(so, [{ salesOrderLine: 'zzz', quantity: 3 }]), 0);
  assert.equal(consignmentValue({ lines: [{ _id: 'x', quantity: 0, rate: 100 }] }, [{ salesOrderLine: 'x', quantity: 1 }]), 0);
  assert.equal(consignmentValue(null, []), 0);
});
