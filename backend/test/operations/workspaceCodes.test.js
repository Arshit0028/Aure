import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveWorkspaceIds, isNationalCode, isNemrCode } from '../../src/tenancy/plantCodes.js';
import { catalogueFilter, ownsCatalogue, nationalStockPairAllowed } from '../../src/tenancy/cataloguePolicy.js';
import { brandAsset } from '../../src/services/pdf/officialBrand.js';

test('an in-place rename preserves catalogue owners, warehouse pairing and official artwork', () => {
  for (const a of ['NEMR', 'NEMR001']) for (const b of ['NILS', 'NILS002']) {
    const owner = resolveWorkspaceIds([{ _id:'1', code:a }, { _id:'2', code:b }]);
    assert.deepEqual(owner, { nemr:'1', national:'2' });
    assert.equal(ownsCatalogue(null, owner.nemr, owner.nemr), true);
    assert.equal(ownsCatalogue(null, owner.national, owner.nemr), false);
    assert.deepEqual(catalogueFilter(owner.national, owner.nemr), { plant:'2' });
    assert.equal(nationalStockPairAllowed('1','1',owner.national,'2'), false);
    assert.equal(nationalStockPairAllowed(null,'1',owner.national,'2'), false);
    assert.equal(nationalStockPairAllowed('2','1',owner.national,'2'), false);
    assert.equal(nationalStockPairAllowed('1','2',owner.national,'1'), false);
    assert.equal(nationalStockPairAllowed('2','2',owner.national,'2'), true);
    for (const kind of ['header','logo']) {
      assert.ok(brandAsset(kind,b));
      assert.equal(brandAsset(kind,a), brandAsset(kind,'NEMR001'));
      assert.equal(brandAsset(kind,b), brandAsset(kind,'NILS002'));
      assert.notEqual(brandAsset(kind,a), brandAsset(kind,b));
    }
  }
});
test('ambiguous owners fail closed, lookalike codes do not grant workspace identity', () => {
  for (const [code,old] of [['NEMR','NEMR001'], ['NILS','NILS002']]) {
    assert.throws(() => resolveWorkspaceIds([{code}, {code:old}]), { code:'PLANT_CODE_CONFLICT' });
    assert.doesNotThrow(() => resolveWorkspaceIds([{code}, {code:old,isActive:false}]));
  }
  assert.equal(isNationalCode('NILS003'), false);
  assert.equal(isNemrCode('NEMR-OTHER'), false);
});
