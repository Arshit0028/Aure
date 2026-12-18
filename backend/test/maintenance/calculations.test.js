import test from 'node:test';
import assert from 'node:assert/strict';
import {nextDue,breakdownCost} from '../../src/modules/maintenance/calculations.js';

test('quarterly maintenance uses three calendar months per interval, clamped at month end',()=>{
  const start=new Date(2026,0,31,10);
  assert.deepEqual(nextDue({frequency:'QUARTERLY'},start),new Date(2026,3,30,10));
  assert.deepEqual(nextDue({frequency:'QUARTERLY',intervalValue:'2'},start),new Date(2026,6,31,10));
});
test('monthly default, weekly and meter schedules retain their own units',()=>{
  const start=new Date(2028,0,31);
  assert.deepEqual(nextDue({},start),new Date(2028,1,29));
  assert.deepEqual(nextDue({frequency:'WEEKLY'},start),new Date(2028,1,7));
  assert.equal(nextDue({frequency:'HOURS'},start),undefined);
});
test('numeric text adds labour to spare line costs once',()=>{
  assert.equal(breakdownCost([{cost:50,quantity:4},{cost:10.25}],'100'),160.25);
  assert.equal(breakdownCost([],undefined),0);
  assert.throws(()=>breakdownCost([],'unknown'),/numeric/);
});
