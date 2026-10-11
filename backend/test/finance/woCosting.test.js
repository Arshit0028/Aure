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
