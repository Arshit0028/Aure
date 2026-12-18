import test from 'node:test';
import assert from 'node:assert/strict';
import { DocumentTermsTemplate } from '../../src/models/documentCentre.js';
import { orderTerms } from '../../src/services/purchaseOrders.js';

test('only active templates for the right PO type can be selected and revisions stay pinned', async t => {
  const id = '012345678901234567890123';
  const original = { _id:id, version:2, title:'Example', clauses:[{text:'First'}] };
  t.mock.method(DocumentTermsTemplate,'findOne',filter => ({lean: async () => {
    assert.equal(filter.isActive,true);
    if (filter.module === 'SERVICE_PURCHASE_ORDER') return null;
    assert.equal(filter.module,'PURCHASE_ORDER');
    return filter._id === id || filter.isDefault ? original : null;
  }}));
  const picked = await orderTerms(false,id,2);
  original.clauses[0].text = 'Edited';
  assert.equal(picked.clauses[0].text,'First');
  assert.equal((await orderTerms(false)).version,2);
  assert.equal(await orderTerms(true,undefined,0),null);
  await assert.rejects(orderTerms(false,id,1),/changed/);
  await assert.rejects(orderTerms(false,undefined,0),/changed/);
  await assert.rejects(orderTerms(true,id,2),/active template/);
  await assert.rejects(orderTerms(false,'invalid'),/valid terms/);
});
