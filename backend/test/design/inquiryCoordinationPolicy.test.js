import test from 'node:test';
import assert from 'node:assert/strict';
import { managementOnly, canCoordinate, fingerprintOf, costingDecisionView, requestNext, responsibleSide } from '../../src/services/inquiryCoordinationPolicy.js';
const line = { _id: 'a', product: 'p', costingRequest: 'c', costingStatus: 'COSTED', costingVersion: 1, approvedPrice: 100, minimumPrice: 90, quantity: 2 };
test('individual performance requires an actual management or administrator role', () => {
  assert.equal(managementOnly({ roleCodes: ['SALES_MANAGER'], permissionSet: new Set(['admin.update']) }), false);
  assert.equal(managementOnly({ roleCodes: ['MANAGEMENT'] }), true);
  assert.equal(managementOnly({ roleCodes: ['ADMIN'] }), true);
  assert.equal(canCoordinate({ roleCodes: ['SALES_COORDINATOR'] }), true);
  assert.equal(managementOnly({ roleCodes: ['SALES_COORDINATOR'] }), false);
});
test('commercial acceptance follows the exact version, quantity and price', () => {
  const fingerprint = fingerprintOf([line]);
  const history = [{ fingerprint, decision: 'ACCEPTED' }];
  assert.equal(costingDecisionView([line], history).status, 'ACCEPTED');
  for (const patch of [{ costingVersion: 2 }, { quantity: 3 }, { approvedPrice: 120 }]) assert.equal(costingDecisionView([{ ...line, ...patch }], history).status, 'PENDING');
  assert.equal(costingDecisionView([{ ...line, costingStatus: 'PENDING' }], history).status, 'AWAITING_COSTING');
  assert.equal(fingerprintOf([{ ...line, bom: 'b', costingBom: 'old' }]), null);
});
test('document requests require a submission before review and revision before resubmission', () => {
  assert.equal(requestNext('REQUESTED', 'ACCEPT'), null);
  assert.equal(requestNext('REQUESTED', 'SUBMIT'), 'SUBMITTED');
  assert.equal(requestNext('SUBMITTED', 'REVISE'), 'REVISION_REQUIRED');
  assert.equal(requestNext('REVISION_REQUIRED', 'SUBMIT'), 'SUBMITTED');
  assert.equal(requestNext('SUBMITTED', 'ACCEPT'), 'ACCEPTED');
  assert.equal(requestNext('ACCEPTED', 'SUBMIT'), null);
  assert.equal(responsibleSide('SUBMITTED'), 'SALES');
  assert.equal(responsibleSide('REVISION_REQUIRED'), 'DESIGN');
});
