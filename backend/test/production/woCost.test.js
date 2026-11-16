import { test } from 'node:test';
import assert from 'node:assert/strict';
import { componentFigures, holdingsFrom, chargedRate, drawDown } from '../../src/services/woMaterialCost.js';
import { outputValue } from '../../src/services/woOutputCost.js';

const issue = (lines, direction = 'ISSUE') => ({ direction, lines });

test('consumed is issued − returned − wasted; remaining is still to issue against the BOM', () => {
  const f = componentFigures({ requiredQty: 10, issuedQty: 10, returnedQty: 4, wastedQty: 0.5 });
  assert.deepEqual([f.consumed, f.netIssued, f.remaining, f.returnable], [5.5, 6, 4, 5.5]);
});

test('a return is credited at what the job was charged, not at today\'s store price', () => {
  const h = holdingsFrom({ issues: [issue([{ component: 'c1', quantity: 10, batchesUsed: [{ batchNo: 'A', quantity: 10, unitCost: 100 }] }])] }).get('c1');
  /* Store now holds unbatched stock at 150 — irrelevant: the job holds batch A at 100. */
  assert.equal(chargedRate(h, ''), 100);
  assert.equal(chargedRate(h, 'A'), 100);
});

test('FIFO across two batches: a return to a named batch takes that batch\'s cost; unnamed takes the average', () => {
  const h = holdingsFrom({ issues: [issue([{ component: 'c1', quantity: 10, batchesUsed: [{ batchNo: 'A', quantity: 4, unitCost: 100 }, { batchNo: 'B', quantity: 6, unitCost: 150 }] }])] }).get('c1');
  assert.equal(chargedRate(h, 'B'), 150);
  assert.equal(chargedRate(h, ''), 130);
  drawDown(h, 'B', 6, 900);
  assert.equal(h.heldQty, 4);
  assert.equal(chargedRate(h, ''), 100);
});

test('replayed returns and wastage leave the right quantity and value with the job', () => {
  const h = holdingsFrom({
    issues: [
      issue([{ component: 'c1', quantity: 10, batchesUsed: [{ batchNo: 'A', quantity: 10, unitCost: 100 }] }]),
      issue([{ component: 'c1', quantity: 4, batchesUsed: [{ batchNo: '', quantity: 4, unitCost: 100 }] }], 'RETURN'),
    ],
    wastage: [{ component: 'c1', quantity: 0.5, value: 50 }],
  }).get('c1');
  assert.equal(h.heldQty, 5.5);
  assert.equal(h.heldValue, 550);
  assert.equal(h.issuedValue - h.returnedValue, 600);
});

test('lines with no batches recorded are costed through the supplied ledger lookup', () => {
  const h = holdingsFrom({
    issues: [issue([{ item: 'i1', quantity: 5 }])],
    componentOf: () => 'c9',
    costOf: () => [{ batchNo: '', quantity: 5, unitCost: 80 }],
  }).get('c9');
  assert.equal(h.issuedValue, 400);
  assert.equal(chargedRate(h, ''), 80);
});

test('output absorbs the order\'s cost exactly once across partial bookings', () => {
  /* 2 units, cost 1200 when the first is booked, 1800 when the second is. */
  const first = outputValue({ totalCost: 1200, absorbed: 0, ordered: 2, producedBefore: 0, okQty: 1 });
  const second = outputValue({ totalCost: 1800, absorbed: first, ordered: 2, producedBefore: 1, okQty: 1 });
  assert.equal(first, 600);
  assert.equal(second, 1200);
  assert.equal(first + second, 1800);
});

test('the old formula over-valued: cost / units-so-far at each booking — the new one never exceeds the cost', () => {
  let absorbed = 0;
  for (const [before, ok] of [[0, 3], [3, 3], [6, 4]]) absorbed += outputValue({ totalCost: 1000, absorbed, ordered: 10, producedBefore: before, okQty: ok });
  assert.equal(Math.round(absorbed * 100) / 100, 1000);
});

test('over-production and nothing left to absorb are both safe', () => {
  assert.equal(outputValue({ totalCost: 500, absorbed: 500, ordered: 2, producedBefore: 2, okQty: 1 }), 0);
  assert.equal(outputValue({ totalCost: 500, absorbed: 600, ordered: 2, producedBefore: 1, okQty: 1 }), 0);
  assert.equal(outputValue({ totalCost: 900, absorbed: 0, ordered: 2, producedBefore: 0, okQty: 3 }), 900);
});

test('cost close: price and usage variances add up to the item\'s variance and flag only beyond tolerance', async () => {
  const { varianceLines } = await import('../../src/services/woCostClose.js');
  const a = {
    buckets: { material: { estimated: 10000, actual: 11300, variance: 1300 }, labour: { estimated: 2000, actual: 2050, variance: 50 }, overhead: { estimated: 0, actual: 0, variance: 0 }, total: { estimated: 12000, actual: 13350, variance: 1350 } },
    materialLines: [
      { item: 'cu', sku: 'CU', estQty: 100, estRate: 100, actualQty: 110, actualValue: 11300, wastedValue: 0 },
      { item: 'x', sku: 'X', estQty: 0, estRate: null, actualQty: 1, actualValue: 20, wastedValue: 0 },
    ],
    reconciliation: { finishedGoods: { cost: 13350, absorbed: 13350, unabsorbed: 0 } },
  };
  const lines = varianceLines(a, { pct: 5, amount: 500 });
  const price = lines.find((l) => l.key === 'mat:cu:price');
  const usage = lines.find((l) => l.key === 'mat:cu:usage');
  assert.equal(price.variance, 300);
  assert.equal(usage.variance, 1000);
  assert.equal(price.variance + usage.variance, 1300);
  assert.equal(usage.needsReason, true);
  assert.equal(price.needsReason, false);
  assert.equal(lines.find((l) => l.key === 'labour').needsReason, false);
  assert.equal(lines.find((l) => l.key === 'material').needsReason, true);
  assert.equal(lines.find((l) => l.key === 'mat:x:unpriced').needsReason, false);
  assert.equal(lines.some((l) => l.kind === 'ABSORPTION'), false);
});
