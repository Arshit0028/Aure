import test from 'node:test';
import assert from 'node:assert/strict';
import {designNextStep} from '../src/lib/designNextStep.js';
test('all existing design steps resolve to presentation-only sections',()=>{for(const [key,section] of Object.entries({NEW:'received',REVIEW:'review',BOM:'engineering',DRAWINGS:'engineering',COSTING:'costing',APPROVAL:'costing',FREEZE:'handover',HANDOVER:'handover',DONE:'history'}))assert.equal(designNextStep(key).section,section);assert.equal(designNextStep('UNKNOWN').label,'Review order');});
