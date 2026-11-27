import test from 'node:test';
import assert from 'node:assert/strict';
import { nextStep, milestones, waitedHours, transportMissing, stageOf, cleanReminderSettings, DEFAULT_REMINDER_SETTINGS } from '../../src/services/shipmentProcess.js';

/*
 * Round 109: where a shipment is, whose step it is and since when; the record of every step; the
 * reminder settings. The flow itself (round 108) is unchanged:
 * shipment → invoice (Accounts) → packing → clearance (challan) → gate → POD.
 */

const H = 3_600_000;
const t0 = new Date('2026-11-20T08:00:00Z');
const at = (h) => new Date(t0.getTime() + h * H);
const plan = (over = {}) => ({ origin: 'DISPATCH_PLAN', status: 'DRAFT', number: 'DRAFT-SHP/1', createdAt: at(0), ...over });
const transport = { mode: 'TRANSPORTER', transporter: 'Blue Dart', vehicleNumber: 'HR26AX0001', lrNumber: 'LR-1', lrDate: at(5), updatedAt: at(5) };

test('the next step walks the round-108 flow, each with its desk and when it started', () => {
  const sh = { status: 'APPROVED', createdAt: at(0) };
  let n = nextStep(sh, plan());
  assert.equal(n.key, 'INVOICE'); assert.equal(n.owner, 'Accounts'); assert.equal(n.permission, 'accounts.post'); assert.deepEqual(n.since, at(0));

  const posted = plan({ status: 'POSTED', number: 'INV/2026/1', postedAt: at(3), dispatchDetails: {} });
  n = nextStep(sh, posted);
  assert.equal(n.key, 'PACK'); assert.equal(n.owner, 'Dispatch'); assert.deepEqual(n.since, at(3));

  const packed = { ...sh, packing: { at: at(4) } };
  n = nextStep(packed, posted);
  assert.equal(n.key, 'TRANSPORT', 'packed but the invoice has no vehicle / LR: Accounts');
  assert.deepEqual(n.missing, ['vehicle', 'transporter', 'LR']);
  assert.deepEqual(n.since, at(4));

  n = nextStep(packed, { ...posted, dispatchDetails: transport });
  assert.equal(n.key, 'CLEAR'); assert.equal(n.owner, 'Dispatch'); assert.deepEqual(n.since, at(5), 'since the later of posting, packing and the transport');

  const out = { ...packed, status: 'POSTED', postedAt: at(6), clearance: { at: at(6) } };
  n = nextStep(out, posted);
  assert.equal(n.key, 'GATE'); assert.equal(n.permission, 'gate.update'); assert.deepEqual(n.since, at(6));

  n = nextStep({ ...out, gateOut: { at: at(7) } }, posted);
  assert.equal(n.key, 'POD'); assert.deepEqual(n.since, at(7));

  assert.equal(nextStep({ ...out, status: 'COMPLETED', deliveredAt: at(30) }, posted).key, 'DONE');
  assert.equal(nextStep({ status: 'CANCELLED', cancelledAt: at(2) }, plan()).key, 'CANCELLED');
});

test('the next step for older shipments: release, then the controls, or the challan when controls are off', () => {
  assert.equal(nextStep({ status: 'PENDING_APPROVAL', createdAt: at(0) }, null).key, 'RELEASE');
  assert.equal(nextStep({ status: 'APPROVED', createdAt: at(0) }, null, { controls: true }).key, 'PACK');
  assert.equal(nextStep({ status: 'APPROVED', createdAt: at(0), packing: { at: at(1) } }, null, { controls: true }).key, 'CLEAR');
  assert.equal(nextStep({ status: 'APPROVED', createdAt: at(0), packing: { at: at(1) }, clearance: { at: at(2) } }, null, { controls: true }).key, 'CHALLAN');
  assert.equal(nextStep({ status: 'APPROVED', createdAt: at(0) }, null, { controls: false }).key, 'CHALLAN');
  assert.equal(nextStep({ status: 'POSTED', postedAt: at(3) }, null, { controls: false }).key, 'POD', 'no gate step without the controls');
  assert.equal(nextStep({ status: 'APPROVED', createdAt: at(0) }, plan({ status: 'CANCELLED' }), { controls: false }).key, 'CHALLAN', 'a withdrawn invoice does not hold the shipment');
});

test('transport needed before clearance depends on the mode', () => {
  assert.deepEqual(transportMissing({ mode: 'OWN_VEHICLE', vehicleNumber: 'HR26AX1' }), []);
  assert.deepEqual(transportMissing({ mode: 'CUSTOMER_PICKUP' }), ['vehicle']);
  assert.deepEqual(transportMissing({ mode: 'TRANSPORTER', vehicleNumber: 'X', transporter: 'T', lrNumber: 'L' }), ['LR'], 'LR date too');
  assert.deepEqual(transportMissing(transport), []);
});

test('waited hours', () => {
  assert.equal(waitedHours({ since: at(0) }, at(5.25)), 5.3);
  assert.equal(waitedHours({ since: null }, at(5)), 0);
});

