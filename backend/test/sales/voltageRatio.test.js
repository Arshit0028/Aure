import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildCatalog, FACETS, narrow } from '../../src/services/productCatalog.js';
import { snapshotProduct, isVoltageLabel } from '../../src/services/productMaster.js';
import { stripRatio } from '../../src/services/productVoltageTidy.js';

/*
 * Round 105: the voltage ratio is written on each quotation line, any value; a product no longer
 * carries one (no filter, no specification line, not in its name).
 */

const catalog = JSON.parse(fs.readFileSync(new URL('../../src/seed/data/nemrProductCatalog.json', import.meta.url), 'utf8'));

test('the NEMR product list builds one product per rating, winding and construction — no voltage anywhere', () => {
  const out = buildCatalog(catalog);
  assert.ok(!out.some((p) => /\d+(\.\d+)?\s*\/\s*\d+(\.\d+)?\s*k?V/i.test(p.name)), 'no voltage ratio in a name');
  assert.ok(!out.some((p) => (p.specSheet || []).some((s) => isVoltageLabel(s.label))), 'no Voltage ratio specification line');
  assert.ok(!out.some((p) => /\d+(\.\d+)?\s*\/\s*\d+(\.\d+)?\s*k?V/i.test(p.specifications || '')), 'no voltage ratio in the specification text');
  const dt1000 = out.filter((p) => p.subCategory === 'Distribution Transformer' && /^1000 kVA/.test(p.name));
  assert.deepEqual(dt1000.map((p) => [p.sku, p.name]), [
    ['DT-1000-11KV-CU-OIL', '1000 kVA Distribution Transformer, Copper wound, Oil type'],
    ['DT-1000-11KV-CU-DRY', '1000 kVA Distribution Transformer, Copper wound, Dry type'],
  ], 'the 11, 22 and 33 kV rows of the list are one product — the first row\'s code kept');
  assert.equal(new Set(out.map((p) => p.sku)).size, out.length, 'codes unique');
  assert.equal(out.find((p) => p.sku.startsWith('PT-3150')).name, '3.15 MVA Power Transformer');
});

test('the quotation picker and the Product Master filter by Group → Product → Rating → Winding → Construction (no voltage step)', () => {
  assert.deepEqual(FACETS.map((f) => f.key), ['group', 'product', 'rating', 'winding', 'construction', 'type']);
  const products = buildCatalog(catalog);
  const { facets, products: hits } = narrow(products, { group: 'Transformer', product: 'Distribution Transformer', rating: '1000 kVA' });
  assert.ok(!facets.some((f) => f.key === 'voltage'));
  assert.equal(hits.length, 2, '1000 kVA: copper oil and copper dry — one each');
});

test('a quotation line takes the product\'s specification without its voltage ratio — the line\'s own is typed', () => {
  const snap = snapshotProduct({ sku: 'X', name: 'X', specSheet: [{ label: 'Rating', value: '1000 kVA' }, { label: 'Voltage ratio', value: '11/0.433 kV' }, { label: 'Winding', value: 'Copper wound' }] });
  assert.deepEqual(snap.specSheet.map((s) => s.label), ['Rating', 'Winding']);
  assert.ok(isVoltageLabel('Voltage ratio') && isVoltageLabel(' voltage ') && !isVoltageLabel('Rating'));
});

test('the tidy takes the ratio out of names and specifications, and leaves system voltages alone', () => {
  const cases = [
    ['1000 kVA Distribution Transformer, 11/0.433 kV, Copper wound, Oil type', ['11/0.433 kV'], '1000 kVA Distribution Transformer, Copper wound, Oil type'],
    ['3.15 MVA Power Transformer, 33/11 kV', ['33/11 kV'], '3.15 MVA Power Transformer'],
    ['11 kV Current Transformer 50/1-1 A, 10 VA Cl 0.1 + 10 VA 5P10', ['50/1-1 A'], '11 kV Current Transformer, 10 VA Cl 0.1 + 10 VA 5P10'],
    ['11 kV current transformer, ratio 50/1-1 A; core 1: 10 VA class 0.1 (metering).', ['50/1-1 A'], '11 kV current transformer; core 1: 10 VA class 0.1 (metering).'],
    ['11 kV Potential Transformer 11kV/√3 / 110V/√3, 25 VA, with HT fuse, fixed type', ['11kV/√3 / 110V/√3'], '11 kV Potential Transformer, 25 VA, with HT fuse, fixed type'],
    ['450 kVA, 11/0.433 kV, copper-wound, oil-immersed distribution transformer.', ['11/0.433 kV'], '450 kVA, copper-wound, oil-immersed distribution transformer.'],
    ['1000 KVA transformer 11kV/415V copper', [], '1000 KVA transformer copper'],
    ['11kV MV Panel', [], '11kV MV Panel'],
    ['33kV Kiosk', [], '33kV Kiosk'],
    ['800V Solar DB Panels', [], '800V Solar DB Panels'],
  ];
  for (const [from, values, to] of cases) assert.equal(stripRatio(from, values), to, from);
});
