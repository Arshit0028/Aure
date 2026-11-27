import test from 'node:test';
import assert from 'node:assert/strict';
import { deskFor, readinessOf, productionOnPlan, ownerSince, cleanAutomationSettings, handOverOnFreeze, DEFAULT_AUTOMATION } from '../../src/services/orderAutomation.js';

/*
 * Round 110: automation from sales to dispatch. Whose step it is, when an order is ready for the
 * next desk, the settings, and the hand-over on freeze — who decides what does not change.
 */

test('each step goes to the desk that owns it; Sales steps to the salesperson', () => {
  const at = (code, department, go) => deskFor({ code, department, go }, {});
  assert.deepEqual(
    [at('O2C-106', 'Sales'), at('O2C-201', 'Design'), at('O2C-304', 'Management'), at('O2C-401', 'Production'), at('O2C-402', 'Store'), at('O2C-405', 'Purchase'), at('O2C-406', 'Quality / Store'), at('O2C-501', 'Production'), at('O2C-503', 'Quality')]
      .map((d) => `${d.desk}:${d.permission}`),
    ['Sales:sales.update', 'Design:design.update', 'Management:approvals.approve', 'Production:production.update', 'Store:inventory.update', 'Purchase:purchase.update', 'Quality:quality.update', 'Production:production.update', 'Quality:quality.update'],
  );
  assert.equal(at('O2C-106', 'Sales').toOwner, true);
  assert.equal(at('O2C-201', 'Design').toOwner, false);
  assert.equal(at('O2C-304', 'Management').action, 'Approve or return the order\'s costing and margin');
  assert.equal(at('O2C-402', 'Store', { label: 'Check material for WO/1', perm: ['inventory.update', 'production.update'] }).action, 'Check material for WO/1');
  /* No work order yet: the way to do the drawing step is Production opening the work order. */
  const noWo = at('O2C-205', 'Design', { label: 'Open the work order for this order', perm: ['production.create'] });
  assert.equal(noWo.desk, 'Production');
  assert.equal(noWo.phase, 'ENGINEERING');
});

test('the release for dispatch is Sales\'; after a shipment exists, the shipment\'s reminders take over', () => {
  const s601 = { code: 'O2C-601', department: 'Sales / Dispatch' };
  const pending = deskFor(s601, { dispatchDecision: 'PENDING' });
  assert.equal(pending.desk, 'Sales'); assert.equal(pending.toOwner, true); assert.equal(pending.phase, 'DISPATCH');
  assert.equal(deskFor(s601, { dispatchDecision: 'HOLD' }), null, 'a hold is a decision, not a waiting step');
  assert.equal(deskFor(s601, { dispatchDecision: 'NO' }), null);
  assert.equal(deskFor(s601, { dispatchDecision: 'YES', hasShipment: true }), null);
  assert.equal(deskFor({ code: 'O2C-601', department: 'Sales / Dispatch', go: { label: 'Create the shipment', perm: ['dispatch.create'] } }, { dispatchDecision: 'YES' }).desk, 'Dispatch');
  for (const code of ['O2C-602', 'O2C-603', 'O2C-604', 'O2C-605', 'O2C-701', 'O2C-703', 'O2C-707']) assert.equal(deskFor({ code, department: 'Dispatch' }, {}), null, code);
  assert.equal(deskFor({ code: 'O2C-505', department: 'Quality / Dispatch' }, { hasShipment: true }), null, 'packing a shipment is the shipment\'s');
  assert.equal(deskFor({ code: 'O2C-505', department: 'Quality / Dispatch' }, {}).desk, 'Quality', 'final inspection before any shipment');
  /* Inspected, nothing to pack yet: the step's way names Sales (release) or Dispatch (shipment), on the release clock. */
  const rel = deskFor({ code: 'O2C-505', department: 'Quality / Dispatch', go: { label: 'Release the order for dispatch', perm: ['sales.update'] } }, { dispatchDecision: 'PENDING' });
  assert.deepEqual([rel.desk, rel.phase, rel.toOwner], ['Sales', 'DISPATCH', true]);
  const shp = deskFor({ code: 'O2C-505', department: 'Quality / Dispatch', go: { label: 'Create the shipment', perm: ['dispatch.create', 'dispatch.update'] } }, { dispatchDecision: 'YES' });
  assert.deepEqual([shp.desk, shp.phase, shp.toOwner], ['Dispatch', 'DISPATCH', false]);
  assert.equal(deskFor({ code: 'NOPE' }, {}), null);
  assert.equal(deskFor({ code: 'O2C-401', department: 'Production' }, { enforced: false }), null, 'confirmed before go-live: tracked, not chased');
});

