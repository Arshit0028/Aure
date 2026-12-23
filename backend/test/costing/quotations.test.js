import test from 'node:test';
import assert from 'node:assert/strict';
import {calculate} from '../../src/modules/costing/quotations.js';
import {snapshot} from '../../src/modules/costing/pricing.js';

const lines=[{selected:'A',cells:[{make:'A',total:10000},{make:'B',total:8900}]}];
test('select just one option, overhead, gross margin then GST with half-up rounding',()=>{
 assert.deepEqual(calculate(lines,{overhead:1000,margin:2000,gst:1800}).totals,
   {cost:10000,overhead:1000,margin:2750,sale:13750,tax:2475,total:16225});
 assert.equal(calculate([{...lines[0],selected:'B'}]).totals.total,8900);
 assert.equal(calculate([{selected:'A',cells:[{make:'A',total:null}]}]).totals,null);
 assert.throws(()=>calculate(lines,{margin:10000}));
 assert.throws(()=>calculate(lines,{gst:3.4}));
 assert.throws(()=>calculate([{...lines[0],selected:'C'}]));
});
test('trusted saved snapshots retain the original price, never the price sent from the browser',()=>{
 const row={_id:'sku',revision:'old',category:'Labour',display:'Assembly',price:{type:'LIST',paise:101,basis:'LP'},make:'Shop'};
 const parts=new Map([['sku',{...row,revision:'latest',price:{...row.price,paise:140}}]]);
 const input=[{panel:'P',feeder:'Incomer',qty:3,cells:[{id:'sku',revision:'old',bps:5000,price:{paise:1}}]}];
 assert.throws(()=>snapshot(input,parts));
 assert.equal(snapshot(input,parts,new Map([['sku@old',row]]))[0].cells[0].total,153);
});
