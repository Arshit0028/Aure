import { test } from 'node:test';
import assert from 'node:assert/strict';
import { journeyOf, journeyOfCode, JOURNEY } from '../../src/services/o2c/journey.js';
import { designStepOf } from '../../src/services/o2c/queues.js';
import { shopfloorOf, floorsFor } from '../../src/services/shopfloors.js';
import { soFigures, designBaselineOf } from '../../src/services/soProfit.js';
import { STAGES } from '../../src/services/o2c/stages.js';

/* A derived order (derive.js deriveOne shape) with every step at `status` unless overridden. */
const derived = (overrides = {}, current = 'O2C-101', extra = {}) => ({
  order: { status: 'CONFIRMED' }, enforced: true,
  current: { code: current, name: '', department: '', status: 'IN_PROGRESS' },
  stages: STAGES.map((s) => ({ code: s.code, name: s.name, status: overrides[s.code] || 'WAITING', at: null })),
  attention: [], ...extra,
});

test('every O2C step rolls up into exactly one of the eight journey stages', () => {
  assert.equal(JOURNEY.length, 8);
  for (const s of STAGES) {
    const hits = JOURNEY.filter((j) => j.codes(Number(s.code.slice(4))));
    assert.equal(hits.length, 1, `${s.code} belongs to ${hits.map((h) => h.key).join(', ') || 'none'}`);
  }
  assert.equal(journeyOfCode('O2C-110'), 'SO_RECEIVED');
  assert.equal(journeyOfCode('O2C-309'), 'DESIGN');
  assert.equal(journeyOfCode('O2C-501'), 'PRODUCTION');
  assert.equal(journeyOfCode('O2C-505'), 'QUALITY');
  assert.equal(journeyOfCode('O2C-603'), 'INVOICE');
  assert.equal(journeyOfCode('O2C-604'), 'DISPATCH');
  assert.equal(journeyOfCode('O2C-706'), 'PAYMENT');
  assert.equal(journeyOfCode('O2C-707'), 'CLOSED');
});

test('journey stage status: done, attention, in progress, waiting, not recorded', () => {
  const sales = Object.fromEntries(STAGES.filter((s) => Number(s.code.slice(4)) <= 110).map((s) => [s.code, 'DONE']));
  const j = journeyOf(derived({ ...sales, 'O2C-104': 'NOT_TAKEN', 'O2C-201': 'DONE', 'O2C-202': 'ATTENTION' }, 'O2C-202'));
  const by = Object.fromEntries(j.stages.map((s) => [s.key, s.status]));
  assert.equal(j.current, 'DESIGN');
  assert.equal(by.SO_RECEIVED, 'DONE', 'a branch not taken does not hold a stage open');
  assert.equal(by.DESIGN, 'ATTENTION');
  assert.equal(by.PRODUCTION, 'WAITING');
  const skipped = journeyOf(derived(Object.fromEntries(STAGES.filter((s) => Number(s.code.slice(4)) <= 110).map((s) => [s.code, 'SKIPPED'])), 'O2C-201'));
  assert.equal(skipped.stages[0].status, 'SKIPPED');
  assert.equal(skipped.stages[1].status, 'IN_PROGRESS', 'the stage the order is at reads in progress');
});

test('design step: Sales has not handed over → not with Design; then new, review, BOM before drawings', () => {
  assert.equal(designStepOf(derived({}, 'O2C-110'), { designHandover: {} }), null);
  const lc = { designHandover: { at: new Date() } };
  assert.equal(designStepOf(derived({}, 'O2C-201'), lc), 'NEW');
  const ack = { designHandover: { at: new Date(), acknowledgedAt: new Date() } };
  assert.equal(designStepOf(derived({ 'O2C-201': 'IN_PROGRESS' }, 'O2C-201'), ack), 'REVIEW');
  const reviewed = { 'O2C-201': 'DONE', 'O2C-202': 'DONE', 'O2C-203': 'NOT_TAKEN', 'O2C-204': 'NOT_TAKEN' };
  assert.equal(designStepOf(derived({ ...reviewed, 'O2C-205': 'IN_PROGRESS', 'O2C-206': 'IN_PROGRESS' }, 'O2C-205'), ack), 'BOM');
  assert.equal(designStepOf(derived({ ...reviewed, 'O2C-205': 'IN_PROGRESS', 'O2C-206': 'DONE' }, 'O2C-205'), ack), 'DRAWINGS');
  const costed = { ...reviewed, 'O2C-205': 'DONE', 'O2C-206': 'DONE', 'O2C-301': 'DONE', 'O2C-302': 'DONE', 'O2C-303': 'DONE', 'O2C-305': 'NOT_TAKEN', 'O2C-306': 'NOT_TAKEN', 'O2C-307': 'NOT_TAKEN' };
  assert.equal(designStepOf(derived({ ...costed, 'O2C-304': 'IN_PROGRESS' }, 'O2C-304'), ack), 'APPROVAL');
  assert.equal(designStepOf(derived({ ...costed, 'O2C-304': 'DONE', 'O2C-308': 'IN_PROGRESS' }, 'O2C-308'), ack), 'FREEZE');
  assert.equal(designStepOf(derived({ ...costed, 'O2C-304': 'DONE', 'O2C-308': 'DONE', 'O2C-309': 'DONE' }, 'O2C-401'), ack), 'DONE');
});

