import test from 'node:test';
import assert from 'node:assert/strict';
import { attachmentProblem, reviewTemplate, transformerSku, productMismatch } from '../src/services/workOrderBomChoices.js';

const wo = { number: 'WO/NEMR/2026/00018', item: '800V', plant: 'A', customer: 'C', orderPackage: 'P' };
const bom = { item: '800V', status: 'APPROVED', kind: 'MANUFACTURING', components: [{}, {}] };
test('accepts a compatible library or package revision', () => {
  assert.equal(attachmentProblem(wo, bom, transformerSku), null);
  assert.equal(attachmentProblem(wo, { ...bom, orderPackage: 'P', plant: 'A', customer: 'C' }, transformerSku), null);
});
test('rejects incompatible, incomplete and unavailable versions', () => {
  for (const bad of [{ item: '433V' }, { plant: 'B' }, { customer: 'D' }, { orderPackage: 'Q' },
    { status: 'DRAFT' }, { isActive: false }, { kind: 'ENGINEERING' }, { components: [] }, { components: [{}] }])
    assert.ok(attachmentProblem(wo, { ...bom, ...bad }, transformerSku));
});
test('preserves other orders while blocking the wrong linked SKU', () => {
  assert.ok(productMismatch(wo, 'DT-0630-22KV-CU-OIL'));
  assert.ok(productMismatch(wo, 'DT-0630-11KV-CU-OIL'));
  assert.equal(productMismatch(wo, transformerSku), false);
  assert.equal(productMismatch({ number: 'other' }, 'DT-0630-22KV-CU-OIL'), false);
});
test('plant-specific candidates contain no inherited quantities', () => {
  assert.equal(reviewTemplate('NILS', transformerSku), null);
  assert.equal(reviewTemplate('NEMR', 'DT-0630-11KV-CU-OIL'), null);
  const { skus, notes } = reviewTemplate('NEMR', transformerSku);
  assert.equal(new Set(skus).size, skus.length);
  assert.match(notes, /11\/0\.800 kV/);
  assert.ok(skus.every(s => typeof s === 'string'));
  assert.ok(!skus.includes('RM-TRF-0399') && !skus.includes('RM-TRF-0389'));
});
