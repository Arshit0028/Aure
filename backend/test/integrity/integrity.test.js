import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deploymentOf, analyzePlantAccess, gstinCheckChar, gstinProblem, toStateCode, storedSplit, expectedSplit,
  fyStart, parseNumber, analyzeNumbering, workOrderDrift, INFO_CODES, derivedLineStatus, jobDrift,
  entryNeedsLedger, duplicateGroups, balanceDrift, ledgerKey, duplicateIssues,
} from '../../src/seed/lib/integrity.js';
import { planMerge, planMirror } from '../../src/seed/migratePlantAccess.js';

const STATES = { '02': 'Himachal Pradesh', '03': 'Punjab', '06': 'Haryana', '07': 'Delhi', '21': 'Odisha', '27': 'Maharashtra' };

test('deployment: standalone vs replica set', () => {
  assert.equal(deploymentOf({ isWritablePrimary: true }).transactions, false);
  assert.equal(deploymentOf({ setName: 'rs0' }).kind, 'replica set "rs0"');
  assert.equal(deploymentOf({ msg: 'isdbgrid' }).transactions, true);
});

test('GSTIN: check digit and format', () => {
  assert.equal(gstinCheckChar('27AAPFU0939F1Z'), 'V');
  assert.equal(gstinProblem('27AAPFU0939F1ZV'), null);
  assert.equal(gstinProblem('02AAGCN9428C1ZP'), null);
  assert.equal(gstinProblem('02ABCDE1234F1Z5'), 'check digit wrong'); // the seed placeholder on NEMR001
  assert.equal(gstinProblem('GST0002123'), 'not a GSTIN (format)'); // NILS002's plant setup value
  assert.equal(gstinProblem(''), 'missing');
});

test('place of supply → state code', () => {
  assert.equal(toStateCode('02', STATES), '02');
  assert.equal(toStateCode('2', STATES), '02');
  assert.equal(toStateCode('02-Himachal Pradesh', STATES), '02');
  assert.equal(toStateCode('Himachal Pradesh', STATES), '02');
  assert.equal(toStateCode('ORISSA', STATES), '21');
  assert.equal(toStateCode('New Delhi', STATES), '07');
  assert.equal(toStateCode('03AAAAA0000A1Z5', STATES), '03');
  assert.equal(toStateCode('Solan', STATES), null); // a district is not a state
});

test('GST split: stored vs expected', () => {
  assert.equal(storedSplit({ cgstTotal: 9, igstTotal: 0 }), 'INTRA');
  assert.equal(storedSplit({ soBilling: { gst: { cgst: 0, igst: 18 } } }), 'INTER');
  assert.equal(storedSplit({ lines: [{ cgst: 4.5 }, { cgst: 4.5 }] }), 'INTRA');
  assert.equal(storedSplit({ cgstTotal: 9, igstTotal: 18 }), 'MIXED');
  assert.equal(storedSplit({}), null);
  assert.equal(expectedSplit('02', '02'), 'INTRA');
  assert.equal(expectedSplit('02', '03'), 'INTER');
  assert.equal(expectedSplit(null, '03'), null);
});

test('financial year (April, IST) and number parsing', () => {
  assert.equal(fyStart('2026-03-31T18:30:00Z'), 2026); // 1 April 2026, 00:00 IST
  assert.equal(fyStart('2026-03-31T18:29:00Z'), 2025); // 31 March 2026, 23:59 IST
  assert.deepEqual(parseNumber('INV/2026/0001'), { series: 'INV/2026/', seq: 1, year: 2026, fyToken: false });
  assert.equal(parseNumber('NLG/2627/00001').year, 2026);
  assert.equal(parseNumber('NLG/2627/00001').fyToken, true);
  assert.equal(parseNumber('INV/NEMR001/2026-27/0004').year, 2026);
  assert.equal(parseNumber('INV/2021/0001').fyToken, false); // a calendar year, not FY 2020-21
  assert.equal(parseNumber('WO/0001').year, null);
  assert.equal(parseNumber('DRAFT'), null);
});

test('numbering: shared series, calendar-year numbers, 16 characters', () => {
  const docs = [
    { number: 'INV/2026/0001', plant: 'A', date: '2026-10-01' },
    { number: 'INV/2026/0002', plant: 'B', date: '2026-10-02' },
    { number: 'INV/2026/0003', plant: 'A', date: '2026-02-10' }, // FY 2025-26
    { number: 'NLG/2627/00001', plant: 'B', date: '2026-10-05' }, // plant series, FY token — fine
    { number: 'INV/NEMR001/2026-27/0001', plant: 'A', date: '2026-10-06' }, // 24 characters
  ];
  const a = analyzeNumbering(docs, { gstDocument: true, plantCodeOf: (p) => p });
  assert.equal(a.sharedSeries.length, 1);
  assert.deepEqual(a.sharedSeries[0].plants, { A: 2, B: 1 });
  assert.equal(a.yearNotFy, 1);
  assert.equal(a.tooLong, 1);
  assert.equal(analyzeNumbering(docs, { gstDocument: false }).tooLong, 0);
});

