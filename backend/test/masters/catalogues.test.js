import test from 'node:test';
import assert from 'node:assert/strict';
import { matchAgainst } from '../../src/services/stockIngest.js';
import { keepCatalogue, CATALOGUE_VIEWS, MATERIALS, PRODUCTS } from '../../src/services/catalogues.js';

const nos = { code: 'NOS' };
const items = [
  { _id: 'm1', sku: 'RM-TRF-0001', name: 'Transformer roller 100MM', uom: nos, isProduct: false },
  { _id: 'm2', sku: 'RM-TRF-0002', name: 'Copper strip 8 x 3', uom: { code: 'KG' } },            // no flag at all: a material
  { _id: 'p1', sku: 'PT-3150-33KV-CU', name: '3.15 MVA Power Transformer, 33/11 kV', uom: nos, isProduct: true },
  { _id: 'p2', sku: 'PT-100-11KV-AL', name: 'Transformer roller 100MM', uom: nos, isProduct: true }, // same name as m1
];

test('item import: a product named by code belongs to the other master and is never matched', () => {
  const [r] = matchAgainst([{ sku: 'PT-3150-33KV-CU', name: 'whatever' }], items, { master: 'materials' });
  assert.equal(r.match, 'OTHER_MASTER');
  assert.equal(r.via, 'code');
  assert.equal(r.item, null);
  assert.equal(r.candidates[0].sku, 'PT-3150-33KV-CU');
});

test('item import: a product named only by its name is OTHER_MASTER by name, a material by name still matches', () => {
  const [r] = matchAgainst([{ name: '3.15 MVA Power Transformer, 33/11 kV' }], items, { master: 'materials' });
  assert.equal(r.match, 'OTHER_MASTER');
  assert.equal(r.via, 'name');
  const [m] = matchAgainst([{ name: 'Copper strip 8 x 3' }], items, { master: 'materials' });
  assert.equal(m.match, 'EXACT_NAME');
  assert.equal(m.item._id, 'm2');
});

test('item import: a name shared by a material and a product matches the material only', () => {
  const [r] = matchAgainst([{ name: 'Transformer roller 100MM' }], items, { master: 'materials' });
  assert.equal(r.match, 'EXACT_NAME');
  assert.equal(r.item._id, 'm1');
});

test('product import: a raw material named by code is not pulled into the Product Master', () => {
  const [r] = matchAgainst([{ sku: 'RM-TRF-0001', name: 'Transformer roller 100MM' }], items, { master: 'products', codeOnly: true });
  assert.equal(r.match, 'OTHER_MASTER');
  assert.equal(r.via, 'code');
  const [p] = matchAgainst([{ sku: 'pt-3150-33kv-cu' }], items, { master: 'products', codeOnly: true });
  assert.equal(p.match, 'EXACT_SKU');
  assert.equal(p.item._id, 'p1');
});

test('item import: a near-miss is only looked for inside the Item Master', () => {
  const [r] = matchAgainst([{ name: '3.15 MVA Power Transformer' }], items, { master: 'materials' });
  assert.equal(r.match, 'UNMATCHED');
});

test('opening stock (no master): both masters hold stock, so both match', () => {
  const [a, b] = matchAgainst([{ sku: 'PT-3150-33KV-CU' }, { sku: 'RM-TRF-0002' }], items);
  assert.equal(a.item._id, 'p1');
  assert.equal(b.item._id, 'm2');
});

test('an ordinary edit cannot move a row between the masters', () => {
  const material = { sku: 'RM-TRF-0001', isProduct: false };
  const product = { sku: 'PT-3150-33KV-CU', isProduct: true };
  assert.throws(() => keepCatalogue(material, { isProduct: true }), /Item Master/);
  assert.throws(() => keepCatalogue(product, { isProduct: false }), /Move to Item Master/);
  assert.throws(() => keepCatalogue({ sku: 'OLD-1' }, { isProduct: true }), /Item Master/); // no flag = material
});

test('sending the flag back unchanged is fine and is dropped from the write', () => {
  const body = { isProduct: true, name: 'x' };
  keepCatalogue({ sku: 'PT-1', isProduct: true }, body);
  assert.deepEqual(body, { name: 'x' });
  const none = { name: 'y' };
  keepCatalogue({ sku: 'RM-1' }, none);
  assert.deepEqual(none, { name: 'y' });
});

test('the two views and the two scopes split the collection the same way', () => {
  const byName = Object.fromEntries(CATALOGUE_VIEWS.map((v) => [v.name, v.pipeline[0].$match]));
  assert.deepEqual(byName.item_master, { ...MATERIALS });
  assert.deepEqual(byName.product_master, { ...PRODUCTS });
});
