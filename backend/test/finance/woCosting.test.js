import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeTotals, WO_HEADS } from '../../src/services/woCosting.js';
import { profitFigures } from '../../src/services/bomEngineering.js';

test('WO cost: material from rates, amount and % heads, then % of works cost', () => {
  const t = computeTotals({
    quantity: 4,
    lines: [{ qty: 10, rate: 100 }, { qty: 2, rate: 250 }],         // material 1,500
    heads: [
      { key: 'labour', basis: 'AMOUNT', value: 400 },              // 400
      { key: 'overhead', basis: 'PCT_OF_MATERIAL', value: 10 },    // 150
      { key: 'transport', basis: 'PCT_OF_WORKS_COST', value: 5 },  // 5% of 2,050 = 102.50
    ],
  });
  assert.equal(t.material, 1500);
  assert.equal(t.worksCost, 2050);
  assert.equal(t.totalCost, 2152.5);
  assert.equal(t.other, 652.5);
  assert.equal(t.unitCost, 538.13);
  assert.equal(t.heads.find((h) => h.key === 'transport').amount, 102.5);
  assert.equal(t.unpricedLines, 0);
});

test('WO cost: an unpriced material is counted, never treated as free', () => {
  const t = computeTotals({ lines: [{ qty: 3, rate: 10 }, { qty: 5, rate: null }], heads: [] });
  assert.equal(t.material, 30);
  assert.equal(t.unpricedLines, 1);
  assert.equal(t.pricedLines, 1);
});

test('WO cost heads are every product cost head except material', () => {
  assert.deepEqual(WO_HEADS.map((h) => h.key), ['labour', 'manufacturing', 'overhead', 'transport', 'packing', 'testing', 'other']);
});

test('profit: without a finalised WO cost the planned figures are exactly as before', () => {
  const base = { revenue: 10000, invoiced: 0, plannedMaterial: 5000, plannedLabour: 1000, actualMaterial: 0, actualLabour: 0, overheadPct: 10 };
  const p = profitFigures(base);
  assert.equal(p.planned.overhead, 600);
  assert.equal(p.planned.total, 6600);
  const costed = profitFigures({ ...base, plannedOverheadAmount: 250 });
  assert.equal(costed.planned.overhead, 250, 'a finalised sheet states its own overheads');
  assert.equal(costed.planned.total, 6250);
  assert.equal(costed.actual.overhead, 0, 'actuals are untouched');
});

/* ---- automatic pricing: issued batches → batches in stock → purchase price ---- */
import { priceMaterial } from '../../src/services/woCosting.js';

test('auto price: issued at batch cost, then stock oldest-first, then the purchase price for the rest', () => {
  const p = priceMaterial({
    required: 100,
    issued: { qty: 20, value: 1900 },                                   // 20 already issued, ₹95
    batches: [{ batchNo: 'B1', qty: 30, cost: 98 }, { batchNo: 'B2', qty: 25, cost: 102 }],
    toBuy: { rate: 110, source: 'Open PO PO/2026/00031' },
  });
  assert.deepEqual(p.parts.map((x) => [x.part, x.qty, x.value]), [
    ['ISSUED', 20, 1900], ['IN_STOCK', 30, 2940], ['IN_STOCK', 25, 2550], ['TO_BUY', 25, 2750],
  ]);
  assert.equal(p.value, 10140);
  assert.equal(p.rate, 101.4);
  assert.equal(p.priced, true);
});

test('auto price moves when a new batch arrives or the purchase price changes', () => {
  const before = priceMaterial({ required: 10, batches: [], toBuy: { rate: 100, source: 'Last purchase' } });
  const newBatch = priceMaterial({ required: 10, batches: [{ batchNo: 'B9', qty: 10, cost: 92 }], toBuy: { rate: 100, source: 'Last purchase' } });
  const newPrice = priceMaterial({ required: 10, batches: [], toBuy: { rate: 108, source: 'Last purchase' } });
  assert.equal(before.value, 1000);
  assert.equal(newBatch.value, 920);
  assert.equal(newPrice.value, 1080);
});

test('auto price: nothing in stock and no price anywhere stays unpriced, never free', () => {
  const p = priceMaterial({ required: 5, batches: [{ batchNo: 'B1', qty: 2, cost: 10 }], toBuy: null });
  assert.equal(p.priced, false);
  assert.equal(p.unpricedQty, 3);
  assert.equal(p.value, 20);
});

test('auto price: over-issue is costed at what was actually issued', () => {
  const p = priceMaterial({ required: 10, issued: { qty: 12, value: 1200 }, batches: [{ qty: 50, cost: 1 }], toBuy: { rate: 1 } });
  assert.deepEqual(p.parts.map((x) => x.part), ['ISSUED']);
  assert.equal(p.value, 1200);
});

test('profit: with no cost booked yet, actual profit and margin stay empty instead of 100%', () => {
  const p = profitFigures({ revenue: 120000, invoiced: 0, plannedMaterial: 176385.79, plannedLabour: 0, actualMaterial: 0, actualLabour: 0 });
  assert.equal(p.actual.started, false);
  assert.equal(p.actual.profit, null);
  assert.equal(p.actual.marginPct, null);
  assert.equal(p.planned.marginPct, -46.99, 'planned loss still shows');
  const q = profitFigures({ revenue: 1000, invoiced: 0, plannedMaterial: 0, plannedLabour: 0, actualMaterial: 400, actualLabour: 0 });
  assert.equal(q.actual.profit, 600);
  assert.equal(q.actual.marginPct, 60);
});
