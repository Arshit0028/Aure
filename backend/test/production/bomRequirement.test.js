import { test } from 'node:test';
import assert from 'node:assert/strict';
import br, { exact, text, scaleLine, uomFactor, explode, legacyRequired, quantityProblem, ceilTo, buyQuantity } from '../../src/services/bomRequirement.js';

const KG = { _id: 'aaaaaaaaaaaaaaaaaaaaaaa1', code: 'KG', decimals: 3 };
const GM = { _id: 'aaaaaaaaaaaaaaaaaaaaaaa2', code: 'GM', decimals: 0, baseUom: KG._id, conversionToBase: 0.001 };
const NOS = { _id: 'aaaaaaaaaaaaaaaaaaaaaaa3', code: 'NOS', decimals: 0 };
const MTR = { _id: 'aaaaaaaaaaaaaaaaaaaaaaa4', code: 'MTR', decimals: 2 };
const MM = { _id: 'aaaaaaaaaaaaaaaaaaaaaaa5', code: 'MM', decimals: 0, baseUom: MTR._id, conversionToBase: 0.001 };
const uoms = new Map([KG, GM, NOS, MTR, MM].map((u) => [u._id, u]));

test('decimals are exact: 10 × 0.1 is 1, a third stays a third until the last step', () => {
  assert.equal(text(br.mul(exact(0.1), exact(10))), '1');
  assert.equal(text(br.div(exact(1), exact(3)), 6), '0.333333');
  assert.equal(text(exact('1e-3')), '0.001');
  assert.throws(() => exact('abc'));
  assert.throws(() => exact(Number.NaN));
});

test('BOM per-unit quantity × WO quantity: 10 units need 10× the BOM', () => {
  const r = scaleLine({ quantity: 2.5, woQty: 10, decimals: 3 });
  assert.equal(r.perUnitQty, 2.5);
  assert.equal(r.requiredQty, 25);
  assert.equal(r.roundingQty, 0);
});

test('a BOM written for a batch of 4 is divided before it is multiplied', () => {
  const r = scaleLine({ quantity: 10, bomOutputQty: 4, woQty: 3, decimals: 3 });
  assert.equal(r.perUnitQty, 2.5);
  assert.equal(r.requiredQty, 7.5);
});

test('scrap is added on the scaled quantity, exactly', () => {
  const r = scaleLine({ quantity: 2.5, woQty: 10, scrapPct: 5, decimals: 3 });
  assert.equal(r.netQty, 25);
  assert.equal(r.scrapQty, 1.25);
  assert.equal(r.requiredQty, 26.25);
});

test('the last step rounds UP to the stock unit and says by how much', () => {
  const r = scaleLine({ quantity: 1, bomOutputQty: 3, woQty: 1, decimals: 3 });
  assert.equal(r.requiredQty, 0.334);
  assert.ok(r.roundingQty > 0 && r.roundingQty < 0.001);
  const nos = scaleLine({ quantity: 0.25, woQty: 7, decimals: 0 });
  assert.equal(nos.grossQty, 1.75);
  assert.equal(nos.requiredQty, 2);
  assert.equal(nos.roundingQty, 0.25);
});

test('no floating-point creep: 0.1 × 3 × 1.1 is 0.33, not 0.33000000000000007', () => {
  const r = scaleLine({ quantity: 0.1, woQty: 3, scrapPct: 10, decimals: 3 });
  assert.equal(r.requiredQty, 0.33);
  assert.equal(r.roundingQty, 0);
});

test('unit conversion: grams on the BOM, kilos in stock', () => {
  const f = uomFactor(GM, KG);
  assert.equal(f.ok, true);
  assert.equal(text(f.factor), '0.001');
  const r = scaleLine({ quantity: 2500, woQty: 10, factor: f.factor, decimals: 3 });
  assert.equal(r.requiredQty, 25);
  const back = uomFactor(KG, GM);
  assert.equal(text(back.factor), '1000');
  assert.equal(uomFactor(MM, MTR).ok, true);
});

test('units that do not share a base are refused, never treated as 1:1', () => {
  const f = uomFactor(GM, MTR);
  assert.equal(f.ok, false);
  assert.match(f.reason, /no conversion from GM to MTR/);
  assert.equal(uomFactor(NOS, KG).ok, false);
  assert.equal(uomFactor(null, KG).ok, true, 'a BOM line with no unit is in the stock unit');
});

test('explode: each line scaled, problems collected, nothing guessed', () => {
  const items = new Map([
    ['i1', { sku: 'STEEL', name: 'Steel', uom: KG._id }],
    ['i2', { sku: 'BOLT', name: 'Bolt', uom: NOS._id }],
    ['i3', { sku: 'WIRE', name: 'Wire', uom: MTR._id }],
  ]);
  const bom = { quantity: 1, components: [
    { item: 'i1', quantity: 2500, uom: GM._id, scrapPct: 2 },
    { item: 'i2', quantity: 4, uom: NOS._id },
    { item: 'i3', quantity: 1.5, uom: KG._id },
  ] };
  const out = explode({ bom, woQty: 3, items, uoms });
  assert.equal(out.ok, false);
  assert.equal(out.lines[0].requiredQty, 7.65);
  assert.equal(out.lines[1].requiredQty, 12);
  assert.equal(out.problems.length, 1);
  assert.equal(out.problems[0].code, 'UOM_NO_CONVERSION');
  assert.equal(out.problems[0].bomLine, 2);
});

