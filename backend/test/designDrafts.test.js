import test from 'node:test';
import assert from 'node:assert/strict';
import { draftFilter, reviewSheets } from '../src/services/designDrafts.js';

const scope = { working: 'A', legacy: 'A', isLegacy: true };
const product = { _id: 'i', sku: 'T', isProduct: true, productStatus: 'ACTIVE' };

test('review requires a scoped active product and matching legacy plant', () => {
  assert.deepEqual(draftFilter(scope, product), { plant: 'A', item: 'i', sku: 'T', status: 'DESIGN_REVIEW' });
  for (const ctx of [null, {}, { ...scope, working: 'B' }, { ...scope, isLegacy: false }])
    assert.equal(draftFilter(ctx, product), null);
  for (const change of [{ plant: 'B' }, { productStatus: 'DISCONTINUED' }, { isActive: false }, { isProduct: false }])
    assert.equal(draftFilter(scope, { ...product, ...change }), null);
});

test('a missing quantity stays blank and a missing material keeps its source row', () => {
  const sheets = reviewSheets({ links: [{ row: 5, sku: 'RM-1' }], rows: [[5,'Tank','Oil',null,'L','Check'],[38,'','',5,'ROLL','Missing']] });
  assert.equal(sheets.Materials[1][1], null);
  assert.equal(sheets.Materials[1][6], 'RM-1');
  assert.deepEqual(sheets.Materials[2], ['',5,'ROLL','',38,'Missing','']);
  assert.match(sheets.Review[0][0], /REVIEW ONLY/);
});
