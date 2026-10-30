import test from 'node:test';
import assert from 'node:assert/strict';
import { whyUnmatched } from '../../src/services/bomEngineering.js';

test('a taken row has no reason', () => {
  assert.equal(whyUnmatched({ resolved: true, match: 'EXACT_NAME' }), null);
});

test('several items with the name: the reason lists their codes and units', () => {
  const why = whyUnmatched({
    resolved: false, match: 'AMBIGUOUS', rawName: 'Cotton tape',
    candidates: [{ sku: 'T-0106', uom: 'ROLL' }, { sku: 'TN-0016', uom: 'KG' }, { sku: 'TN-0017', uom: 'BUNDLE' }],
  });
  assert.equal(why, '3 items have this name: T-0106 (ROLL), TN-0016 (KG), TN-0017 (BUNDLE) — put the item code in the file');
});

test('a unit that does not convert names both units', () => {
  const why = whyUnmatched({ resolved: false, match: 'UOM_NO_CONVERSION', rawUom: 'SET', item: { sku: 'TN-0028', uom: 'NOS' } });
  assert.equal(why, 'the file says SET, TN-0028 is in NOS — correct the unit or leave it empty');
});

test('no quantity, and not on the master', () => {
  assert.equal(whyUnmatched({ resolved: false, match: 'INVALID_QTY' }), 'no quantity');
  assert.equal(whyUnmatched({ resolved: false, match: 'UNMATCHED' }), 'not on the Item master');
});