test('milestones: who and how long each step took; the clearance issues the challan for an invoiced plan', () => {
  const sh = {
    createdAt: at(0), status: 'COMPLETED', challanNumber: 'DC/2026/7',
    packing: { at: at(4), byName: 'Dispatch D', packingListNo: 'PL-1' },
    clearance: { at: at(6), byName: 'Dispatch D' }, postedAt: at(6),
    gateOut: { at: at(7.5), byName: 'Gate G', vehicleNumber: 'HR26AX0001' },
    deliveredAt: at(31.5), acknowledgement: { name: 'R. Kumar' },
  };
  const inv = plan({ status: 'POSTED', number: 'INV/2026/9', postedAt: at(3) });
  const ms = milestones(sh, inv, { CREATED: 'Dispatch D', INVOICE: 'Accounts A', DELIVERY: 'Dispatch D' });
  assert.deepEqual(ms.map((m) => m.key), ['CREATED', 'INVOICED', 'PACKED', 'CLEARED', 'GATE_OUT', 'DELIVERED']);
  assert.deepEqual(ms.map((m) => m.hoursAfterPrevious), [null, 3, 1, 2, 1.5, 24]);
  assert.deepEqual(ms.map((m) => m.by), ['Dispatch D', 'Accounts A', 'Dispatch D', 'Dispatch D', 'Gate G', 'Dispatch D']);
  assert.match(ms[1].label, /INV\/2026\/9/);
  assert.match(ms[3].label, /challan DC\/2026\/7 issued/);
  assert.match(ms[5].label, /received by R\. Kumar/);
  assert.ok(ms.every((m) => m.done && !m.skipped));
});

test('milestones: an older shipment has the challan as its own step; a step it went past is skipped, not waiting', () => {
  const ms = milestones({ createdAt: at(0), postedAt: at(2), challanNumber: 'DC/1', deliveredAt: at(20) }, null, {});
  assert.deepEqual(ms.map((m) => m.key), ['CREATED', 'PACKED', 'CLEARED', 'CHALLAN', 'GATE_OUT', 'DELIVERED']);
  assert.deepEqual(ms.filter((m) => m.skipped).map((m) => m.key), ['PACKED', 'CLEARED', 'GATE_OUT']);
  assert.equal(ms.find((m) => m.key === 'DELIVERED').hoursAfterPrevious, 18);
  const open = milestones({ createdAt: at(0) }, plan(), {});
  assert.ok(open.slice(1).every((m) => !m.done && !m.skipped), 'steps not reached yet are neither done nor skipped');
});

test('each audit entry is placed in its step by what was done', () => {
  const cases = [
    [{ action: 'CREATE', entityType: 'Shipment', message: 'Dispatch plan for SO/1: …' }, 'CREATED'],
    [{ action: 'SUBMIT', entityType: 'Shipment', message: 'Dispatch plan released — no approval on dispatch' }, 'RELEASED'],
    [{ action: 'CREATE', entityType: 'SalesInvoice', message: 'Sales invoice generated with dispatch plan' }, 'INVOICE'],
    [{ action: 'POST', entityType: 'SalesInvoice', message: 'Tax invoice INV/1 posted' }, 'INVOICE'],
    [{ action: 'UPDATE', entityType: 'Shipment', message: 'Tax invoice INV/1 posted by Accounts and attached — next: packing, then dispatch clearance' }, 'INVOICE'],
    [{ action: 'UPDATE', entityType: 'Shipment', message: 'Packed — packing list PL-1, 2 package(s)' }, 'PACKING'],
    [{ action: 'APPROVE', entityType: 'Shipment', message: 'Dispatch clearance given — delivery challan DC/1 issued' }, 'CLEARANCE'],
    [{ action: 'POST', entityType: 'Shipment', message: 'Dispatched against SO/1 on HR26AX1' }, 'CHALLAN'],
    [{ action: 'UPDATE', module: 'gate', entityType: 'Shipment', message: 'Left the gate on HR26AX1' }, 'GATE'],
    [{ action: 'UPDATE', entityType: 'Shipment', message: 'Delivery confirmed — received by R' }, 'DELIVERY'],
    [{ action: 'UPDATE', entityType: 'Shipment', message: 'Tracking: in transit at Agra' }, 'TRACKING'],
    [{ action: 'UPDATE', entityType: 'Shipment', message: 'Reminder 2 (escalated): Dispatch records the packing — waiting 9 h' }, 'REMINDER'],
    [{ action: 'CANCEL', entityType: 'Shipment', message: 'Dispatch plan cancelled — x' }, 'CANCELLED'],
  ];
  for (const [e, want] of cases) assert.equal(stageOf(e), want, e.message);
});

test('reminder settings are checked and keep what was not changed', () => {
  const s = cleanReminderSettings({ afterHours: { PACK: '2.25', NOPE: 1 }, repeatEveryHours: 6 });
  assert.equal(s.afterHours.PACK, 2.3);
  assert.equal(s.afterHours.INVOICE, DEFAULT_REMINDER_SETTINGS.afterHours.INVOICE);
  assert.equal(s.afterHours.NOPE, undefined);
  assert.equal(s.repeatEveryHours, 6);
  assert.equal(s.escalateAfterReminders, 2);
  assert.equal(s.stopAfterReminders, 6);
  assert.equal(s.ignoreOlderThanDays, 30);
  assert.throws(() => cleanReminderSettings({ ignoreOlderThanDays: 0 }), /Leave alone after/);
  assert.equal(cleanReminderSettings({ enabled: false }, s).afterHours.PACK, 2.3, 'a later change keeps the earlier ones');
  assert.throws(() => cleanReminderSettings({ afterHours: { GATE: 0 } }), /from 0\.5 to 720/);
  assert.throws(() => cleanReminderSettings({ repeatEveryHours: 'x' }), /Repeat every/);
  assert.throws(() => cleanReminderSettings({ stopAfterReminders: 0 }), /Stop after/);
});
