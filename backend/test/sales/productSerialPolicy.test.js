import test from 'node:test';
import assert from 'node:assert/strict';
import {addMonthsClamped,actualDispatch,warrantyView,validateShipmentSerials,unitCount} from '../../src/services/productSerialPolicy.js';
const shipped={state:'SHIPPED'},closed={status:'CLOSED',warrantyMonths:12};
const ship=date=>({status:'COMPLETED',gateOut:{at:date},serialRequiresGateOut:true});
test('warranty remains pending until SO closes; partial dispatches use own dates',()=>{
 const a=ship('2026-01-10T09:00:00Z'),b=ship('2026-01-20T09:00:00Z');
 assert.equal(warrantyView({...closed,status:'APPROVED'},a,shipped).status,'AWAITING_ORDER_CLOSE');
 assert.equal(warrantyView(closed,a,shipped,new Date('2026-12-15')).end.toISOString(),'2027-01-10T09:00:00.000Z');
 assert.equal(warrantyView(closed,b,shipped,new Date('2026-12-15')).end.toISOString(),'2027-01-20T09:00:00.000Z');
});
test('no invented dates or terms',()=>{
 assert.equal(actualDispatch({status:'POSTED',serialRequiresGateOut:true,dispatchedAt:'2026-01-01'}),null);
 assert.equal(warrantyView({...closed,warrantyMonths:null},ship('2026-01-01'),shipped).status,'TERMS_MISSING');
 assert.equal(warrantyView(closed,ship('2026-01-01'),{state:'ALLOCATED'}).status,'NOT_DISPATCHED');
 assert.equal(warrantyView({...closed,warrantyMonths:0},ship('2026-01-01'),shipped).status,'NO_WARRANTY');
});
test('month end and expiry edge cases',()=>{
 assert.equal(addMonthsClamped('2024-01-31T00:00:00Z',1).toISOString(),'2024-02-29T00:00:00.000Z');
 assert.equal(addMonthsClamped('2024-02-29T00:00:00Z',12).toISOString(),'2025-02-28T00:00:00.000Z');
 assert.equal(warrantyView(closed,ship('2026-01-01'),shipped,new Date('2026-12-15')).status,'EXPIRING');
 assert.equal(warrantyView(closed,ship('2026-01-01'),shipped,new Date('2027-01-01')).status,'EXPIRED');
 assert.equal(unitCount(1.5),null);
});
test('dispatch must contain exact unique physical units for each allocation',()=>{
 const lines=[{salesOrderLine:'l',quantity:2,allocations:[{workOrder:'w',quantity:2}]}],tracked=new Set(['l']);
 const a={_id:'a',salesOrderLine:'l',workOrder:'w',state:'ASSIGNED'},b={...a,_id:'b'};
 assert.equal(validateShipmentSerials(lines,[a,b],tracked),null);
 assert.ok(validateShipmentSerials(lines,[a,a],tracked));
 assert.ok(validateShipmentSerials(lines,[a,{...b,workOrder:'other'}],tracked));
 assert.ok(validateShipmentSerials(lines,[a,{...b,state:'SHIPPED'}],tracked));
 assert.ok(validateShipmentSerials(lines,[a],tracked));
});

test('Quality serial inheritance requires an exact allocation and refuses ambiguous partial shipments',async()=>{
  const {qualitySerialPlan}=await import('../../src/services/productSerialPolicy.js');
  const lines=[{salesOrderLine:'L',quantity:1,allocations:[{workOrder:'W',quantity:1}]}], tracked=new Set(['L']);
  const unit={_id:'1',salesOrderLine:'L',workOrder:'W',state:'ASSIGNED'};
  assert.deepEqual(qualitySerialPlan(lines,[unit],tracked),{rows:[unit],issue:null});
  assert.match(qualitySerialPlan(lines,[],tracked).issue,/Quality/);
  assert.match(qualitySerialPlan(lines,[unit,{...unit,_id:'2'}],tracked).issue,/partial shipment/);
  assert.match(qualitySerialPlan(lines,[{...unit,workOrder:'other'}],tracked).issue,/Quality/);
});
