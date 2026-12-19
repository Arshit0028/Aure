import test from 'node:test';
import assert from 'node:assert/strict';
import { allowedFloors, ownsAll, assignedPurchaseRequisition, floorAssignmentError, nationalFloorKey } from '../src/tenancy/shopfloorPolicy.js';

test('each dedicated floor stays isolated, even for a floor manager', () => {
  for (const floor of ['TRANSFORMER','HT_PANEL','LT_PANEL','MEDICAL','CSS','BUS_DUCT','POWDER_COATING']) {
    assert.deepEqual(allowedFloors({roleCodes:['PRODUCTION_MANAGER'],shopfloors:[floor],permissionSet:new Set(['production.approve'])}),[floor]);
  }
});
test('unassigned production/design accounts fail closed; shared teams stay shared', () => {
  assert.deepEqual(allowedFloors({roleCodes:['PRODUCTION_OPERATOR']}),[]);
  assert.deepEqual(allowedFloors({roleCodes:['DESIGN_APPROVER']}),[]);
  assert.equal(allowedFloors({roleCodes:['STORE_MANAGER']}),null);
});
test('only explicit administrator/management permissions bypass shop-floor scope', () => {
  assert.equal(allowedFloors({roleCodes:['MANAGEMENT'],shopfloors:['MEDICAL']}),null);
  assert.equal(allowedFloors({permissionSet:new Set(['admin.update'])}),null);
  assert.deepEqual(allowedFloors({roleCodes:['DESIGN_ENGINEERING'],shopfloors:['HT_PANEL'],permissionSet:new Set(['approvals.approve'])}),['HT_PANEL']);
});
test('Other never silently expands into CSS or Bus Duct', () => {
  assert.deepEqual(allowedFloors({shopfloors:['OTHER']}),['OTHER']);
  assert.deepEqual(allowedFloors({shopfloors:['INVALID']}),[]);
});
test('mixed and missing product references are rejected on floor-level commercial documents', () => {
  assert.equal(ownsAll(['A','A'],new Set(['A'])),true);
  assert.equal(ownsAll(['A','B'],new Set(['A'])),false);
  assert.equal(ownsAll([],new Set(['A'])),false);
  assert.equal(ownsAll([null],new Set(['A'])),false);
});

 test('purchase assignment grants only submitted requisitions to an authorized buyer',()=>{const u={_id:'buyer',permissionSet:new Set(['purchase.read','purchase.update'])};assert.deepEqual(assignedPurchaseRequisition(u),{'assignment.to':'buyer',status:{$nin:['DRAFT','REJECTED','CANCELLED','CLOSED','COMPLETED']}});assert.equal(assignedPurchaseRequisition({_id:'buyer',permissionSet:new Set(['production.read'])}),null);assert.equal(assignedPurchaseRequisition({_id:'buyer',permissionSet:new Set(['purchase.read'])}),null);});


test('National floors are explicit and cannot be added in NEMR or to an employee outside National',()=>{
  assert.deepEqual(allowedFloors({roleCodes:['PRODUCTION_MANAGER'],shopfloors:['SS','CLEAN_ROOM']}),['SS','CLEAN_ROOM']);
  assert.ok(floorAssignmentError({next:['SS'],nationalWorkspace:false,targetNational:true}));
  assert.ok(floorAssignmentError({next:['CLEAN_ROOM'],nationalWorkspace:true,targetNational:false}));
  assert.equal(floorAssignmentError({next:['SS','CLEAN_ROOM'],nationalWorkspace:true,targetNational:true}),null);
  assert.ok(floorAssignmentError({next:['OTHER'],nationalWorkspace:true,targetNational:true}));
  assert.equal(floorAssignmentError({before:['OTHER'],next:['OTHER','SS'],nationalWorkspace:true,targetNational:true}),null);
  assert.ok(floorAssignmentError({before:['OTHER'],next:['SS'],nationalWorkspace:true,targetNational:true,targetShared:true}));
  assert.equal(floorAssignmentError({next:['OTHER'],nationalWorkspace:false}),null);
  assert.ok(floorAssignmentError({before:['SS'],next:[],nationalWorkspace:false}));
});
test('new floors match explicit group names only; HR remains a shared team',()=>{
  assert.equal(nationalFloorKey('SS'),'SS');
  assert.equal(nationalFloorKey('Clean Room'),'CLEAN_ROOM');
  assert.equal(nationalFloorKey('SS pipe 2 inch'),null);
  assert.equal(nationalFloorKey('cleanroom panel fitting'),null);
  assert.equal(allowedFloors({roleCodes:['HR_EXECUTIVE','HR_MANAGER']}),null);
});
