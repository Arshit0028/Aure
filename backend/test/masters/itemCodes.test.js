import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatItemCode, highestSeq } from '../../src/services/itemCodes.js';

test('item code format: RM-TRF-0550, padded to the group digits', () => {
  assert.equal(formatItemCode('RM', 'TRF', 550), 'RM-TRF-0550');
  assert.equal(formatItemCode('RM', 'AST', 1, 4), 'RM-AST-0001');
  assert.equal(formatItemCode('RM', 'CU', 12, 5), 'RM-CU-00012');
});

test('series continues from the highest number in use for that stem only', () => {
  const codes = ['RM-TRF-0548', 'RM-TRF-0549', 'RM-TRFX-0900', 'RM-AST-0002', 'rm-trf-0700-old', 'RM-TRF-0010'];
  assert.equal(highestSeq(codes, 'RM-TRF-'), 549);
  assert.equal(highestSeq(codes, 'RM-AST-'), 2);
  assert.equal(highestSeq(codes, 'RM-CMP-'), 0);
});
