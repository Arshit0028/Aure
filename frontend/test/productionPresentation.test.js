import test from 'node:test';
import assert from 'node:assert/strict';
import { isChunkLoadError, scopeLabel, productionAction } from '../src/lib/productionPresentation.js';
test('recognizes failed route imports but not arbitrary render errors', () => {
  assert.equal(isChunkLoadError(new Error('Failed to fetch dynamically imported module: https://example.test/assets/a.js')), true);
  assert.equal(isChunkLoadError(new Error('Cannot read properties of undefined')), false);
});
test('missing metadata is not unrestricted access', () => {
  assert.equal(scopeLabel(undefined), null);
  assert.equal(scopeLabel(null), 'All authorized shop floors');
  assert.equal(scopeLabel([]), 'No shop floor assigned');
  assert.equal(scopeLabel(['TRANSFORMER'], [{key:'TRANSFORMER',label:'Transformer'}]), 'Transformer work orders');
});
test('available material is not an authorization to manufacture', () => {
  assert.equal(productionAction({materialStatus:'AVAILABLE'}).action,'Review material issue');
  assert.equal(productionAction({materialStatus:'SHORTAGE',productionStage:'IN_PRODUCTION'}).action,'Review materials');
  assert.equal(productionAction({materialStatus:'ISSUED',productionStage:'IN_PRODUCTION'}).action,'Open production');
  assert.equal(productionAction({status:'CLOSED',materialStatus:'SHORTAGE'}).stage,'Closed');
});
