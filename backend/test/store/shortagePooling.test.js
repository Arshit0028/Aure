import test from 'node:test';
import assert from 'node:assert/strict';
import { coverLine } from '../../src/services/orderWorkflow.js';

/* The same item on several BOM lines shares one pool of free stock and open requests. */
const run = (lines, free, requested = 0) => {
  let f = free; let q = requested;
  return lines.map((outstanding) => { const c = coverLine({ outstanding, free: f, requested: q }); f = c.freeAfter; q = c.requestedAfter; return c.shortage; });
};

test('10 free covers 5 + 1 + 3 once, nothing short', () => {
  assert.deepEqual(run([5, 1, 3], 10), [0, 0, 0]);
});

test('free stock is not counted again for each line', () => {
  assert.deepEqual(run([5, 1, 3], 4), [1, 1, 3]);
});

test('free stock first, then open requests, rest short', () => {
  assert.deepEqual(run([5, 5], 3, 4), [0, 3]);
});

test('nothing outstanding uses nothing', () => {
  const c = coverLine({ outstanding: 0, free: 7, requested: 2 });
  assert.equal(c.shortage, 0); assert.equal(c.freeAfter, 7); assert.equal(c.requestedAfter, 2);
});

/* Kilograms to three places (round 123 audit): the shortage is what the issue will refuse, to the gram. */
test('10.752 kg needed against 10.746 kg free is 0.006 kg short, not "available"', () => {
  assert.deepEqual(run([10.752], 10.746), [0.006]);
});

test('an open request of 10.746 kg does not cover 10.752 kg', () => {
  assert.deepEqual(run([10.752], 0, 10.746), [0.006]);
});

test('pooled three-place figures carry no rounding residue', () => {
  const c = coverLine({ outstanding: 2.337, free: 1.111, requested: 0.2 });
  assert.equal(c.shortage, 1.026); assert.equal(c.freeAfter, 0); assert.equal(c.requestedAfter, 0);
});
