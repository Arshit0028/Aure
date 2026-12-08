import test from 'node:test';
import assert from 'node:assert/strict';
import { materialByItem } from '../src/lib/workOrderBomView.js';
test('aggregates issued and returned quantities while preserving server allocations',()=>{
 const rows=materialByItem([{item:{_id:'x'},issuedQty:1,returnedQty:.5,allocatedFree:2,shortage:1},{item:'x',issuedQty:2,allocatedFree:0,shortage:3}]);
 assert.deepEqual(rows.get('x'),{issued:3,returned:.5,allocatedFree:2,shortage:4});
 assert.equal(materialByItem([{item:'x'}]).get('x').allocatedFree,null);
});
