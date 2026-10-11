import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planRebuild } from '../../src/seed/rebuildLedger.js';

const sum = (rows, key, f) => rows.filter((r) => `${r.item}|${r.warehouse}` === key).reduce((s, r) => s + (r.direction === 'IN' ? 1 : -1) * f(r), 0);

test('the rebuilt ledger explains every balance exactly — quantity and value — and keeps document dates and costs', () => {
  const balances = [
    { item: 'sleeve', warehouse: 'FFS01', quantity: 817, valuation: 143020.5, createdAt: '2026-09-18' },     // opening 1000-ish, issues out
    { item: 'tstick', warehouse: 'RM', quantity: 10, valuation: 0, createdAt: '2026-10-06' },                // received by GRN at ₹0
    { item: 'panel', warehouse: 'FFS01', quantity: 1000, valuation: 165000000, createdAt: '2026-09-18' },     // placeholder opening, no documents
  ];
  const movements = [
    { item: 'sleeve', warehouse: 'FFS01', direction: 'OUT', quantity: 9, unitCost: 175, date: '2026-10-07T10:00', movementType: 'PRODUCTION_CONSUME', referenceType: 'MaterialIssue', referenceNumber: 'MI/1' },
    { item: 'sleeve', warehouse: 'FFS01', direction: 'OUT', quantity: 9, unitCost: 175, date: '2026-10-07T10:01', movementType: 'PRODUCTION_CONSUME', referenceType: 'MaterialIssue', referenceNumber: 'MI/2' },
    { item: 'tstick', warehouse: 'RM', direction: 'IN', quantity: 10, unitCost: 0, date: '2026-10-08', movementType: 'RECEIPT', referenceType: 'Grn', referenceNumber: 'GRN/1' },
  ];
  const { rows, report } = planRebuild({ balances, movements, now: new Date('2026-10-10T06:00:00Z') });
  for (const b of balances) {
    const k = `${b.item}|${b.warehouse}`;
    assert.equal(Math.round(sum(rows, k, (r) => r.quantity) * 1000) / 1000, b.quantity, `${k} quantity`);
    assert.ok(Math.abs(sum(rows, k, (r) => r.value) - b.valuation) < 0.05, `${k} value`);
  }
  const sleeve = rows.filter((r) => r.item === 'sleeve');
  assert.deepEqual(sleeve.map((r) => [r.movementType, r.quantity, r.referenceNumber]), [['OPENING', 835, 'REBUILD/2026-10-10'], ['PRODUCTION_CONSUME', 9, 'MI/1'], ['PRODUCTION_CONSUME', 9, 'MI/2']]);
  assert.ok(new Date(sleeve[0].postedAt) < new Date('2026-10-07T10:00'), 'opening dated before the first movement');
  assert.equal(sleeve.at(-1).balanceAfter, 817);
  assert.deepEqual(rows.filter((r) => r.item === 'tstick').map((r) => r.movementType), ['RECEIPT'], 'fully explained by its GRN: no opening row');
  assert.deepEqual([report.rebuiltMovements, report.openings, report.reconciliations.length], [3, 2, 0]);
});

test('stock that left without a surviving document is named, not hidden', () => {
  const { rows, report } = planRebuild({
    balances: [{ item: 'x', warehouse: 'W', quantity: 2, valuation: 20 }],
    movements: [{ item: 'x', warehouse: 'W', direction: 'IN', quantity: 5, unitCost: 10, date: '2026-10-01', movementType: 'RECEIPT', referenceType: 'Grn', referenceNumber: 'GRN/9' }],
    now: new Date('2026-10-10'),
  });
  assert.equal(report.reconciliations[0].quantity, 3);
  assert.deepEqual(rows.map((r) => [r.movementType, r.direction, r.quantity]), [['RECEIPT', 'IN', 5], ['ADJUSTMENT', 'OUT', 3]]);
  assert.deepEqual([rows.at(-1).balanceAfter, rows.at(-1).valuationAfter], [2, 20]);
  assert.match(rows.at(-1).remarks, /left without a surviving document/);
});
