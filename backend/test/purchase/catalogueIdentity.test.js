import test from 'node:test';
import assert from 'node:assert/strict';
import { catalogueText, catalogueKey, catalogueCandidates, blankIdentityPatch, identityConflict, readCatalogueCell } from '../../src/services/comparisons/catalogueIdentity.js';

test('identifiers are literal text, not numbers or fuzzy descriptions', () => {
  assert.equal(catalogueText(' 000125-A/7 '), '000125-A/7');
  assert.equal(catalogueText('A  B'), 'A  B');
  assert.notEqual(catalogueKey('000125'), catalogueKey('125'));
  assert.notEqual(catalogueKey('AB-1'), catalogueKey('AB1'));
  assert.throws(() => catalogueText(125));
  assert.throws(() => catalogueText('a'.repeat(121)));
  assert.throws(() => catalogueText('A\nB'));
  assert.equal(catalogueText('N/A'), '');
});

test('Excel formatted digits remain intact; damaged or calculated cells require review', () => {
  assert.equal(readCatalogueCell('00123').value, '00123');
  assert.equal(readCatalogueCell(123, { w: '000123' }).value, '000123');
  assert.ok(readCatalogueCell(1234567890123456).review);
  assert.ok(readCatalogueCell(12.3).review);
  assert.ok(readCatalogueCell(123, { w: '1.23E+02' }).review);
  assert.ok(readCatalogueCell(new Date()).review);
  assert.ok(readCatalogueCell('123', { f: 'A1' }).review);
  assert.ok(readCatalogueCell('123', { t: 'e' }).review);
});

test('manufacturer-scoped lookup does not collapse different part numbers or makes', () => {
  const a = { sku: 'A', catalogueNo: '0001-A', catalogueMake: 'ABB' };
  const b = { sku: 'B', catalogueNo: '0001-A', catalogueMake: 'Siemens' };
  const c = { sku: 'C', catalogueNo: '1-A', catalogueMake: 'ABB' };
  const unknown = { sku: 'D', catalogueNo: '0001-A' };
  assert.deepEqual(catalogueCandidates({ catalogueNo: '0001-a', catalogueMake: 'abb' }, [a,b,c]), [a]);
  assert.deepEqual(catalogueCandidates({ catalogueNo: '0001-A' }, [a,b,c]), [a,b]);
  assert.deepEqual(catalogueCandidates({ catalogueNo: '0001-A', catalogueMake: 'ABB' }, [a,unknown]), [a,unknown]);
  assert.match(identityConflict(a, b), /different make/);
  assert.match(identityConflict(a, c), /different catalogue number/);
  assert.deepEqual(blankIdentityPatch(a, b), {});
  assert.deepEqual(blankIdentityPatch(unknown, a), { catalogueMake: 'ABB' });
});