test('work order drift', () => {
  const codes = (wo, f) => workOrderDrift(wo, f).map(([c]) => c);
  assert.deepEqual(codes({ status: 'COMPLETED', productionStage: 'IN_PRODUCTION', quantity: 1 }, { good: 1 }), ['DONE_EARLY']);
  assert.deepEqual(codes({ status: 'IN_PROGRESS', productionStage: 'CLOSED', quantity: 1 }, { good: 1, invoiced: true, shipped: true }), ['CLOSED_OPEN']);
  assert.deepEqual(codes({ status: 'COMPLETED', productionStage: 'INSPECTION', quantity: 2 }, { good: 1 }), ['SHORT_OUTPUT']);
  assert.ok(INFO_CODES.has('SHORT_OUTPUT')); // completing short is allowed — reported, not counted
  assert.deepEqual(codes({ status: 'COMPLETED', productionStage: 'QC_PASSED', quantity: 1 }, { good: 1, invoiced: true }), ['INVOICED_EARLY']);
  assert.deepEqual(codes({ status: 'COMPLETED', productionStage: 'INVOICING', quantity: 1 }, { good: 1, invoiced: true, shipped: true }), ['SHIPPED_OPEN']);
  assert.deepEqual(codes({ status: 'CANCELLED', productionStage: 'ENGINEERING', quantity: 1 }), ['CANCEL']);
  assert.deepEqual(codes({ status: 'COMPLETED', productionStage: 'CLOSED', quantity: 1 }, { good: 1, invoiced: true, shipped: true }), []);
});

test('sales order line status from facts', () => {
  const lines = [{ _id: 'a', quantity: 2 }, { _id: 'b', quantity: 1 }];
  assert.equal(derivedLineStatus(lines, () => 0), 'NOT_BILLED');
  assert.equal(derivedLineStatus(lines, (l) => (l._id === 'a' ? 2 : 0)), 'PARTIAL');
  assert.equal(derivedLineStatus(lines, (l) => l.quantity), 'BILLED');
  assert.equal(derivedLineStatus(lines, (l) => l.quantity, ['NOT_DELIVERED', 'PARTIAL', 'DELIVERED']), 'DELIVERED');
});

test('sales job against its work orders', () => {
  assert.deepEqual(jobDrift({ status: 'IN_PRODUCTION' }, [{ productionStage: 'CLOSED' }]), { stored: 'IN_PRODUCTION', expected: 'DONE' });
  assert.equal(jobDrift({ status: 'IN_PRODUCTION' }, [{ productionStage: 'IN_PRODUCTION' }, { productionStage: 'CLOSED' }]), null);
  assert.equal(jobDrift({ status: 'CANCELLED' }, [{ productionStage: 'CLOSED' }]), null);
  assert.equal(jobDrift({ status: 'ENGINEERING_PENDING' }, []), null);
});

test('production entries that must have ledger rows', () => {
  const wo = { operations: [{ seq: 10 }, { seq: 20 }] };
  assert.equal(entryNeedsLedger({ operationSeq: 10, okQty: 5 }, wo), false); // intermediate operation: nothing posts
  assert.equal(entryNeedsLedger({ operationSeq: 20, okQty: 5 }, wo), true);
  assert.equal(entryNeedsLedger({ operationSeq: 10, okQty: 0, scrapQty: 1 }, wo), true); // scrap always posts
  assert.equal(entryNeedsLedger({ okQty: 1 }, { operations: [] }), true); // no routing = final
  assert.equal(entryNeedsLedger({ operationSeq: 10, okQty: 1, isFinalOperation: true }, wo), true);
});

test('duplicates a unique index would refuse', () => {
  const g = duplicateGroups([
    { code: 'FG', plant: 'p1' }, { code: 'FG', plant: 'p2' }, { code: 'QUAR', plant: 'p1' }, { code: null },
  ], ['code']);
  assert.equal(g.length, 1);
  assert.equal(g[0].n, 2);
  assert.deepEqual(g[0].plants, ['p1', 'p2']);
  assert.equal(duplicateGroups([{ entityType: 'PO', entityId: 'x' }, { entityType: 'PO', entityId: 'y' }], ['entityType', 'entityId']).length, 0);
});

