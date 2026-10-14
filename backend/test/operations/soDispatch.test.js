import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allocate } from '../../src/services/soDispatch.js';

const position = {
  lines: [
    { _id: 'L1', item: 'I1', sku: 'TX-63', available: 3, ordered: 5, dispatched: 0, planned: 0, releasedToFg: 3, fgFree: 4,
      woOpen: [{ _id: 'W1', number: 'WO/1', open: 1 }, { _id: 'W2', number: 'WO/2', open: 2 }] },
    { _id: 'L2', item: 'I1', sku: 'TX-63', available: 1, ordered: 3, dispatched: 0, planned: 0, releasedToFg: null, fgFree: 4, woOpen: [] },
  ],
};

test('a line cannot take more than is available', () => {
  assert.throws(() => allocate(position, [{ salesOrderLine: 'L1', quantity: 4 }]), (e) => e.status === 409 && /3 can go/.test(e.message));
});

test('quantity is split across work orders, oldest first', () => {
  const [l] = allocate(position, [{ salesOrderLine: 'L1', quantity: 2 }]);
  assert.deepEqual(l.allocations.map((a) => [a.workOrderNumber, a.quantity]), [['WO/1', 1], ['WO/2', 1]]);
});

test('the work order dispatching from its own screen is drawn first', () => {
  const [l] = allocate(position, [{ salesOrderLine: 'L1', quantity: 2 }], { preferWorkOrder: 'W2' });
  assert.deepEqual(l.allocations.map((a) => [a.workOrderNumber, a.quantity]), [['WO/2', 2]]);
});

test('two lines of one item cannot together exceed free FG stock', () => {
  const tight = { lines: position.lines.map((l) => ({ ...l, fgFree: 3 })) };
  assert.throws(() => allocate(tight, [{ salesOrderLine: 'L1', quantity: 3 }, { salesOrderLine: 'L2', quantity: 1 }]), /4 asked across lines, 3 free/);
});

test('zero, duplicate and foreign lines are refused', () => {
  assert.throws(() => allocate(position, [{ salesOrderLine: 'L1', quantity: 0 }]), /at least one line/);
  assert.throws(() => allocate(position, [{ salesOrderLine: 'L1', quantity: 1 }, { salesOrderLine: 'L1', quantity: 1 }]), /appears twice/);
  assert.throws(() => allocate(position, [{ salesOrderLine: 'LX', quantity: 1 }]), /not on this sales order/);
});
