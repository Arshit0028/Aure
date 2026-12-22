import test from 'node:test';
import assert from 'node:assert/strict';
import {changes,snapshot,validate} from '../../src/modules/costing/pricing.js';
const item={make:'Siemens',code:'A',revision:'v',category:'MCB',attributes:{poles:1,rating:1,kA:7.5,curve:'C'},display:'A',price:{type:'LIST',basis:'MRP',paise:73200},source:{note:'fixture'}};
const missing={...item,price:{type:'PRICE_ON_REQUEST',paise:null}};
test('never lose numeric price, flag conflicts, duplicates and removals',()=>{
 assert.equal(changes([missing],[item],[])[0].action,'retain');
 assert.equal(changes([item],[missing],[])[0].action,'resolve');
 assert.equal(changes([{...item,price:{...item.price,paise:123}}],[item],[])[0].action,'conflict');
 assert.equal(changes([item,item],[],[])[1].action,'duplicate');
 assert.equal(changes([],[],[item])[0].action,'removed');
 assert.throws(()=>validate({...item,source:{}}));
 assert.throws(()=>validate({...missing,price:{...missing.price,paise:0}}));
});
test('server pricing, stale master, mismatch and null handling',()=>{
 const a={id:'a',revision:'v',bps:1000};
 const b={...a,id:'b'};
 const rows=new Map([['a',item],['b',{...missing,make:'ABB',attributes:{...item.attributes,poles:2}}]]);
 const calc=cells=>snapshot([{panel:'P',feeder:'F',qty:2,cells}],rows)[0].cells;
 assert.throws(()=>calc([{...a,revision:'old'}]));
 assert.throws(()=>calc([a,b]));
 assert.deepEqual(calc([a,{...b,override:true}]).map(c=>c.total),[131760,null]);
});
