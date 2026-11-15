import test from 'node:test';
import assert from 'node:assert/strict';
import { demandByItem, returnAllocation } from '../../src/services/storeIssueService.js';
import { daysOverdue, isOverdue, startOfPlantDay, defaultDueDate, pendingOf, cleanSettings, dueFilter, DEFAULT_SETTINGS } from '../../src/services/gatePassReminders.js';

test('the same item on two lines is checked against stock as one quantity', () => {
  const d = demandByItem([{ item: 'a', quantity: 6 }, { item: 'b', quantity: 1 }, { item: 'a', quantity: 5, batchNo: 'B1' }]);
  assert.deepEqual(d.map((x) => [x.item, x.quantity]), [['a', 11], ['b', 1]]);
  assert.deepEqual([...d[0].batches], ['B1']);
});

test('a return goes back into the batches that left, oldest first, never beyond what each sent', () => {
  const allocs = [{ batchNo: 'GRN-1', quantity: 3, unitCost: 98, returnedQty: 1 }, { batchNo: 'GRN-2', quantity: 4, unitCost: 104, returnedQty: 0 }];
  const r = returnAllocation(allocs, 5);
  assert.deepEqual(r.parts.map((p) => [p.batchNo, p.quantity, p.unitCost]), [['GRN-1', 2, 98], ['GRN-2', 3, 104]]);
  assert.equal(r.unplaced, 0);
  assert.equal(returnAllocation(allocs, 7).unplaced, 1); // only 6 still out
});

test('overdue is counted in plant days: due today is not late, due yesterday is one day late', () => {
  const due = new Date('2026-10-28T00:00:00Z'); // 28 Oct
  assert.equal(daysOverdue(due, new Date('2026-10-28T18:00:00Z')), 0); // 23:30 IST on the 28th
  assert.equal(daysOverdue(due, new Date('2026-10-28T19:00:00Z')), 1); // 00:30 IST on the 29th
  assert.equal(daysOverdue(due, new Date('2026-11-07T06:00:00Z')), 10);
  assert.equal(startOfPlantDay(new Date('2026-10-29T03:00:00Z')).toISOString(), '2026-10-28T18:30:00.000Z');
  const gp = { type: 'RGP', status: 'POSTED', returnStatus: 'PARTIAL', expectedReturnDate: due };
  assert.equal(isOverdue(gp, new Date('2026-10-30T06:00:00Z')), true);
  assert.equal(isOverdue({ ...gp, returnStatus: 'RETURNED' }, new Date('2026-10-30T06:00:00Z')), false);
  assert.equal(isOverdue({ ...gp, type: 'NRGP' }, new Date('2026-10-30T06:00:00Z')), false);
  assert.equal(isOverdue({ ...gp, status: 'CANCELLED' }, new Date('2026-10-30T06:00:00Z')), false);
});

test('a blank return date is worked out from the reason\'s return days', () => {
  const d = defaultDueDate(new Date('2026-10-29T10:00:00+05:30'), 'JOB_WORK', DEFAULT_SETTINGS);
  assert.equal(d.days, 30);
  assert.equal(d.date.toISOString().slice(0, 10), '2026-11-28');
  assert.equal(defaultDueDate(new Date('2026-10-29T10:00:00+05:30'), 'CALIBRATION', cleanSettings({ defaultReturnDays: { CALIBRATION: 7 } })).date.toISOString().slice(0, 10), '2026-11-05');
});

test('settings are checked: whole numbers in range, only returnable reasons', () => {
  assert.equal(cleanSettings({ repeatEveryDays: '5' }).repeatEveryDays, 5);
  assert.throws(() => cleanSettings({ repeatEveryDays: 0 }), /Repeat every/);
  assert.throws(() => cleanSettings({ escalateAfterReminders: 2.5 }), /Escalate after/);
  assert.throws(() => cleanSettings({ defaultReturnDays: { SCRAP_SALE: 5 } }), /not a returnable-pass reason/);
  assert.throws(() => cleanSettings({ defaultReturnDays: { REPAIR: 400 } }), /1 to 365/);
  assert.equal(cleanSettings({}).enabled, true);
});

test('what is still out, line by line, with its book value', () => {
  const p = pendingOf({ lines: [{ _id: 'l1', item: { sku: 'X' }, quantity: 5, returnedQty: 2, unitCost: 10 }, { _id: 'l2', item: { sku: 'Y' }, quantity: 1, returnedQty: 1, unitCost: 5 }] });
  assert.deepEqual(p.map((l) => [l.sku, l.outstanding, l.value]), [['X', 3, 30]]);
});

test('a reminder is claimed only for posted, unreturned, overdue, unstopped RGPs whose next time has come', () => {
  const now = new Date('2026-10-29T06:00:00Z');
  const f = dueFilter(now, cleanSettings({ firstReminderAfterDays: 2 }));
  assert.equal(f.type, 'RGP'); assert.equal(f.status, 'POSTED');
  assert.deepEqual(f.returnStatus.$in, ['PENDING', 'PARTIAL']);
  assert.equal(f['reminder.stoppedAt'], null);
  /* due before the start of the plant day two days ago */
  assert.equal(f.expectedReturnDate.$lt.toISOString(), '2026-10-26T18:30:00.000Z');
  assert.deepEqual(f.$or, [{ 'reminder.nextAt': null }, { 'reminder.nextAt': { $lte: now } }]);
});
