import test from 'node:test';
import assert from 'node:assert/strict';
import { unappliedOf, tieOut } from '../../src/services/ageing.js';
import { dayStartIST, dayEndIST } from '../../src/services/ledgerService.js';

test('money not yet applied ignores reversed allocations', () => {
  assert.equal(unappliedOf({ amount: 3000, allocations: [] }), 3000);
  assert.equal(unappliedOf({ amount: 3000, allocations: [{ amount: 2360 }] }), 640);
  assert.equal(unappliedOf({ amount: 3000, allocations: [{ amount: 2360, reversedAt: new Date() }, { amount: 1000 }] }), 2000);
  assert.equal(unappliedOf({ amount: 1360, allocations: [{ amount: 1360 }] }), 0);
});

test('ageing ties to the control account; a gap is reported, not hidden', () => {
  /* Advances larger than open invoices: customers are in credit, as the ledger says. */
  assert.deepEqual(tieOut({ openTotal: 2540, unapplied: 12374, ledgerBalance: -9834 }), { net: -9834, difference: 0 });
  assert.deepEqual(tieOut({ openTotal: 34156, unapplied: 1400, ledgerBalance: 32756 }), { net: 32756, difference: 0 });
  /* An opening balance journalled straight to 1200 shows as a difference. */
  assert.deepEqual(tieOut({ openTotal: 1000, unapplied: 0, ledgerBalance: 6000 }), { net: 1000, difference: 5000 });
  assert.equal(tieOut({ openTotal: 1000, unapplied: 0, ledgerBalance: null }).difference, null);
});

test('a report date is a whole India-time day, both ends included', () => {
  assert.equal(dayStartIST('2026-10-14').toISOString(), '2026-10-13T18:30:00.000Z');
  assert.equal(dayEndIST('2026-10-14').toISOString(), '2026-10-14T18:29:59.999Z');
  /* An entry at 11 pm IST on the "to" day is inside the range (it used to be cut at 05:30 IST). */
  const lateEntry = new Date('2026-10-14T23:00:00+05:30');
  assert.ok(lateEntry >= dayStartIST('2026-10-14') && lateEntry <= dayEndIST('2026-10-14'));
  /* A full timestamp passes through unchanged. */
  assert.equal(dayEndIST('2026-10-14T10:00:00.000Z').toISOString(), '2026-10-14T10:00:00.000Z');
});
