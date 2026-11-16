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

import { shortfall } from '../../src/services/storeRequisition.js';
test('PR for shortfall orders open − free − already on PR, never negative', () => {
  assert.equal(shortfall({ open: 10, free: 4, onPr: 0 }), 6);
  assert.equal(shortfall({ open: 10, free: 4, onPr: 6 }), 0, 'a second click orders nothing');
  assert.equal(shortfall({ open: 10, free: -3, onPr: 0 }), 10, 'negative stock is treated as none');
  assert.equal(shortfall({ open: 2, free: 50, onPr: 0 }), 0);
});
