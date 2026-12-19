import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizedClauses, termsSnapshot, revisionBaseline, editableApprovedOrder, baselineMatches, decisionProblem, termsOnlyPatch } from '../../src/services/poTermsRevisionPolicy.js';
const po={number:'CI-PO',plant:'plant-1',supplier:'supplier-1',status:'APPROVED',approval:{status:'APPROVED',requestId:'request'},receiptStatus:'NOT_RECEIVED',billingStatus:'NOT_BILLED',revision:0,subTotal:100,taxTotal:18,grandTotal:118,termsTitle:'Terms',termsVersion:4,terms:[{heading:'Payment',body:'Original',sortOrder:1}]};
const proposal={status:'PENDING_APPROVAL',requestId:'draft-id',requestedBy:'buyer',base:revisionBaseline(po)};
test('only approved unexecuted orders may propose terms changes',()=>{
  assert.equal(editableApprovedOrder(po),true);
  for(const v of [{status:'DRAFT'},{receiptStatus:'PARTIAL'},{billingStatus:'BILLED'},{plant:null},{approval:{status:'PENDING'}}])assert.equal(editableApprovedOrder({...po,...v}),false);
});
test('terms revisions detect changes to amount, supplier, version, scope, approval, and clauses',()=>{
  for(const v of [{subTotal:120},{taxTotal:20},{grandTotal:119},{plant:'plant-2'},{supplier:'another'},{termsVersion:3},{terms:[{body:'New'}]},{revision:1},{termsRevisionNo:1},{approval:{requestId:'different'}}])assert.equal(baselineMatches({...po,...v},proposal.base),false);
  assert.equal(baselineMatches({...po,updatedAt:new Date()},proposal.base),true);
});
test('only a pending revision matching the reviewed id may be decided, with another approver',()=>{
  assert.equal(decisionProblem(po,proposal,'manager','draft-id','APPROVE'),null);
  assert.ok(decisionProblem(po,proposal,'buyer','draft-id','APPROVE'));
  assert.ok(decisionProblem(po,proposal,'manager','wrong','APPROVE'));
  assert.ok(decisionProblem({...po,grandTotal:119},proposal,'manager','draft-id','APPROVE'));
  assert.equal(decisionProblem({...po,status:'CANCELLED'},proposal,'manager','draft-id','REJECT'),null);
});
test('clauses retain sequence and require real text',()=>{
  assert.deepEqual(normalizedClauses([{heading:'Payment',body:'15%'},{body:'continued'}]),[{heading:'Payment',body:'15%',sortOrder:1},{heading:'',body:'continued',sortOrder:2}]);
  assert.throws(()=>normalizedClauses([{body:' '}]));
  assert.throws(()=>normalizedClauses([]));
  assert.equal(termsSnapshot(po).clauses[0].body,'Original');
});

test('approval patch contains contractual terms and approval attribution only',()=>{
  const patch=termsOnlyPatch({clauses:[{body:'Revised'}],title:'V3',version:3}, {_id:'manager',name:'Manager'}, new Date(),1);
  for (const k of ['lines','supplier','status','approval','grandTotal','subTotal','taxTotal','revision'])assert.equal(Object.hasOwn(patch,k),false);
  assert.equal(patch.terms[0].body,'Revised');assert.equal(patch.termsRevisionApprovedBy,'manager');
});
