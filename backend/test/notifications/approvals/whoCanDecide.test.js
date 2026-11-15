import test from 'node:test';
import assert from 'node:assert/strict';
import { whoCanDecide } from '../../src/services/approvalConfig.js';

const person = (id, name, roleIds, perms, extra = {}) => ({ _id: id, name, active: true, _roleIds: roleIds, _perms: new Set(perms), _department: null, ...extra });
const ACC = 'r-accounts'; const MGT = 'r-management'; const BUY = 'r-buyer';
const people = [
  person('u1', 'Meera (accountant)', [ACC], ['accounts.read', 'accounts.post', 'approvals.read']),
  person('u2', 'Priya (management)', [MGT], ['approvals.approve', 'purchase.approve', 'accounts.approve']),
  person('u3', 'Karan (purchase manager)', [BUY], ['purchase.approve']),
  person('u4', 'Left the company', [MGT], ['approvals.approve'], { active: false }),
];
const departments = [{ _id: 'd1', name: 'Finance', head: 'u1' }, { _id: 'd2', name: 'Stores', head: null }];
const dir = { people, departments };
const role = (id) => ({ approverType: 'ROLE', role: id });

test('approval setup: a role whose holders can reach the decision is fine; the names are given', () => {
  const ok = whoCanDecide(role(MGT), 'VendorBill', dir);
  assert.deepEqual([ok.count, ok.names, ok.problem], [1, ['Priya (management)'], null]);
  const po = whoCanDecide(role(BUY), 'PurchaseOrder', dir);
  assert.equal(po.problem, null, 'a purchase order is decided with purchase.approve on its own screen');
});

test('approval setup: a vendor bill is decided in the inbox only — a role without approvals.approve leaves it waiting', () => {
  const stuck = whoCanDecide(role(ACC), 'VendorBill', dir);
  assert.equal(stuck.count, 0);
  assert.match(stuck.problem, /Nobody in this role can decide it: the role does not carry approvals\.approve/);
  assert.match(stuck.problem, /waits until an administrator overrides it/);
  const buyer = whoCanDecide(role(BUY), 'VendorBill', dir);
  assert.match(buyer.problem, /approvals\.approve/, 'purchase.approve does not reach a vendor bill');
});

test('approval setup: an expense or a journal needs accounts.approve or the inbox', () => {
  assert.match(whoCanDecide(role(ACC), 'Expense', dir).problem, /accounts\.approve, or approvals\.approve/);
  assert.equal(whoCanDecide(role(MGT), 'JournalEntry', dir).problem, null);
});

test('approval setup: a named person, a role nobody holds, a department head', () => {
  assert.equal(whoCanDecide({ approverType: 'USER', user: 'u2' }, 'Expense', dir).problem, null);
  assert.match(whoCanDecide({ approverType: 'USER', user: 'u1' }, 'Expense', dir).problem, /Meera \(accountant\) cannot decide it/);
  assert.match(whoCanDecide({ approverType: 'USER', user: 'u4' }, 'Expense', dir).problem, /not an active user/);
  assert.match(whoCanDecide(role('r-nobody'), 'Bom', dir).problem, /No active user holds this role/);
  assert.match(whoCanDecide({ approverType: 'DEPARTMENT_HEAD', department: 'd1' }, 'Expense', dir).problem, /head of the department cannot decide it/);
  assert.match(whoCanDecide({ approverType: 'DEPARTMENT_HEAD', department: 'd2' }, 'Expense', dir).problem, /no head and no active member/);
});

test('approval setup: documents this check does not cover are left alone', () => {
  assert.equal(whoCanDecide(role(ACC), 'SalesOrder', dir), null);
  assert.equal(whoCanDecide(role(ACC), 'Quotation', dir), null);
});
