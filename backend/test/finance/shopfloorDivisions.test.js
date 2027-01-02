import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveDivisionsFromShopfloors,
  normalizeShopfloors,
  shopfloorKeyForGroup,
  isFloorIsolatedRoleSet,
  isManagementRoleSet,
} from '../../src/tenancy/shopfloorDivisionRules.js';
import { divisionOfProduct, divisionCondition } from '../../src/tenancy/divisionScope.js';
import { groupOf } from '../../src/services/productCatalog.js';

const LEGACY_DIVS = [
  { code: 'TRANSFORMER', name: 'Transformer', groups: ['A', 'B', 'C', 'D', 'E'], categoryPattern: '', active: true },
  { code: 'MEDICAL', name: 'Medical', groups: ['F'], categoryPattern: 'medical', active: true },
];

test('derives operational divisions dynamically from single and multiple assigned shopfloors without hardcoded Medical/Transformer restriction', () => {
  // Single electrical shopfloor gets its own operational division + historical boundary compatibility
  const lt = deriveDivisionsFromShopfloors(['LT_PANEL'], LEGACY_DIVS);
  assert.deepEqual(lt.shopfloors, ['LT_PANEL']);
  assert.deepEqual(lt.operationalDivisions, ['LT_PANEL']);
  assert.ok(lt.divisions.includes('LT_PANEL'));
  assert.ok(lt.divisions.includes('TRANSFORMER'));
  assert.equal(lt.divisions.includes('MEDICAL'), false);

  // Multi-shopfloor spanning Medical + Electrical works freely when authorised
  const mixed = deriveDivisionsFromShopfloors(['MEDICAL', 'LT_PANEL', 'POWDER_COATING'], LEGACY_DIVS);
  assert.deepEqual(mixed.shopfloors, ['MEDICAL', 'LT_PANEL', 'POWDER_COATING']);
  assert.ok(mixed.divisions.includes('MEDICAL'));
  assert.ok(mixed.divisions.includes('LT_PANEL'));
  assert.ok(mixed.divisions.includes('TRANSFORMER'));
  assert.ok(mixed.divisions.includes('POWDER_COATING'));

  // National SS & Clean Room shopfloors derive their own operational divisions directly
  const national = deriveDivisionsFromShopfloors(['SS', 'CLEAN_ROOM'], LEGACY_DIVS);
  assert.deepEqual(national.shopfloors, ['SS', 'CLEAN_ROOM']);
  assert.deepEqual(national.divisions, ['SS', 'CLEAN_ROOM']);
  assert.equal(national.primaryDivision, 'SS');
});

test('removing a shopfloor removes its derived operational division cleanly on re-derivation', () => {
  const before = deriveDivisionsFromShopfloors(['MEDICAL', 'HT_PANEL'], LEGACY_DIVS);
  assert.ok(before.divisions.includes('MEDICAL'));
  assert.ok(before.divisions.includes('TRANSFORMER'));

  const after = deriveDivisionsFromShopfloors(['HT_PANEL'], LEGACY_DIVS);
  assert.equal(after.divisions.includes('MEDICAL'), false);
  assert.ok(after.divisions.includes('HT_PANEL'));
  assert.ok(after.divisions.includes('TRANSFORMER'));
});

test('normalizeShopfloors strips invalid keys and deduplicates cleanly', () => {
  assert.deepEqual(normalizeShopfloors(['lt_panel', 'HT_PANEL', 'LT_PANEL', 'BOGUS']), ['LT_PANEL', 'HT_PANEL']);
  assert.equal(shopfloorKeyForGroup('G'), 'POWDER_COATING');
  assert.equal(shopfloorKeyForGroup('F'), 'MEDICAL');
});

test('divisionOfProduct falls back to dynamic shopfloor key when legacy Medical/Transformer rules do not match', () => {
  assert.equal(divisionOfProduct({ category: 'Clean Room', specSheet: [] }, LEGACY_DIVS, groupOf), 'CLEAN_ROOM');
  assert.equal(divisionOfProduct({ category: 'SS', specSheet: [] }, LEGACY_DIVS, groupOf), 'SS');
  assert.equal(divisionOfProduct({ category: 'Powder Coating', specSheet: [{ label: 'Group', value: 'Powder Coating' }] }, LEGACY_DIVS, groupOf), 'POWDER_COATING');
  // Legacy records still resolve to TRANSFORMER / MEDICAL when rules exist
  assert.equal(divisionOfProduct({ category: 'Transformer', specSheet: [{ label: 'Group', value: 'Transformer' }] }, LEGACY_DIVS, groupOf), 'TRANSFORMER');
  assert.equal(divisionOfProduct({ category: 'Medical Equipment', specSheet: [] }, LEGACY_DIVS, groupOf), 'MEDICAL');
});

test('Admin and Management oversight stays unrestricted while floor roles remain isolated', () => {
  assert.equal(isManagementRoleSet(['ADMIN']), true);
  assert.equal(isManagementRoleSet(['MANAGEMENT']), true);
  assert.equal(isManagementRoleSet(['PRODUCTION_MANAGER'], new Set(['production.approve'])), false);
  assert.equal(isFloorIsolatedRoleSet(['PRODUCTION_MANAGER']), true);
  assert.equal(isFloorIsolatedRoleSet(['DESIGN_ENGINEERING']), true);
  assert.equal(isFloorIsolatedRoleSet(['ACCOUNTS']), false);

  assert.equal(divisionCondition({ enforced: true, roleCodes: ['ADMIN'], access: { all: false, own: [] } }), null);
  assert.deepEqual(
    divisionCondition({ enforced: true, roleCodes: ['PRODUCTION_OPERATOR'], access: { all: false, own: ['SS', 'CLEAN_ROOM'], granted: [] } }),
    { division: { $in: ['SS', 'CLEAN_ROOM'] } },
  );
});
