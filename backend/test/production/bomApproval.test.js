import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bomApprovalOf } from '../../src/services/workOrderDesign.js';

test('a BOM approved through the approval engine counts for the work order carrying that version', () => {
  const r = bomApprovalOf({ bomVersion: 2, bom: { version: 2, status: 'APPROVED', approval: { approvedAt: '2026-10-01' } } });
  assert.equal(r.approved, true);
  assert.equal(r.via, 'BOM_APPROVAL');
});

test('the per-work-order stamp still counts on its own', () => {
  assert.equal(bomApprovalOf({ bomApprovedAt: new Date(), bom: { version: 1, status: 'DRAFT' } }).via, 'WORK_ORDER');
});

test('a BOM still pending approval is not approved — no bypass', () => {
  const r = bomApprovalOf({ bomVersion: 1, bom: { version: 1, status: 'PENDING_APPROVAL' } });
  assert.equal(r.approved, false);
  assert.equal(r.bomStatus, 'PENDING_APPROVAL');
});

test('an approved BOM of a different version than the work order carries is not approved', () => {
  const r = bomApprovalOf({ bomVersion: 1, bom: { version: 2, status: 'APPROVED' } });
  assert.equal(r.approved, false);
  assert.match(r.reason, /v1/);
});

test('an unpopulated BOM reference is not read as approved', () => {
  assert.equal(bomApprovalOf({ bom: '65f000000000000000000001' }).approved, false);
});
