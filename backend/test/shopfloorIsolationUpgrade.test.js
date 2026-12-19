import test from 'node:test';
import assert from 'node:assert/strict';
import { allowedFloors, ownsAll, assignedPurchaseRequisition, floorAssignmentError, explicitFloorKey, explicitCatalogueFloor } from '../src/tenancy/shopfloorPolicy.js';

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


test('SS and Clean Room are assignable in either authorized single-plant workspace only',()=>{
  assert.deepEqual(allowedFloors({roleCodes:['PRODUCTION_MANAGER'],shopfloors:['SS','CLEAN_ROOM']}),['SS','CLEAN_ROOM']);
  assert.ok(floorAssignmentError({next:['SS'],supportedWorkspace:false,targetWorkspace:true}));
  assert.ok(floorAssignmentError({next:['CLEAN_ROOM'],supportedWorkspace:true,targetWorkspace:false}));
  for (const nationalWorkspace of [true,false]) {
    const context={supportedWorkspace:true,targetWorkspace:true,nationalWorkspace};
    assert.equal(floorAssignmentError({next:['SS','CLEAN_ROOM'],...context}),null);
    assert.ok(floorAssignmentError({next:['SS'],...context,multiPlant:true}));
    assert.ok(floorAssignmentError({before:['SS'],next:[],...context,multiPlant:true}));
    assert.equal(floorAssignmentError({before:['SS'],next:[],...context}),null);
  }
  assert.ok(floorAssignmentError({next:['OTHER'],nationalWorkspace:true}));
  assert.equal(floorAssignmentError({next:['OTHER'],nationalWorkspace:false}),null);
  assert.ok(floorAssignmentError({before:['OTHER'],next:[],nationalWorkspace:true,targetShared:true}));
  assert.ok(floorAssignmentError({before:['SS'],next:[],supportedWorkspace:false}));
});
test('floor resolution requires verified catalogue ownership and explicit grouping',()=>{
  const owners={national:'national',nemr:'nemr'};
  for(const plant of ['national','nemr']){
    assert.equal(explicitCatalogueFloor({plant,category:'SS'},owners),'SS');
    assert.equal(explicitCatalogueFloor({plant,category:'Clean Room'},owners),'CLEAN_ROOM');
  }
  assert.equal(explicitCatalogueFloor({plant:'other',category:'SS'},owners),null);
  assert.equal(explicitCatalogueFloor({category:'Clean Room'},owners),null);
  assert.equal(explicitCatalogueFloor({plant:'nemr',name:'SS pipe'},owners),null);
  assert.equal(explicitCatalogueFloor({plant:'nemr',category:'SS'},null),null);
});
test('new floors match explicit group names only; HR remains a shared team',()=>{
  assert.equal(explicitFloorKey('SS'),'SS');
  assert.equal(explicitFloorKey('Clean Room'),'CLEAN_ROOM');
  assert.equal(explicitFloorKey('SS pipe 2 inch'),null);
  assert.equal(explicitFloorKey('cleanroom panel fitting'),null);
  assert.equal(allowedFloors({roleCodes:['HR_EXECUTIVE','HR_MANAGER']}),null);
});
