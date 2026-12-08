import test from 'node:test';
import assert from 'node:assert/strict';
import {legacyAllocationDecision,eligibleSerialLine} from '../../src/services/serialAssignmentPolicy.js';
const order={status:'DRAFT',lines:[{quantity:87}]};
const wo={status:'DRAFT',productionStage:'ENGINEERING'};
test('planned legacy WOs do not prevent serial allocation',()=>{assert.equal(legacyAllocationDecision({order}), 'SAFE_NEW_ALLOCATION');for(const stage of ['ORDER_RECEIVED','ENGINEERING','READY_FOR_PRODUCTION','MATERIAL_SHORTAGE'])assert.equal(legacyAllocationDecision({order,workOrders:[{...wo,productionStage:stage}]}),'SAFE_PLANNED_ALLOCATION');});
test('actual manufacturing, invoice and dispatch evidence requires historical review',()=>{for(const patch of [{hasShipment:true},{hasInvoice:true},{hasChallan:true},{hasProductionEvidence:true},{workOrders:[{...wo,producedQty:1}]},{workOrders:[{...wo,productionStage:'IN_PRODUCTION'}]},{order:{...order,status:'CLOSED'}},{order:{...order,lines:[{deliveredQty:1}]}}])assert.equal(legacyAllocationDecision({order,...patch}),'REVIEW_HISTORICAL');});
test('panel BOQ counts individual panels independently of master UOM; services excluded',()=>{assert.equal(eligibleSerialLine({panel:{sheetKey:'key'}},{isProduct:true,type:'FG'},'custom'),true);assert.equal(eligibleSerialLine({},{isProduct:true,type:'FG'},'Nos.'),true);assert.equal(eligibleSerialLine({},{isProduct:true,type:'FG'},'KG'),false);assert.equal(eligibleSerialLine({panel:{sheetKey:'key'}},{isProduct:true,type:'SERVICE'},'NOS'),false);});
