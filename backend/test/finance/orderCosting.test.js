import { test } from 'node:test';
import assert from 'node:assert/strict';
import { woBuckets, bucketTable, missingData } from '../../src/services/orderCosting.js';
import { soFigures } from '../../src/services/soProfit.js';
import { profitFigures } from '../../src/services/bomEngineering.js';

/* A woCostActuals.actuals() result, trimmed to what order costing reads. */
const actualsOf = ({ material = 0, labour = 0, est = {}, heads = [], unrated = 0, labourLines = [], materialLines = [], wastage = 0 } = {}) => ({
  buckets: {
    material: { estimated: est.material ?? 0, actual: material },
    labour: { estimated: est.labour ?? 0, actual: labour },
    overhead: { estimated: est.overhead ?? 0, actual: heads.reduce((t, h) => t + h.amount, 0) },
    total: { estimated: (est.material ?? 0) + (est.labour ?? 0) + (est.overhead ?? 0), actual: 0 },
  },
  overheadLines: heads, unratedLabourEntries: unrated, labourLines, materialLines,
  reconciliation: { wastage: { qty: wastage ? 1 : 0, value: wastage } },
  sheetStatus: 'FINAL', estimatedSource: 'FINALISED',
});

test('work order: actual buckets from the costing page — sheet heads, else the flat %, else none', () => {
  const sheet = woBuckets(actualsOf({ material: 1000, labour: 200, heads: [{ key: 'overhead', amount: 60 }, { key: 'testing', amount: 40 }] }), { overheadPct: 10 });
  assert.deepEqual(sheet.actual, { material: 1000, labour: 200, overhead: 100, total: 1300 });
  assert.equal(sheet.overheadBasis, 'SHEET_HEADS');

  const flat = woBuckets(actualsOf({ material: 1000, labour: 200 }), { overheadPct: 10 });
  assert.deepEqual(flat.actual, { material: 1000, labour: 200, overhead: 120, total: 1320 });
  assert.equal(flat.overheadBasis, 'FLAT_PCT');
  assert.equal(flat.overheadPct, 10);

  const none = woBuckets(actualsOf({ material: 500 }), { overheadPct: 0 });
  assert.equal(none.actual.overhead, 0);
  assert.equal(none.overheadBasis, 'NONE');
});

test('work order: actual freight on the order replaces the sheet\'s transport head (never both)', () => {
  const a = actualsOf({ material: 1000, heads: [{ key: 'transport', amount: 50 }, { key: 'packing', amount: 30 }] });
  assert.equal(woBuckets(a, { freightOn: false }).actual.overhead, 80);
  const withFreight = woBuckets(a, { freightOn: true });
  assert.equal(withFreight.actual.overhead, 30);
  assert.equal(withFreight.transportHeadReplaced, 50);
});

test('work order: wastage is a memo inside material; unrated time and zero-cost issues are reported', () => {
  const w = woBuckets(actualsOf({
    material: 900, wastage: 75, unrated: 2,
    labourLines: [{ minutes: 30, rate: null }, { minutes: 45, rate: 0 }, { minutes: 60, rate: 500 }],
    materialLines: [{ sku: 'RM-A', actualQty: 2, actualValue: 0 }, { sku: 'RM-B', actualQty: 1, actualValue: 900 }],
  }));
  assert.equal(w.actual.material, 900);
  assert.equal(w.actual.total, 900);
  assert.deepEqual(w.wastage, { qty: 1, value: 75 });
  assert.equal(w.unratedLabourEntries, 2);
  assert.equal(w.unratedMinutes, 75);
  assert.deepEqual(w.zeroCostIssues, ['RM-A']);
  assert.equal(w.materialIssued, true);
});

test('order: bucket table adds work orders and direct costs, each once; estimate has no freight / expense line', () => {
  const b = bucketTable({
    workOrders: [
      { estimated: { material: 1000, labour: 200, overhead: 100 }, actual: { material: 1100, labour: 150, overhead: 110 } },
      { estimated: { material: 500, labour: 0, overhead: 0 }, actual: { material: 450, labour: 0, overhead: 0 } },
    ],
    services: { estimated: 1200, actual: 720 }, freight: 300, expenses: 80,
  });
  assert.deepEqual(b.material, { estimated: 1500, actual: 1550, variance: 50 });
  assert.deepEqual(b.services, { estimated: 1200, actual: 720, variance: -480 });
  assert.deepEqual(b.freight, { estimated: null, actual: 300, variance: null });
  assert.deepEqual(b.expenses, { estimated: null, actual: 80, variance: null });
  assert.deepEqual(b.total, { estimated: 3000, actual: 1550 + 150 + 110 + 720 + 300 + 80, variance: 2910 - 3000 });
});

