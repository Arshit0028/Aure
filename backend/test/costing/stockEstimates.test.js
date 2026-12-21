import test from 'node:test';
import assert from 'node:assert/strict';
import { openPurchaseRates, priceMaterial, computeTotals } from '../../src/services/woCosting.js';

const toBuy = { rate: 1100, source: 'Approved PO' };
test('unvalued opening stock uses a verified estimate', () => {
  const r = priceMaterial({ required: 2, batches: [{ qty: 25, cost: 0 }], toBuy });
  assert.equal(r.value, 2200);
  assert.match(r.parts[0].source, /Approved PO/);
});
test('unknown stock and shortage stay unpriced together', () => {
  const r = priceMaterial({ required: 5, batches: [{ qty: 3, cost: 0 }] });
  assert.equal(r.priced, false);
  assert.equal(r.unpricedQty, 5);
});
test('priced FIFO units precede new purchase estimates', () => {
  const r = priceMaterial({ required: 5, batches: [{ qty: 2, cost: 700 }, { qty: 1, cost: 800 }], toBuy });
  assert.equal(r.value, 4400);
});
test('new approved rates never reprice store issues', () => {
  const r = priceMaterial({ required: 3, issued: { qty: 1, value: 500 }, batches: [{ qty: 1, cost: 0 }], toBuy });
  assert.equal(r.parts[0].value, 500);
  assert.equal(r.value, 2700);
});
test('fixed labour and percentage overheads are applied once per order', () => {
  const r = computeTotals({ quantity: 2, lines: [{ amount: 1000 }], heads: [
    { key: 'labour', basis: 'AMOUNT', value: 200 },
    { key: 'overhead', basis: 'PCT_OF_WORKS_COST', value: 10 },
  ] });
  assert.equal(r.totalCost, 1320);
  assert.equal(r.unitCost, 660);
});

test('weight only remaining matching units from newest eligible PO, net of discounts', () => {
  const line = { item: 'A', uom: 'NOS', quantity: 4, rate: 100 };
  const rates = openPurchaseRates([
    { number: 'new', lines: [
      { ...line, receivedQty: 1, cancelledQty: 1, discountPct: 10 },
      { ...line, rate: 120 }, { ...line, uom: 'BOX', rate: 500 },
    ] },
    { number: 'old', lines: [line] },
  ], new Map([['A', { uom: 'NOS' }]]));
  assert.equal(rates.get('A').rate, 110);
  assert.equal(rates.get('A').number, 'new');
});
test('unknown units and completed lines cannot supply a purchase rate', () => {
  const line = { item: 'A', quantity: 1, rate: 100 };
  assert.equal(openPurchaseRates([{ lines: [line, { ...line, uom: 'NOS', receivedQty: 1 }] }],
    new Map([['A', { uom: 'NOS' }]])).size, 0);
});
