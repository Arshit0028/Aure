import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requestable, smrStatusFromLines } from '../../src/services/storeRequisition.js';
import { requisitionFingerprint } from '../../src/services/procurementWorkflow.js';

test('SMR: requestable = BOM required − net issued − already open on other SMRs, never negative', () => {
  assert.equal(requestable({ required: 10, netIssued: 3, openOnSmr: 2 }), 5);
  assert.equal(requestable({ required: 10, netIssued: 8, openOnSmr: 5 }), 0);
});

test('SMR status follows its lines: approved → partial → completed', () => {
  assert.equal(smrStatusFromLines([{ requestedQty: 5, issuedQty: 0 }]), 'APPROVED');
  assert.equal(smrStatusFromLines([{ requestedQty: 5, issuedQty: 2 }, { requestedQty: 1, issuedQty: 0 }]), 'PARTIAL');
  assert.equal(smrStatusFromLines([{ requestedQty: 5, issuedQty: 5 }, { requestedQty: 1, issuedQty: 1 }]), 'COMPLETED');
});

test('manual PR double-submit fingerprint ignores line order, not quantities', () => {
  const a = requisitionFingerprint([{ item: 'x', quantity: 2 }, { item: 'y', quantity: 5 }]);
  const b = requisitionFingerprint([{ item: 'y', quantity: 5 }, { item: 'x', quantity: 2 }]);
  const c = requisitionFingerprint([{ item: 'y', quantity: 5 }, { item: 'x', quantity: 3 }]);
  assert.equal(a, b);
  assert.notEqual(a, c);
});
