import test from 'node:test';
import assert from 'node:assert/strict';
import { rateTrend } from '../../src/services/purchasePriceHistory.js';
import { reviewRight } from '../../src/services/procurementWorkflow.js';

const who = (id, ...perms) => ({ _id: id, permissionSet: new Set(perms) });

test('a purchase line against the last price paid: dearer red, cheaper green, same, or nothing to compare', () => {
  assert.deepEqual(rateTrend(375, { rate: 350 }), { trend: 'HIGHER', delta: 25, deltaPct: 7.1 });
  assert.deepEqual(rateTrend(340, 350), { trend: 'LOWER', delta: -10, deltaPct: -2.9 });
  assert.equal(rateTrend(350.004, 350).trend, 'SAME', 'within half a paisa is the same price');
  assert.equal(rateTrend(350, null).trend, 'NONE', 'never bought before');
  assert.equal(rateTrend(0, 350).trend, 'NONE', 'no rate typed yet');
});

test('who reviews a purchase requisition: its buyer or the purchase manager once it is assigned — not every buyer', () => {
  const mr = { number: 'MR/1', assignment: { to: 'b1', toName: 'Brij' } };
  assert.equal(reviewRight(mr, who('b1', 'purchase.create', 'purchase.update')).as, 'ASSIGNEE');
  const other = reviewRight(mr, who('b2', 'purchase.create', 'purchase.update'));
  assert.equal(other.ok, false, 'another buyer on the desk does not decide it');
  assert.match(other.reason, /assigned to Brij/);
  assert.equal(reviewRight(mr, who('m1', 'purchase.approve')).as, 'MANAGER');
  assert.equal(reviewRight(mr, who('a1', 'admin.update')).as, 'ADMIN');
  const open = { number: 'MR/2' };
  assert.equal(reviewRight(open, who('b2', 'purchase.update')).as, 'DESK', 'unassigned: the desk takes it');
  assert.equal(reviewRight(open, who('s1', 'inventory.update')).ok, false, 'the store never reviews');
  assert.equal(reviewRight(open, who('b3', 'purchase.create')).ok, false, 'a buyer with create only waits to be assigned');
});