test('order: profit counts direct costs; estimate counts committed services; nothing booked → no profit', () => {
  const wo = (planned, actual, status = 'COMPLETED') => ({ plannedCost: planned, actualCost: actual, status });
  const f = soFigures({ orderValue: 10000, invoiced: 10000, fullyInvoiced: true, workOrders: [wo(6000, 6500)], direct: { services: 720, freight: 300, expenses: 80 }, committed: 1200 });
  assert.equal(f.actualCost, 6500 + 1100);
  assert.equal(f.directCost, 1100);
  assert.equal(f.plannedCost, 7200);
  assert.equal(f.profit, 10000 - 7600);
  assert.equal(f.costedWorkOrders, 1);

  /* Direct cost alone (a service on an order whose work order has not started) still counts as cost. */
  const svcOnly = soFigures({ orderValue: 5000, invoiced: 0, fullyInvoiced: false, workOrders: [wo(3000, 0, 'RELEASED')], direct: { services: 500 } });
  assert.equal(svcOnly.costStarted, true);
  assert.equal(svcOnly.profit, 4500);

  /* Defaults keep the old figures (callers that pass no direct costs). */
  const old = soFigures({ orderValue: 1000, invoiced: 1000, fullyInvoiced: true, workOrders: [wo(800, 900)] });
  assert.equal(old.actualCost, 900);
  assert.equal(old.directCost, 0);
  assert.equal(old.plannedCost, 800);
  const none = soFigures({ orderValue: 1000, invoiced: 0, fullyInvoiced: false, workOrders: [] });
  assert.equal(none.profit, null);
});

test('work-order profit: the actual overhead comes from the costing page when given, else the flat %', () => {
  const given = profitFigures({ revenue: 1000, invoiced: 0, plannedMaterial: 400, plannedLabour: 100, actualMaterial: 400, actualLabour: 100, actualOverheadAmount: 30, overheadPct: 10 });
  assert.equal(given.actual.overhead, 30);
  assert.equal(given.actual.total, 530);
  const flat = profitFigures({ revenue: 1000, invoiced: 0, plannedMaterial: 400, plannedLabour: 100, actualMaterial: 400, actualLabour: 100, overheadPct: 10 });
  assert.equal(flat.actual.overhead, 50);
  assert.equal(flat.actual.total, 550);
});

test('missing data: each gap named, with severity', () => {
  const so = { status: 'CONFIRMED' };
  const codes = (x) => x.map((m) => m.code);
  const noWo = missingData({ so, workOrders: [], design: null, fullyInvoiced: false, invoiced: 0 });
  assert.deepEqual(codes(noWo), ['NO_WORK_ORDER', 'NO_DESIGN_COST', 'NOT_INVOICED']);
  assert.equal(noWo[0].severity, 'warn');

  const gaps = missingData({
    so,
    design: { basis: 'AWAITING_APPROVAL', round: 2 },
    workOrders: [
      { number: 'WO-1', status: 'IN_PROGRESS', producedQty: 0, materialIssued: false, zeroCostIssues: [], unratedLabourEntries: 1, unratedMinutes: 30, labourEntries: 1, sheetStatus: 'NOT_STARTED' },
      { number: 'WO-2', status: 'COMPLETED', producedQty: 2, materialIssued: true, zeroCostIssues: ['RM-A'], unratedLabourEntries: 0, labourEntries: 0, sheetStatus: 'FINAL' },
    ],
    services: { rows: [{ number: 'PO-9', draft: false, pending: 2, unbilled: 240 }] },
    freight: { rows: [{}], withoutFreight: 1 },
    fullyInvoiced: false, invoiced: 500,
    money: { invoiceBalance: 500 },
  });
  assert.deepEqual(codes(gaps), ['DESIGN_COST_NOT_APPROVED', 'NO_COST_SHEET', 'MATERIAL_NOT_ISSUED', 'UNRATED_LABOUR', 'ZERO_COST_ISSUE', 'NO_LABOUR_BOOKED', 'SERVICE_NOT_BILLED', 'SERVICE_OPEN', 'NO_FREIGHT_RECORDED', 'PARTLY_INVOICED', 'UNPAID']);

  const clean = missingData({ so, design: { basis: 'APPROVED', round: 1 }, workOrders: [{ number: 'WO-3', status: 'COMPLETED', materialIssued: true, zeroCostIssues: [], unratedLabourEntries: 0, labourEntries: 3, sheetStatus: 'FINAL' }], fullyInvoiced: true, invoiced: 1000, money: { invoiceBalance: 0 } });
  assert.deepEqual(clean, []);
});
