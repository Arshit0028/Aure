import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expand, withImplied, grantingKeys } from '../../src/utils/permissions.js';
import { validateFields, ENTITIES } from '../../src/services/documents/businessDocuments.js';
import { documentsLine } from '../../src/services/o2c/lifecycle.js';

test('design does the costing: design.X brings costing.X, nothing more', () => {
  const set = withImplied(expand(['design.read', 'design.update']));
  assert.ok(set.has('costing.read') && set.has('costing.update'));
  assert.ok(!set.has('costing.approve'), 'approve only with design.approve');
  assert.ok(!set.has('costing.create'), 'raising costing requests stays with Sales');
  assert.ok(withImplied(expand(['design.approve'])).has('costing.approve'));
  assert.ok(!withImplied(expand(['sales.read'])).has('costing.read'));
});

test('an explicit deny still wins over an implied permission (as in loadUserWithPermissions)', () => {
  const set = withImplied(expand(['design.update']));
  for (const denied of ['costing.update']) set.delete(denied);
  assert.ok(!set.has('costing.update'));
});

test('notification lookups count the keys that imply a permission', () => {
  assert.deepEqual(grantingKeys('costing.update').sort(), ['costing.update', 'design.update']);
  assert.deepEqual(grantingKeys('sales.read'), ['sales.read']);
});

test('technical documents on a sales order take a customer approval status at upload', () => {
  const cfg = ENTITIES.SalesOrder;
  assert.equal(validateFields(cfg, { docType: 'GTP', approvalStatus: 'approved' }).approvalStatus, 'APPROVED');
  assert.equal(validateFields(cfg, { docType: 'DRAWING' }).approvalStatus, undefined, 'defaults later to REVIEWING');
  assert.throws(() => validateFields(cfg, { docType: 'DRAWING', approvalStatus: 'MAYBE' }), /Reviewing, Approved, Not approved or On hold/);
  assert.ok(cfg.permissions.read.includes('design.read'), 'Design reads the order documents it is handed');
  assert.ok(!cfg.permissions.write.includes('design.update'), 'only Sales attaches and sets the status');
});

test('the handover line names each document and its approval', () => {
  assert.equal(documentsLine([{ docType: 'GTP', approvalStatus: 'APPROVED' }, { docType: 'DRAWING', approval: { status: 'NOT_APPROVED' } }, { docType: 'CUSTOMER_PO' }]), 'GTP approved · Drawing not approved · PO');
  assert.equal(documentsLine([]), 'no documents attached on the order');
});
