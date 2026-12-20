import test from 'node:test';
import assert from 'node:assert/strict';
import { lineCoverage } from '../../src/services/lineCoverage.js';
import { applyComponents, checkChange } from '../../src/services/woBomDecision.js';

const order = lines => ({ _id: 'order', number: 'SO', lines });
const job = (salesOrderLine, quantity, more) => ({
  salesOrderLine, salesOrder: 'order', number: 'WO', item: 'product', quantity, ...more,
});
const a = { _id: 'a', item: 'product', quantity: 1, bom: 'A' };
const b = { _id: 'b', item: 'product', quantity: 4, bom: 'B', deliveredQty: 1 };

test('line demand is invariant under reordering, split work orders and partial dispatch', () => {
  for (const lines of [[a, b], [b, a]]) {
    const coverage = lineCoverage([order(lines)], [
      job('b', 2, { dispatchedQty: 1 }), job('b', 1), job('a', 1, { status: 'CANCELLED' }),
    ]);
    assert.equal(coverage.uncovered(a), 1);
    assert.equal(coverage.uncovered(b), 1);
    assert.deepEqual(coverage.review, []);
  }
});

test('unlinked historical job only covers a single unambiguous matching line', () => {
  assert.equal(lineCoverage([order([a])], [job(null, 1)]).uncovered(a), 0);
  for (const line of [null, 'wrong']) {
    const c = lineCoverage([order([a, b])], [job(line, 1)]);
    assert.equal(c.review.length, 1);
    assert.equal(c.uncovered(a), null);
    assert.equal(c.uncovered(b), null);
  }
});

const row = (item, requiredQty, issuedQty = 0, returnedQty = 0) => ({ item, requiredQty, issuedQty, returnedQty });
const before = [row('A', 3), row('B', 1)];
const after = [row('B', 1)];
test('approval rechecks removals after a late issue and allows a full return', () => {
  assert.throws(() => checkChange([row('A', 3, 2), row('B', 1)], after, before), /returned first/);
  assert.throws(() => checkChange([row('A', 3, .0001), row('B', 1)], after, before), /returned first/);
  const final = applyComponents([row('A', 3, 2, 2), row('B', 1)], { before, after }, new Map());
  assert.deepEqual(final.map(x => x.item), ['B']);
});
test('a newer requirement invalidates an older proposal', () => {
  assert.throws(() => checkChange([row('A', 2), row('B', 1)], after, before), /changed/);
});
test('repeated components retain their own issues, returns and operations', () => {
  const current = [row('A', 2, 2), row('A', 1, 1, .5)];
  assert.throws(() => checkChange(current, [row('A', 2)]), /returned first/);
  assert.deepEqual(applyComponents(current, { before: current, after: [row('A', 3)] }, new Map()), current);
});