test('ready for dispatch: Sales while unreleased, Dispatch once released, nobody on hold', () => {
  const line = (over = {}) => ({ releasedToFg: 3, remaining: 5, planned: 0, available: 0, woOpen: [{ open: 3 }], ...over });
  assert.deepEqual(readinessOf({ salesDecision: 'PENDING', lines: [line()], totals: { available: 0 } }), { kind: 'RELEASE', desk: 'Sales', qty: 3, released: 3 });
  assert.equal(readinessOf({ salesDecision: 'PENDING', lines: [line({ woOpen: [{ open: 0 }] })], totals: {} }), null, 'nothing in FG for it yet');
  assert.equal(readinessOf({ salesDecision: 'PENDING', lines: [line({ remaining: 2, planned: 2 })], totals: {} }), null, 'all already planned');
  assert.deepEqual(readinessOf({ salesDecision: 'YES', lines: [line({ available: 2 })], totals: { available: 2 } }), { kind: 'SHIP', desk: 'Dispatch', qty: 2, released: 3 });
  assert.equal(readinessOf({ salesDecision: 'YES', lines: [line()], totals: { available: 0 } }), null, 'released but nothing can go yet');
  assert.equal(readinessOf({ salesDecision: 'HOLD', lines: [line()], totals: { available: 3 } }), null);
});

test('settings are checked and keep what was not changed', () => {
  const s = cleanAutomationSettings({ reminders: { afterHours: { PRODUCTION: '96', NOPE: 1 }, stopAfterReminders: 3 } });
  assert.equal(s.reminders.afterHours.PRODUCTION, 96);
  assert.equal(s.reminders.afterHours.SALES, DEFAULT_AUTOMATION.reminders.afterHours.SALES);
  assert.equal(s.reminders.afterHours.NOPE, undefined);
  assert.equal(s.reminders.stopAfterReminders, 3);
  assert.equal(s.productionHandoverOnFreeze, true);
  assert.equal(s.readyForDispatchNotices, true);
  const t = cleanAutomationSettings({ productionHandoverOnFreeze: false }, s);
  assert.equal(t.productionHandoverOnFreeze, false);
  assert.equal(t.reminders.afterHours.PRODUCTION, 96, 'a later change keeps the earlier ones');
  assert.throws(() => cleanAutomationSettings({ reminders: { afterHours: { SALES: 0 } } }), /from 1 to 2000/);
  assert.throws(() => cleanAutomationSettings({ reminders: { repeatEveryHours: '' } }), /Repeat every/);
  assert.throws(() => cleanAutomationSettings({ reminders: { ignoreOlderThanDays: 400 } }), /Leave alone after/);
});

test('a step that changes hands starts the new desk\'s clock', () => {
  const now = new Date('2026-11-27T10:00:00Z');
  const t1 = new Date('2026-11-25T08:00:00Z');
  const t2 = new Date('2026-11-26T08:00:00Z');
  /* First seen: the step's own clock (when the derivation saw it become current). */
  assert.deepEqual(ownerSince({ key: 'O2C-505|Quality', code: 'O2C-505', current: { code: 'O2C-505', since: t1 }, stepOwner: null, now }), { since: t1, changed: true });
  /* Seen before: unchanged. */
  assert.deepEqual(ownerSince({ key: 'O2C-505|Quality', code: 'O2C-505', current: { code: 'O2C-505', since: t1 }, stepOwner: { key: 'O2C-505|Quality', since: t2 }, now }), { since: t2, changed: false });
  /* Same step, new desk (inspected; now Sales' release): from now, not from when the step began. */
  assert.deepEqual(ownerSince({ key: 'O2C-505|Sales', code: 'O2C-505', current: { code: 'O2C-505', since: t1 }, stepOwner: { key: 'O2C-505|Quality', since: t1 }, now }), { since: now, changed: true });
  /* A new step: from when it became current. */
  assert.deepEqual(ownerSince({ key: 'O2C-601|Dispatch', code: 'O2C-601', current: { code: 'O2C-601', since: t2 }, stepOwner: { key: 'O2C-505|Sales', since: t1 }, now }), { since: t2, changed: true });
});

test('production is not chased before its planned end', () => {
  const now = new Date('2026-11-27T10:00:00Z');
  const ahead = new Date('2026-11-30T00:00:00Z');
  const past = new Date('2026-11-26T00:00:00Z');
  assert.equal(productionOnPlan([{ productionStage: 'IN_PRODUCTION', plannedEnd: ahead }], now), true);
  assert.equal(productionOnPlan([{ productionStage: 'IN_PRODUCTION', plannedEnd: past }], now), false, 'past its planned end');
  assert.equal(productionOnPlan([{ productionStage: 'IN_PRODUCTION' }], now), false, 'no plan: chased by the clock');
  assert.equal(productionOnPlan([{ productionStage: 'IN_PRODUCTION', plannedEnd: ahead }, { productionStage: 'COMPLETED', plannedEnd: past }], now), true, 'a built one does not count');
  assert.equal(productionOnPlan([], now), false);
});

test('hand-over on freeze: only when switched on, frozen and not yet handed over', () => {
  const on = { productionHandoverOnFreeze: true };
  assert.equal(handOverOnFreeze(on, { freeze: { at: new Date() }, productionHandover: {} }), true);
  assert.equal(handOverOnFreeze(on, { freeze: { at: new Date() }, productionHandover: { at: new Date() } }), false);
  assert.equal(handOverOnFreeze(on, { freeze: {}, productionHandover: {} }), false);
  assert.equal(handOverOnFreeze({ productionHandoverOnFreeze: false }, { freeze: { at: new Date() }, productionHandover: {} }), false);
});
