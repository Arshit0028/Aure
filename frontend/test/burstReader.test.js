import test from 'node:test';
import assert from 'node:assert/strict';
import { createBurstReader } from '../src/api/burstReader.js';

test('1000 overlapping component reads of 20 keys issue 20 loads, without sharing mutable records',async()=>{
 const burst=createBurstReader(()=>0);
 let calls=0;
 const load=async()=>({data:[++calls]});
 const rows=await Promise.all(Array.from({length:1000},(_,i)=>burst.read(String(i%20),load)));
 assert.equal(calls,20);
 rows[0].data.pop();
 assert.deepEqual(rows[20].data,[1]);
 await burst.read('0',load);
 assert.equal(calls,21);
});
test('a stall, logout, write or rejection does not pin the next read',async()=>{
 let now=0;
 const burst=createBurstReader(()=>now);
 const stalled=()=>new Promise(()=>{});
 burst.read('same',stalled);
 now=101;
 assert.equal(await burst.read('same',async()=>2),2);
 burst.read('same',stalled);
 burst.clear();
 await assert.rejects(burst.read('same',async()=>{throw Error('offline')}),/offline/);
 assert.equal(await burst.read('same',async()=>3),3);
});
