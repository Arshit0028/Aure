import test from 'node:test';
import assert from 'node:assert/strict';
import { canReleaseWorkOrderStatus, retireWorkOrderApproval } from '../../src/services/woApproval.js';
import { resolvePolicy, isApprovalRequired, submitForApproval, assertApproved } from '../../src/services/approvalEngine.js';
import { ApprovalRequest } from '../../src/models/index.js';
import { DOCUMENT_TYPES } from '../../src/services/approvalConfig.js';

test('standalone work order approval is not required; other document types remain configurable', async () => {
  assert.equal(await resolvePolicy({ module: 'production', documentType: 'WorkOrder' }), null);
  assert.equal(await isApprovalRequired({ module: 'production', documentType: 'WorkOrder' }), false);
  assert.deepEqual(await submitForApproval({ module: 'production', entityType: 'WorkOrder' }), { required: false, state: { status: 'NOT_REQUIRED' }, request: null });
  assert.equal((await assertApproved({ entityType: 'WorkOrder' })).ok, true);
  assert.equal(DOCUMENT_TYPES.some(t => t.documentType === 'WorkOrder'), false);
  for (const kind of ['Bom', 'DesignRevision', 'PurchaseOrder', 'Shipment']) {
    assert.equal(DOCUMENT_TYPES.some(t => t.documentType === kind), true);
  }
});

test('direct release accepts only pre-release work orders, not rejected or terminal ones', () => {
  for (const state of ['DRAFT', 'PENDING_APPROVAL', 'APPROVED']) assert.equal(canReleaseWorkOrderStatus(state), true);
  for (const state of ['REJECTED', 'CANCELLED', 'RELEASED', 'IN_PROGRESS', 'PARTIAL', 'COMPLETED', 'CLOSED', null]) assert.equal(canReleaseWorkOrderStatus(state), false);
});

test('retiring a request scopes the update to pending approvals of the exact WO', async t => {
  const session = {};
  t.mock.method(ApprovalRequest, 'updateMany', async (filter, update, options) => {
    assert.deepEqual(filter, { entityType: 'WorkOrder', entityId: 'wo-id', status: 'PENDING' });
    assert.equal(update.$set.status, 'CANCELLED');
    assert.equal(update.$push.history.action, 'CANCEL');
    assert.equal(options.session, session);
    return { modifiedCount: 0 };
  });
  const wo = { _id: 'wo-id', status: 'PENDING_APPROVAL', approval: { status: 'PENDING', requestId: 'old-request' } };
  await retireWorkOrderApproval(wo, { _id: 'operator' }, session);
  assert.deepEqual(wo.approval, { status: 'NOT_REQUIRED', requestId: 'old-request' });
  const approved = { _id: 'wo-id', status: 'APPROVED', approval: { status: 'APPROVED', requestId: 'history' } };
  await retireWorkOrderApproval(approved, {}, session);
  assert.deepEqual(approved.approval, { status: 'APPROVED', requestId: 'history' });
});
