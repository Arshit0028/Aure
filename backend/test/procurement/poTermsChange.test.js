import test from 'node:test';
import assert from 'node:assert/strict';
import {checkTermsChange, freshSteps} from '../../src/services/poTermsChange.js';
import {decideDocument} from '../../src/services/documentFlow.js';

const updatedAt = new Date('2026-12-18T10:00:00Z');
const po = {status:'PENDING_APPROVAL', updatedAt, approval:{status:'PENDING', requestId:'open'}};
const body = {expectedUpdatedAt:updatedAt.toISOString(), expectedRequest:'open', termsTemplate:'site', termsVersion:3};

test('only the reviewed, unapproved order and template can change', () => {
  checkTermsChange(po, body);
  checkTermsChange({status:'DRAFT',updatedAt}, {...body,expectedRequest:null});
  for (const change of [{status:'APPROVED'}, {status:'CLOSED'}, {status:'REJECTED'}, {approvedAt:updatedAt},
    {revision:1}, {approval:null}, {approval:{status:'APPROVED'}}, {updatedAt:new Date(0)}, {termsTemplate:'site',termsVersion:3}])
    assert.throws(() => checkTermsChange({...po,...change}, body));
  for (const change of [{expectedRequest:'old'}, {termsVersion:0}, {expectedUpdatedAt:null}, {termsTemplate:null}])
    assert.throws(() => checkTermsChange(po, {...body,...change}));
});

test('restart retains routing but clears prior decisions and recalculates the first deadline', () => {
  const steps = freshSteps([{order:1,user:'buyer',slaHours:2,status:'APPROVED',actedAt:updatedAt,actedBy:'buyer',comment:'ok'},
    {order:2,role:'manager',dueAt:updatedAt}], updatedAt);
  assert.equal(steps[0].user,'buyer');
  assert.equal(steps[1].role,'manager');
  assert.equal(steps[0].dueAt.toISOString(),'2026-12-18T12:00:00.000Z');
  assert.equal(steps[1].dueAt,undefined);
  assert.ok(steps.every(s => s.status === 'PENDING' && !s.actedAt && !s.actedBy && !s.comment));
  assert.throws(() => freshSteps([],updatedAt));
});

test('a stale approval screen cannot decide a replacement request', async () => {
  for (const requestId of ['old',undefined]) await assert.rejects(
    decideDocument({doc:{...po,termsChangedAt:updatedAt},entityType:'PurchaseOrder',requestId}), /Reload/);
});

test('order-only edits bind each catalogue number to a specific line and preserve prices', async () => {
  const {orderCopy}=await import('../../src/services/poTermsChange.js');
  const lines=[{_id:'one',rate:10,quantity:2},{_id:'two',rate:20,quantity:2}];
  const order={number:'PO-1',subTotal:60,grandTotal:60,lines};
  const copy={...order,clauses:[{heading:'Scope',text:'On site'}],
    lines:lines.map(l=>({...l,id:l._id,catalogueNo:'CAT-'+l._id}))};
  assert.deepEqual(orderCopy(order,copy).numbers,['CAT-one','CAT-two']);
  for (const patch of [{subTotal:90},{lines:[...copy.lines].reverse()},{lines:[]},{clauses:[]},{number:'other'}])
    assert.throws(()=>orderCopy(order,{...copy,...patch}));
});
