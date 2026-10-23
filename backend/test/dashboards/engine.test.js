import { test } from 'node:test';
import assert from 'node:assert/strict';
import { period, previous, readFilters, fold, words } from '../../src/services/dashboards/kit.js';
import { monthRange, ageMatch, flowStep, opStep, orders, workOrders, employees, invoices } from '../../src/services/dashboards/drills.js';
import { DEFS, catalogue, drillDown } from '../../src/services/dashboards/index.js';

const at = new Date('2026-10-22T06:30:00Z'); // 22 Oct 2026, 12:00 IST
const ctxOf = (query = {}, filters = {}) => ({ period: period(query, at), filters, has: () => true });

test('periods are India time and the trend shows at least six months', () => {
  const p = period({ preset: 'mtd' }, at);
  assert.equal(p.from.toISOString(), '2026-09-30T18:30:00.000Z');
  assert.equal(p.to.toISOString(), '2026-10-22T18:30:00.000Z', 'up to the end of today');
  assert.equal(p.months.length, 6);
  assert.equal(p.months.at(-1).key, '2026-10');
  const fy = period({ preset: 'fytd' }, at);
  assert.equal(fy.from.toISOString(), '2026-03-31T18:30:00.000Z', 'financial year from 1 April');
  const c = period({ preset: 'custom', from: '2026-01-05', to: '2026-02-10' }, at);
  assert.equal(c.label, '2026-01-05 to 2026-02-10');
  assert.equal(period({ preset: 'custom', from: '2026-02-10', to: '2026-01-05' }, at).preset, '12m', 'a reversed range falls back');
  assert.equal(period({ preset: 'nonsense' }, at).preset, '12m');
});

test('the comparison is the same days one period earlier', () => {
  const ctx = ctxOf({ preset: 'mtd' });
  const prev = previous(ctx).period;
  assert.equal(prev.from.toISOString(), '2026-08-31T18:30:00.000Z');
  assert.equal(prev.to.toISOString(), '2026-09-22T18:30:00.000Z');
});

test('filters are read only when declared and valid', () => {
  const def = { filters: ['customer', 'status'], statuses: [{ value: 'OPEN' }] };
  assert.deepEqual(readFilters(def, { customer: 'x'.repeat(24), status: 'OPEN', supplier: 'a'.repeat(24) }), { status: 'OPEN' }, 'a non-id customer and an undeclared supplier are dropped');
  assert.deepEqual(readFilters(def, { customer: 'a'.repeat(24), status: '$ne' }), { customer: 'a'.repeat(24) });
});

test('month keys and ageing buckets are whole IST days', () => {
  const m = monthRange('2026-04');
  assert.equal(m.start.toISOString(), '2026-03-31T18:30:00.000Z');
  assert.equal(m.end.toISOString(), '2026-04-30T18:30:00.000Z');
  const ctx = ctxOf();
  const b = ageMatch(ctx, 'D1_30').dueDate;
  assert.ok(b.$lte < ctx.period.today && b.$gte < b.$lte);
  assert.throws(() => ageMatch(ctx, 'D999'));
});

test('the production flow step comes from the stage and the next routing operation', () => {
  assert.equal(opStep('Core cutting'), 'CORE_CUTTING');
  assert.equal(opStep('HV/LV winding'), 'WINDING');
  assert.equal(opStep('Core and coil assembly'), 'ASSEMBLY', '"coil" is not oil filling');
  assert.equal(opStep('Coil winding'), 'WINDING');
  assert.equal(opStep('Oil filling'), 'OIL_VACUUM');
  assert.equal(opStep('Oil filling and vacuum drying'), 'OIL_VACUUM');
  assert.equal(opStep('Routine testing'), 'TESTING');
  assert.equal(opStep('Powder coat'), 'PAINTING');
  assert.equal(opStep('Packing'), 'PACKING');
  assert.equal(flowStep({ productionStage: 'MATERIAL_SHORTAGE' }), 'MATERIAL');
  assert.equal(flowStep({ productionStage: 'ENGINEERING' }), null, 'not yet on the floor');
  const ops = [{ seq: 10, name: 'Cut sheet and pipe', status: 'DONE' }, { seq: 20, name: 'Powder coat', status: 'PENDING' }];
  assert.equal(flowStep({ productionStage: 'IN_PRODUCTION', operations: ops }), 'PAINTING');
  assert.equal(flowStep({ productionStage: 'IN_PRODUCTION', operations: [] }), 'ASSEMBLY', 'no routing: on the floor');
  assert.equal(flowStep({ productionStage: 'IN_PRODUCTION', operations: ops.map((o) => ({ ...o, status: 'DONE' })) }), 'TESTING');
  assert.equal(flowStep({ productionStage: 'QC_PASSED' }), 'DISPATCH');
});

test('drill parameters are validated before they reach a query', async () => {
  const ctx = ctxOf();
  await assert.rejects(() => orders.match(ctx, { customer: 'not-an-id' }), /customer is not valid/);
  await assert.rejects(() => orders.match(ctx, { month: '2026-13x' }), /month is not valid/);
  await assert.rejects(() => workOrders.match(ctx, { step: 'NOPE' }), /step is not valid/);
  await assert.rejects(() => invoices.match(ctx, { customer: 'NONE' }), /customer is not valid/, '"not set" only where a drill allows it');
  const none = await employees.match(ctx, { department: 'NONE' });
  assert.ok(JSON.stringify(none).includes('"department":null'));
});

test('a month picked on a trend replaces the period for the view', async () => {
  const q = await invoices.match(ctxOf(), { view: 'all', month: '2026-04' });
  const s = JSON.stringify(q);
  assert.ok(s.includes('2026-03-31T18:30:00.000Z') && s.includes('2026-04-30T18:30:00.000Z'));
});

test('every dashboard is defined once, with permissions, and every drill it names exists', () => {
  const ids = DEFS.map((d) => d.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids.length, 22);
  for (const d of DEFS) {
    assert.ok(d.perms?.length, `${d.id} names its permissions`);
    for (const [k, dr] of Object.entries(d.drills || {})) {
      assert.ok(dr.model && dr.columns?.length && typeof dr.match === 'function' && typeof dr.row === 'function', `${d.id}.${k}`);
      for (const c of dr.columns) if (c.sort) assert.equal(typeof c.sort, 'string');
    }
  }
});

test('the catalogue and drill-downs follow the person\'s permissions', async () => {
  const user = (keys) => ({ _id: 'u1', permissionSet: new Set(keys) });
  assert.deepEqual(catalogue(user(['hr.read'])).map((d) => d.id), ['hr']);
  assert.ok(!catalogue(user(['sales.read'])).some((d) => d.id === 'command' || d.id === 'finance'));
  assert.ok(catalogue(user(['approvals.approve'])).some((d) => d.id === 'command'));
  await assert.rejects(() => drillDown('finance', 'invoices', { user: user(['sales.read']) }), /needs one of/);
  await assert.rejects(() => drillDown('sales', 'nope', { user: user(['sales.read']) }), /no such list/);
  await assert.rejects(() => drillDown('nope', 'x', { user: user(['sales.read']) }), /no such dashboard/);
});

test('small helpers', () => {
  assert.equal(words('PENDING_APPROVAL'), 'Pending approval');
  const f = fold([1, 2, 3, 4, 5].map((v) => ({ key: `k${v}`, label: `k${v}`, value: v, count: 1 })), 3);
  assert.equal(f.length, 3);
  assert.deepEqual(f.at(-1), { key: 'OTHERS', label: 'Others', value: 12, count: 3, noDrill: true });
});