test('stock balance against the ledger', () => {
  const sums = new Map();
  for (const r of [{ item: 'i', warehouse: 'w', direction: 'IN', quantity: 3 }, { item: 'i', warehouse: 'w', batchNo: '', direction: 'OUT', quantity: 1 }]) {
    sums.set(ledgerKey(r), (sums.get(ledgerKey(r)) || 0) + (r.direction === 'OUT' ? -1 : 1) * r.quantity);
  }
  assert.equal(balanceDrift([{ item: 'i', warehouse: 'w', quantity: 2 }], sums).length, 0);
  assert.deepEqual(balanceDrift([{ item: 'i', warehouse: 'w', quantity: 5 }], sums), [{ key: 'i|w|', balance: 5, ledger: 2 }]);
  assert.equal(balanceDrift([{ item: 'j', warehouse: 'w', quantity: 0 }], sums).length, 0);
});

test('material issues written twice', () => {
  const t = new Date('2026-09-27T10:00:00Z').getTime();
  const issues = [
    { number: 'MI/1', workOrder: 'w', lines: [{ item: 'i', quantity: 2 }], createdAt: new Date(t) },
    { number: 'MI/2', workOrder: 'w', lines: [{ item: 'i', quantity: 2 }], createdAt: new Date(t + 120e3) },
    { number: 'MI/3', workOrder: 'w', lines: [{ item: 'i', quantity: 2 }], createdAt: new Date(t + 3600e3) }, // an hour later: a real second issue
    { number: 'MI/4', workOrder: 'w', lines: [{ item: 'i', quantity: 2 }], createdAt: new Date(t + 60e3), status: 'CANCELLED' },
  ];
  assert.deepEqual(duplicateIssues(issues), [{ issue: 'MI/2', twin: 'MI/1' }]);
});

test('plant access: stray vs runtime, and who is locked out', () => {
  const users = [{ _id: 'a', roles: ['rA'] }, { _id: 'u1', roles: ['rS'] }, { _id: 'u2', roles: ['rS'] }, { _id: 'u3', roles: ['rS'], isActive: false }];
  const r = analyzePlantAccess({
    runtime: [{ user: 'u1', plants: ['P1'] }],
    stray: [{ user: 'u1', plants: ['P1', 'P2'] }, { user: 'u2', plants: ['P2'] }],
    users, roleCodesOf: (u) => u.roles.map((x) => (x === 'rA' ? 'ADMIN' : 'SALES')), allRoles: ['ADMIN', 'MANAGEMENT'], strict: true,
  });
  assert.deepEqual(r.onlyInStray, ['u2']);
  assert.equal(r.differing.length, 1);
  assert.deepEqual(r.noRuntime.map((u) => u._id), ['u2']); // admin unrestricted, u3 inactive
  assert.equal(r.lockedOut.length, 1);
});

test('plant access merge never widens beyond what was assigned', () => {
  const plan = planMerge({
    stray: [
      { user: 'u1', plants: ['P1', 'P2'] }, // runtime has P1 → add P2
      { user: 'u2', plants: ['P2', 'GONE'], defaultPlant: 'GONE' }, // no runtime → create with P2 only
      { user: 'u3', plants: ['P1'] }, // inactive → skip
      { user: 'u4', allPlants: true }, // all plants → a decision, not automatic
      { user: 'u5', plants: ['P1'] }, // runtime already all plants
      { user: 'u6', plants: ['P1'] }, // runtime already has it
      { user: 'nobody', plants: ['P1'] },
    ],
    runtime: [{ user: 'u1', plants: ['P1'], defaultPlant: 'P1' }, { user: 'u5', allPlants: true }, { user: 'u6', plants: ['P1'] }],
    plantIds: ['P1', 'P2'],
    users: ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'].map((u) => ({ _id: u, email: `${u}@x`, isActive: u !== 'u3' })),
  });
  assert.deepEqual(plan.add, [{ user: 'u1', email: 'u1@x', plants: ['P2'], setDefault: null }]);
  assert.deepEqual(plan.create, [{ user: 'u2', email: 'u2@x', plants: ['P2'], defaultPlant: 'P2' }]);
  assert.deepEqual(plan.decide.map((d) => d.user), ['u4']);
  assert.deepEqual(plan.same.map((d) => d.user), ['u5', 'u6']);
  assert.deepEqual(plan.skip.map((d) => d.user).sort(), ['nobody', 'u3']);
});

test('user record display copy follows the runtime, never the other way', () => {
  const out = planMirror({
    userIds: ['n', 'm', 'a', 'gone'],
    runtime: [{ user: 'n', plants: ['P2'] }, { user: 'm', plants: ['P1'] }, { user: 'a', allPlants: true, plants: [] }],
    users: [{ _id: 'n', email: 'store.nils002@x', plants: ['P2', 'P1'] }, { _id: 'm', email: 'store.nemr001@x', plants: ['P1'] }, { _id: 'a', email: 'accounts@x', plants: ['P1'] }],
  });
  // only the NILS002 store user is corrected; matching rows and all-plants users are left alone
  assert.deepEqual(out, [{ user: 'n', email: 'store.nils002@x', from: ['P2', 'P1'], to: ['P2'] }]);
});