test('split work orders are each scaled on their own quantity and add up to the whole', () => {
  const items = new Map([['i1', { sku: 'CU', name: 'Copper', uom: KG._id }]]);
  const bom = { quantity: 1, components: [{ item: 'i1', quantity: 12.345, scrapPct: 3 }] };
  const whole = explode({ bom, woQty: 7, items, uoms }).lines[0].requiredQty;
  const a = explode({ bom, woQty: 3, items, uoms }).lines[0].requiredQty;
  const b = explode({ bom, woQty: 4, items, uoms }).lines[0].requiredQty;
  assert.equal(a, 38.147); // 37.0350 × 1.03 = 38.14605 → up to 38.147
  assert.equal(b, 50.862); // 50.8614 → 50.862
  assert.equal(whole, 89.008); // 89.00745 → 89.008
  assert.ok(Math.abs(a + b - whole) <= 0.002, 'the difference is only the per-WO rounding up, shown on each line');
});

test('legacy rule reproduced for reconciling older work orders', () => {
  assert.equal(legacyRequired({ quantity: 1, bomOutputQty: 3, woQty: 1 }), 0.33);
  assert.equal(legacyRequired({ quantity: 2.5, woQty: 10, scrapPct: 5 }), 26.25);
});

test('typed quantities: whole numbers for NOS, unit decimals elsewhere', () => {
  assert.equal(quantityProblem(3, NOS), null);
  assert.match(quantityProblem(2.5, NOS), /whole number of NOS/);
  assert.equal(quantityProblem('0.125', KG), null);
  assert.match(quantityProblem('0.1255', KG), /at most 3 decimal places/);
  assert.match(quantityProblem(0, KG), /greater than zero/);
  assert.match(quantityProblem('x', KG), /not a number/);
});

test('ceilTo never moves an exact value', () => {
  assert.equal(text(ceilTo(exact('26.25'), 3)), '26.25');
  assert.equal(text(ceilTo(exact('26.2501'), 3)), '26.251');
});

test("an item's own conversion turns pieces on the BOM into kilos in stock", () => {
  const SPACER = { sku: 'SPACER', name: 'Aluminium spacer', uom: KG._id, uomConversions: [{ uom: NOS._id, factor: 0.35 }] };
  const f = uomFactor(NOS, KG, SPACER.uomConversions);
  assert.equal(f.ok, true);
  assert.equal(f.via, 'ITEM');
  const out = explode({ bom: { quantity: 1, components: [{ item: 's', quantity: 4, uom: NOS._id }] }, woQty: 3, items: new Map([['s', SPACER]]), uoms });
  assert.equal(out.ok, true);
  assert.equal(out.lines[0].requiredQty, 4.2); // 4 NOS × 3 × 0.35 KG
  assert.equal(out.lines[0].uomVia, 'ITEM');
});

test('without that conversion the line is refused and the problem names the item and both units', () => {
  const out = explode({ bom: { quantity: 1, components: [{ item: 's', quantity: 4, uom: NOS._id }] }, woQty: 3, items: new Map([['s', { sku: 'SPACER', name: 'Spacer', uom: KG._id }]]), uoms });
  assert.equal(out.ok, false);
  const p = out.problems[0];
  assert.equal(p.code, 'UOM_NO_CONVERSION');
  assert.equal(p.itemId, 's');
  assert.equal(p.from.code, 'NOS');
  assert.equal(p.to.code, 'KG');
});

test("an item's conversion for one unit does not apply to another", () => {
  assert.equal(uomFactor(MTR, KG, [{ uom: NOS._id, factor: 0.35 }]).ok, false);
});

test('the quantity bought is rounded UP to the two decimals purchase keeps, never finer than the unit', () => {
  /* 10.752 kg bought as 10.75 left the store issue 2 g short for ever (audit 123). */
  assert.equal(buyQuantity(10.752, KG), 10.76);
  assert.equal(buyQuantity(14.336, KG), 14.34);
  assert.equal(buyQuantity(10.75, KG), 10.75);
  assert.equal(buyQuantity(10.746, KG), 10.75);
  assert.equal(buyQuantity(0.1 + 0.2, KG), 0.3);
  assert.equal(buyQuantity('2.001', MTR), 2.01);
  assert.equal(buyQuantity(2.5, NOS), 3);
  assert.equal(buyQuantity(4, NOS), 4);
  assert.equal(buyQuantity(0.004, KG), 0.01);
  assert.equal(buyQuantity(0, KG), 0);
  assert.equal(buyQuantity(-1, KG), 0);
  /* Never less than what is short. */
  for (const q of [0.001, 1.234, 7.0001, 99.999, 123.4567]) assert.ok(buyQuantity(q, KG) >= q, String(q));
});
