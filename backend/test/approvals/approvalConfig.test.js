import test from 'node:test';
import assert from 'node:assert/strict';
import { normaliseRules, DOCUMENT_TYPES, canApproveIn, isManagement } from '../../src/services/approvalConfig.js';
import { namedOn } from '../../src/services/approvalEngine.js';

const PO = DOCUMENT_TYPES.find((t) => t.documentType === 'PurchaseOrder');
const QT = DOCUMENT_TYPES.find((t) => t.documentType === 'Quotation');
const U = (id, name, perms, active = true) => [id, { _id: id, name, active, _perms: new Set(perms) }];
const people = new Map([
  U('aaaaaaaaaaaaaaaaaaaaaaa1', 'MD', ['admin.read', 'purchase.approve']),
  U('aaaaaaaaaaaaaaaaaaaaaaa2', 'Buyer', ['purchase.create']),
  U('aaaaaaaaaaaaaaaaaaaaaaa3', 'Left', ['purchase.approve'], false),
  U('aaaaaaaaaaaaaaaaaaaaaaa4', 'Accounts head', ['accounts.approve']),
]);
const roles = new Map([['bbbbbbbbbbbbbbbbbbbbbbb1', { _id: 'bbbbbbbbbbbbbbbbbbbbbbb1', code: 'MANAGEMENT', name: 'Management' }]]);
const departments = new Map([['ccccccccccccccccccccccc1', { _id: 'ccccccccccccccccccccccc1', name: 'Finance' }]]);
const dir = { people, roles, departments };

test('a specific user, a role and a department head as approvers', () => {
  const { rules, problems } = normaliseRules(PO, [
    { minAmount: 0, maxAmount: 200000, steps: [{ approverType: 'USER', user: 'aaaaaaaaaaaaaaaaaaaaaaa1' }] },
    { minAmount: 200001, maxAmount: null, steps: [{ approverType: 'ROLE', role: 'bbbbbbbbbbbbbbbbbbbbbbb1' }, { approverType: 'DEPARTMENT_HEAD', department: 'ccccccccccccccccccccccc1', slaHours: 48 }] },
  ], dir);
  assert.deepEqual(problems, []);
  assert.equal(rules[0].steps[0].user, 'aaaaaaaaaaaaaaaaaaaaaaa1');
  assert.equal(rules[0].steps[0].name, 'MD');
  assert.equal(rules[1].maxAmount, Number.MAX_SAFE_INTEGER);
  assert.equal(rules[1].steps[1].name, 'Head of Finance');
  assert.equal(rules[1].steps[1].order, 2);
});

test('refused: a user who cannot approve, an inactive user, no approver, overlapping bands, a sales-only type', () => {
  const p = (rules) => normaliseRules(PO, rules, dir).problems.join(' ');
  assert.match(p([{ steps: [{ approverType: 'USER', user: 'aaaaaaaaaaaaaaaaaaaaaaa2' }] }]), /Buyer cannot approve purchase orders/);
  assert.match(p([{ steps: [{ approverType: 'USER', user: 'aaaaaaaaaaaaaaaaaaaaaaa3' }] }]), /Left is not an active user/);
  assert.match(p([{ steps: [] }]), /add at least one approver/);
  assert.match(p([{ steps: [{ approverType: 'MANAGER' }] }]), /choose who approves/);
  assert.match(p([{ minAmount: 0, maxAmount: 100, steps: [{ approverType: 'USER', user: 'aaaaaaaaaaaaaaaaaaaaaaa1' }] }, { minAmount: 50, steps: [{ approverType: 'ROLE', role: 'bbbbbbbbbbbbbbbbbbbbbbb1' }] }]), /cover the same values/);
  assert.match(p([{ minAmount: 500, maxAmount: 100, steps: [{ approverType: 'ROLE', role: 'bbbbbbbbbbbbbbbbbbbbbbb1' }] }]), /"up to" must be at least "from"/);
  assert.match(p([{ steps: [{ approverType: 'USER', user: 'aaaaaaaaaaaaaaaaaaaaaaa1' }, { approverType: 'USER', user: 'aaaaaaaaaaaaaaaaaaaaaaa1' }] }]), /already an approver of an earlier step/);
  /* Sales allows the requester's manager and an auto-approve band. */
  assert.deepEqual(normaliseRules(QT, [{ autoApprove: true, steps: [] }, { minAmount: 1, steps: [{ approverType: 'MANAGER' }] }], dir).problems, []);
});

test('permission helpers', () => {
  assert.equal(canApproveIn(new Set(['purchase.approve']), 'purchase'), true);
  assert.equal(canApproveIn(new Set(['purchase.create']), 'purchase'), false);
  assert.equal(canApproveIn(new Set(['approvals.approve']), 'accounts'), true);
  assert.equal(isManagement(new Set(['admin.read'])), true);
  assert.equal(isManagement(new Set(['accounts.approve'])), false);
});

test('an approver is named on a request through a user step, a role step or a department they head', () => {
  const req = { requestedBy: 'r1', steps: [{ approverType: 'USER', user: 'u1' }, { approverType: 'ROLE', role: 'role1' }, { approverType: 'DEPARTMENT_HEAD', department: 'd1' }] };
  assert.equal(namedOn(req, { _id: 'u1', roles: [] }), true);
  assert.equal(namedOn(req, { _id: 'u2', roles: ['role1'] }), true);
  assert.equal(namedOn(req, { _id: 'u3', roles: [] }, { headOf: ['d1'] }), true);
  assert.equal(namedOn(req, { _id: 'r1', roles: [] }), true, 'the requester');
  assert.equal(namedOn(req, { _id: 'u9', roles: ['other'] }), false, 'anyone else');
});