test('an order confirmed before go-live is Design\'s only while it is at a design step', () => {
  const legacy = (cur, o = {}) => derived(o, cur, { enforced: false });
  assert.equal(designStepOf(legacy('O2C-501', { 'O2C-205': 'IN_PROGRESS' }), null), null);
  assert.equal(designStepOf(legacy('O2C-205', { 'O2C-205': 'IN_PROGRESS', 'O2C-206': 'DONE', 'O2C-201': 'SKIPPED', 'O2C-202': 'SKIPPED', 'O2C-203': 'NOT_TAKEN', 'O2C-204': 'NOT_TAKEN' }), null), 'DRAWINGS');
});

test('shop floor from the Product Master group; managers and unassigned users see every floor', () => {
  const p = (category, group) => ({ category, specSheet: group ? [{ label: 'Group', value: group }] : [] });
  assert.equal(shopfloorOf(p('MV (HT) Panel')).key, 'HT_PANEL');
  assert.equal(shopfloorOf(p('', 'D – LV (LT) Panel')).key, 'LT_PANEL');
  assert.equal(shopfloorOf(p('Transformer')).key, 'TRANSFORMER');
  assert.equal(shopfloorOf(p('Medical Equipment')).key, 'MEDICAL');
  /* Seven product lines (round 63): CSS, Bus Duct and Powder Coating have floors of their own. */
  assert.equal(shopfloorOf(p('Bus Duct')).key, 'BUS_DUCT');
  assert.equal(shopfloorOf(p('Compact Sub-Station')).key, 'CSS');
  assert.equal(shopfloorOf(p('', 'G – Powder Coating')).key, 'POWDER_COATING');
  assert.equal(shopfloorOf(p('Copper strip')).key, 'OTHER');
  assert.equal(shopfloorOf(null).key, 'OTHER');
  const user = (perms, shopfloors) => ({ permissionSet: new Set(perms), shopfloors });
  assert.deepEqual(floorsFor(user(['production.update'], ['HT_PANEL'])), ['HT_PANEL']);
  assert.equal(floorsFor(user(['production.update'], [])), null, 'none assigned = every floor');
  assert.equal(floorsFor(user(['production.approve'], ['HT_PANEL'])), null, 'a production manager sees every floor');
  assert.deepEqual(floorsFor(user(['production.read'], ['ROOF', 'MEDICAL'])), ['MEDICAL'], 'unknown keys are ignored');
  assert.deepEqual(floorsFor(user(['production.read'], ['OTHER'])).sort(), ['BUS_DUCT', 'CSS', 'OTHER'], '"Other" given before keeps CSS and Bus Duct, which it covered then');
});

test('SO profit against the design baseline: only an approved round is a baseline', () => {
  const lc = { costing: { rounds: [{ round: 1, status: 'REJECTED', totalCost: 900 }, { round: 2, status: 'APPROVED', totalCost: 800, decidedByName: 'M' }, { round: 3, status: 'SUBMITTED', totalCost: 850 }] } };
  assert.equal(designBaselineOf(lc).basis, 'APPROVED');
  assert.equal(designBaselineOf(lc).totalCost, 800);
  assert.equal(designBaselineOf({ costing: { rounds: [{ round: 1, status: 'SUBMITTED', totalCost: 850 }] } }).basis, 'AWAITING_APPROVAL');
  assert.equal(designBaselineOf({}), null);

  const wo = (actualCost, status = 'COMPLETED') => ({ plannedCost: 0, actualCost, status });
  const f = soFigures({ orderValue: 1000, invoiced: 1000, fullyInvoiced: true, workOrders: [wo(900)], design: { totalCost: 800, basis: 'APPROVED' } });
  assert.equal(f.expectedProfit, 200);
  assert.equal(f.expectedMarginPct, 20);
  assert.equal(f.costVariance, 100, 'over the design cost');
  assert.equal(f.costVariancePct, 12.5);
  assert.equal(f.profit, 100);
  assert.equal(f.marginPct, 10);
  assert.equal(f.costComplete, true);

  const waiting = soFigures({ orderValue: 1000, invoiced: 0, fullyInvoiced: false, workOrders: [wo(300, 'IN_PROGRESS')], design: { totalCost: 850, basis: 'AWAITING_APPROVAL' } });
  assert.equal(waiting.expectedProfit, null, 'no baseline until management approves');
  assert.equal(waiting.costVariance, null);
  assert.equal(waiting.costComplete, false);
  const none = soFigures({ orderValue: 1000, invoiced: 0, fullyInvoiced: false, workOrders: [] });
  assert.equal(none.designCost, null);
});
