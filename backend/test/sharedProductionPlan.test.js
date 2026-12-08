import test from 'node:test';
import assert from 'node:assert/strict';
import {eligibleForSharedPlan,validDateRange,commonPlanDates} from '../src/services/o2c/sharedProductionPlan.js';
test('only pre-production jobs may be bulk scheduled',()=>{assert.ok(eligibleForSharedPlan({productionStage:'ORDER_RECEIVED',status:'DRAFT'}));for(const w of [{productionStage:'IN_PRODUCTION'},{productionStage:'MATERIAL_READY',actualStart:'2026-12-06'},{productionStage:'MATERIAL_READY',producedQty:.5},{productionStage:'ORDER_RECEIVED',status:'CANCELLED'},null])assert.equal(eligibleForSharedPlan(w),false)});
test('validate real calendar dates and order',()=>{assert.ok(validDateRange('2026-12-07','2026-12-30'));assert.equal(validDateRange('2026-12-30','2026-12-07'),false);assert.equal(validDateRange('2027-02-30','2027-03-01'),false)});
test('common dates not invented for mixed plans',()=>{assert.equal(commonPlanDates([{plannedStart:'2026-12-07',plannedEnd:'2026-12-30'}]).start,'2026-12-07');assert.equal(commonPlanDates([{plannedStart:'2026-12-07',plannedEnd:'2026-12-30'},{}]).start,'')});
