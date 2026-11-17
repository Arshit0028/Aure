import { test } from 'node:test';
import assert from 'node:assert/strict';
import { releasableQty, deriveFgStage } from '../../src/services/fgAutoRelease.js';

/*
 * The finished-goods receipt on quality release. These lock in the two properties that stop the
 * two ways it can go wrong: releasing more than was accepted or built, and the status the plant
 * reads back. The DB movement itself is covered by the end-to-end suite; this is the arithmetic
 * the movement is bounded by, which is what makes a retry safe and a partial release correct.
 */

test('releasable is capped by accepted, by built, and by what is already released', () => {
  // the common case: all 8 accepted and built, nothing released yet
  assert.equal(releasableQty({ accepted: 8, built: 8, released: 0 }), 8);
  // partial acceptance: 6 of 8 pass QC — only 6 may go to FG, never the 2 rejected
  assert.equal(releasableQty({ accepted: 6, built: 8, released: 0 }), 6);
  // quality over-accepted past what was built (repeated FINAL inspections) — built caps it
  assert.equal(releasableQty({ accepted: 10, built: 8, released: 0 }), 8);
  // nothing built yet
  assert.equal(releasableQty({ accepted: 5, built: 0, released: 0 }), 0);
});

test('a retry is a no-op once everything accepted is already in the store (duplicate-safe)', () => {
  // first release moved 8; a second press finds nothing left to move
  assert.equal(releasableQty({ accepted: 8, built: 8, released: 8 }), 0);
  // a partial first release (6 of 8 accepted, 6 moved) also leaves nothing
  assert.equal(releasableQty({ accepted: 6, built: 8, released: 6 }), 0);
  // released can never be driven negative into "more to release"
  assert.equal(releasableQty({ accepted: 6, built: 8, released: 9 }), 0);
});

test('the status chain reads Production Complete -> QC Pending -> QC Approved -> FG Received', () => {
  const s = (wo, accepted, built, released) => ({
    wo: { productionStage: wo }, accepted, built, released,
    need: releasableQty({ accepted, built, released }),
  });
  assert.match(deriveFgStage(s('IN_PROGRESS', 0, 0, 0)), /In production/);
  assert.match(deriveFgStage(s('IN_PROGRESS', 0, 8, 0)), /Production complete/);
  assert.match(deriveFgStage(s('INSPECTION', 0, 8, 0)), /QC Pending/);
  // accepted but not yet in the store — the exact state the user reported as "stuck"
  assert.match(deriveFgStage(s('QC_PASSED', 8, 8, 0)), /QC Approved — FG not yet received/);
  // fully received
  assert.match(deriveFgStage(s('QC_PASSED', 8, 8, 8)), /FG Received — available for dispatch/);
  // partially received
  assert.match(deriveFgStage(s('QC_PASSED', 6, 8, 6)), /FG Received \(partial\)/);
});
