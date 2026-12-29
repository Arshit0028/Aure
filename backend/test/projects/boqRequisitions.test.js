import test from 'node:test';
import assert from 'node:assert/strict';
import { allowedPoints, applyOrderCoverage, requirements, selection, orderOrigin } from '../../src/modules/projects/boqRequisitions.js';

const id = n => String(n).padStart(24,'0');
const item = id(3);
const points = [
  { _id:id(1), manager:id(7), code:'1', kind:'WORK', item:id(4), materials:[{item, planned:12, issued:3}] },
  { _id:id(2), manager:id(8), code:'1', kind:'MATERIAL', item, quantity:5, materials:[{item, planned:7}] },
];
const project = { manager:id(6), points };
const line = { item, point:id(1), quantity:1.75 };
const body = { lines:[line], requestKey:id(20), requiredBy:'2027-01-15' };

test('Store permission and operational project assignment are both required', () => {
  const permissions = ['inventory.create','inventory.read','projects.read','projects.update'];
  const actor = (_id, keys = permissions) => ({ _id, permissionSet:new Set(keys) });
  assert.deepEqual(allowedPoints(project, actor(id(6))), points);
  assert.deepEqual(allowedPoints(project, actor(id(7))), [points[0]]);
  assert.deepEqual(allowedPoints(project, actor(id(9))), []);
  assert.deepEqual(allowedPoints(project, actor(id(9),['*'])), points);
  for (const permission of permissions)
    assert.deepEqual(allowedPoints(project, actor(id(6), permissions.filter(k => k !== permission))), []);
});

test('same item on different points stays separate, including repeated printed numbers', () => {
  const totals = new Map([[id(1)+'/'+item, {requested:5, received:2}]]);
  const rows = requirements(points,totals);
  assert.deepEqual(rows.map(r => [r.point,r.open]), [[id(1),6],[id(2),5]]);
  assert.equal(requirements([{...points[1],materials:[]}])[0].open,5);
  assert.equal(requirements([{...points[0],kind:'PRODUCT',materials:[]}]).length,0);
  assert.equal(requirements([{...points[0],materials:[]}]).length,0);
});

test('approved excess, receipts and partial issues never create a negative or rounded-up allowance', () => {
  const input = [{...points[0],materials:[{item, planned:10, approvedLimit:12.125, issued:4}]}];
  const balance = (requested,received) => requirements(input,new Map([[id(1)+'/'+item,{requested,received}]]))[0].open;
  assert.equal(balance(0,0),8.12);
  assert.equal(balance(6,4),6.12);
  assert.equal(balance(6,0),2.12);
  assert.equal(balance(12,0),0);
});

test('requests strip prices, identity overrides and client-side approval data', () => {
  const result = selection({...body, status:'APPROVED', lines:[{...line,rate:500,description:'fake',uom:id(5),orderedQty:99}]});
  assert.deepEqual(result.lines,[line]);
  assert.equal(result.status,undefined);
  assert.equal(selection({...body, lines:[line,{...line,point:id(2)}]}).lines.length,2);
});

test('count receipts once in allocation order, including released and out-of-scope points', () => {
  const totals = new Map([[id(1)+'/'+item, {requested:5, ordered:4}]]);
  const visible = new Set([id(1)]);
  applyOrderCoverage(totals, {materialRequest:id(20),lines:[{item,receivedQty:4,allocations:[
    {projectPoint:id(2),quantity:3,releasedQty:1},
    {projectPoint:id(1),quantity:4},
  ]}]},visible);
  assert.equal(totals.size,1);
  assert.deepEqual(totals.get(id(1)+'/'+item), {requested:5,ordered:4,received:2});
  assert.equal(requirements(points, totals)[0].open,6);
  // Two cancelled units of a manual PO release two units of the plan.
  applyOrderCoverage(totals,{projectPoint:id(1),lines:[{item,quantity:5,receivedQty:1,cancelledQty:2}]},visible);
  const row = requirements(points, totals)[0];
  assert.equal(row.open,4);
  assert.equal(row.orderCapacity,5);
});

test('reject invalid dates, keys, duplicates and unsafe quantities', () => {
  for (const patch of [{requiredBy:'2027-02-29'},{priority:'NOW'},{requestKey:'x'},{lines:[]},
    {lines:[line,line]},{lines:[null]},{lines:[{...line,item:'bogus'}]},
    ...[null,true,'7',0,-1,1.005,Infinity,NaN,1e12].map(quantity => ({lines:[{...line,quantity}]}))])
    assert.throws(() => selection({...body,...patch}));
});

const request = {_id:id(30), source:'PROJECT_BOQ', nationalProject:id(40), lines:points.map((p,i) =>
  ({_id:id(10+i), projectPoint:p._id, item}))};
const allocations = request.lines.map(l=>({materialRequest:request._id,materialRequestLine:l._id,quantity:1}));
test('PO origin comes from exact allocation IDs, even with a common SKU', () => {
  assert.equal(orderOrigin([], [{item}]),null);
  assert.equal(orderOrigin([{source:'MANUAL'}],[{item}]),null);
  const multi = orderOrigin([request],[{item,allocations}]);
  assert.equal(multi.project,id(40));
  assert.equal(multi.point,undefined);
  assert.deepEqual(multi.selected.map(a => a.source.projectPoint),points.map(p => p._id));
  assert.equal(orderOrigin([request],[{item,allocations:[allocations[1]]}]).point,id(2));
});

test('a project PO cannot mix projects, manual items, ordinary PRs or forged allocations', () => {
  for (const other of [{...request,nationalProject:id(99)},{source:'MANUAL'}])
    assert.throws(() => orderOrigin([request,other],[{item,allocations}]));
  for (const lines of [[{item,allocations},{item:id(55)}],[{item:id(99),allocations}],
    [{item,allocations:[...allocations,allocations[0]]}],
    [{item,allocations:[{...allocations[0],materialRequestLine:id(99)}]}],
    [{item,allocations:[{...allocations[0],quantity:0}]}]])
    assert.throws(() => orderOrigin([request],lines));
});
