import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { plantContext } from '../../src/tenancy/plantScope.js';
import { effectiveLevel, conditionFor, install, primeRules } from '../../src/tenancy/ownerScope.js';
import { makesLoop } from '../../src/services/visibility.js';

const U1 = new mongoose.Types.ObjectId(); const U2 = new mongoose.Types.ObjectId(); const MGR = new mongoose.Types.ObjectId();
const rules = [{ role: 'SALES_EXECUTIVE', module: 'sales', level: 'OWN' }, { role: 'SALES_MANAGER', module: 'sales', level: 'TEAM' }];

test('levels: a rule restricts; no rule = all; widest role wins; admin and management always all', () => {
  assert.equal(effectiveLevel({ roleCodes: ['SALES_EXECUTIVE'], rules, module: 'sales' }), 'OWN');
  assert.equal(effectiveLevel({ roleCodes: ['SALES_EXECUTIVE'], rules, module: 'purchase' }), 'ALL', 'nothing changes until a rule is set');
  assert.equal(effectiveLevel({ roleCodes: ['SALES_EXECUTIVE', 'SALES_MANAGER'], rules, module: 'sales' }), 'TEAM');
  assert.equal(effectiveLevel({ roleCodes: ['SALES_EXECUTIVE', 'MANAGEMENT'], rules, module: 'sales' }), 'ALL');
  assert.equal(effectiveLevel({ roleCodes: ['SALES_EXECUTIVE'], permissions: new Set(['admin.update']), rules, module: 'sales' }), 'ALL');
});

test('ownership is a rule inside a department: someone with no permission in the module is not narrowed', () => {
  const design = new Set(['design.read', 'design.update', 'design.approve']);
  assert.equal(effectiveLevel({ roleCodes: ['DESIGN_APPROVER'], permissions: design, rules, module: 'sales', defaultLevel: 'OWN' }), 'ALL', 'the Design Head reads orders handed to Design');
  assert.equal(effectiveLevel({ roleCodes: ['SALES_EXECUTIVE'], permissions: new Set(['sales.read', 'sales.create']), rules, module: 'sales' }), 'OWN', 'a salesperson still sees their own');
  assert.equal(effectiveLevel({ roleCodes: ['NEWROLE'], permissions: new Set(['sales.read']), rules, module: 'sales', defaultLevel: 'OWN' }), 'OWN', 'a sales role with no rule is still deny-by-default');
});

test('the filter: own (or authored, before owners were set), shared with me, and approvals I can act on', () => {
  const c = conditionFor({ level: 'OWN', userId: U1, canApprove: true });
  assert.equal(c.$or.length, 4);
  assert.deepEqual(c.$or[0].owner.$in.map(String), [String(U1)]);
  assert.deepEqual(c.$or[3], { status: 'PENDING_APPROVAL' });
  const t = conditionFor({ level: 'TEAM', userId: MGR, team: [U1, U2] });
  assert.deepEqual(t.$or[0].owner.$in.map(String), [MGR, U1, U2].map(String));
  assert.equal(conditionFor({ level: 'ALL', userId: U1 }), null);
});

test('enforced on the query itself: user 1 is filtered to their own; a manager to their team; no request = unrestricted', async () => {
  primeRules(rules);
  const schema = new mongoose.Schema({ number: String, status: String, createdBy: mongoose.Schema.Types.ObjectId });
  install('Quotation', schema);
  const hook = schema.s.hooks._pres.get('find')[0].fn;
  const runAs = (user) => new Promise((resolve, reject) => {
    plantContext({ user }, {}, async () => {
      const q = { conds: [], getOptions: () => ({}), and(c) { this.conds.push(...c); } };
      try { await hook.call(q); resolve(q.conds); } catch (e) { reject(e); }
    });
  });
  const own = await runAs({ _id: U1, roleCodes: ['SALES_EXECUTIVE'], permissionSet: new Set(['sales.read']) });
  assert.equal(own.length, 1);
  assert.deepEqual(own[0].$or[0].owner.$in.map(String), [String(U1)]);
  const admin = await runAs({ _id: U2, roleCodes: ['ADMIN'], permissionSet: new Set(['admin.update']) });
  assert.equal(admin.length, 0, 'admin unrestricted');
  const q = { conds: [], getOptions: () => ({}), and(c) { this.conds.push(...c); } };
  await hook.call(q);
  assert.equal(q.conds.length, 0, 'scripts / system work unrestricted');
  assert.ok(schema.path('owner') && schema.path('sharedWith'), 'owner and sharedWith added');
});

test('reports-to cannot make a loop', () => {
  const managerOf = new Map([[String(U1), String(MGR)], [String(MGR), null]]);
  assert.equal(makesLoop(MGR, U1, managerOf), true, 'manager cannot report to their own report');
  assert.equal(makesLoop(U2, MGR, managerOf), false);
  assert.equal(makesLoop(U1, U1, managerOf), true);
});


test('individual visibility overrides broad role settings without changing management privileges',()=>{
  const base={roleCodes:['SALES_EXECUTIVE','SALES_MANAGER'],permissions:new Set(['sales.read']),rules,module:'sales'};
  assert.equal(effectiveLevel({...base,individual:{sales:'OWN'}}),'OWN');
  assert.equal(effectiveLevel({...base,individual:{sales:'TEAM'}}),'TEAM');
  assert.equal(effectiveLevel({...base,individual:{purchase:'OWN'}}),'TEAM');
  assert.equal(effectiveLevel({...base,roleCodes:['MANAGEMENT'],individual:{sales:'OWN'}}),'ALL');
});


test('explicit NONE denies all matching ownership records even with broader roles',()=>{
 const base={roleCodes:['SALES_MANAGER'],permissions:new Set(['sales.read','sales.approve']),rules,module:'sales'};
 assert.equal(effectiveLevel({...base,individual:{sales:'NONE'}}),'NONE');
 assert.deepEqual(conditionFor({level:'NONE',userId:U1,canApprove:true}),{_id:{$in:[]}});
});
