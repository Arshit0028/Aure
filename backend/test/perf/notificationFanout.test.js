import test from 'node:test';
import assert from 'node:assert/strict';
import { mapLimited } from '../../src/services/notifications/mapLimited.js';
test('large recipient lists preserve ordering and cap outstanding work',async()=>{
 let busy=0, peak=0;
 const rows=Array.from({length:1000},(_,i)=>i);
 const out=await mapLimited(rows,8,async i=>{
   peak=Math.max(++busy,peak);
   await new Promise(resolve=>setImmediate(resolve));
   busy--;
   return i;
 });
 assert.equal(peak,8);
 assert.deepEqual(out,rows);
 await assert.rejects(mapLimited(rows,8,async()=>{throw Error('denied')}),/denied/);
});
