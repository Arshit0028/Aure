import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewRows, checkReview } from '../src/lib/bomImportReview.js';
const item={_id:'item1',sku:'T-1',name:'Washer',uom:'KG',decimals:3};
const line=(row,over={})=>({row,item,rawUom:'KG',rawSku:'T-1',match:'EXACT_SKU',resolved:true,quantity:1.25,rate:110,scrapPct:0,...over});
test('compatible duplicate rows combine exactly without creating items',()=>{
  const x=checkReview(reviewRows([line(2),line(3,{quantity:2.25})]),'product');
  assert.deepEqual(x.errors,{});
  assert.equal(x.components.length,1);
  assert.equal(x.components[0].quantity,'3.5');
  assert.equal(x.merged,1);
});
test('different prices or scrap cannot silently merge',()=>{
  for(const over of [{rate:120},{scrapPct:2}]){
    const x=checkReview(reviewRows([line(2),line(3,over)]),'product');
    assert.equal(Object.keys(x.errors).length,2);
  }
});
test('unknown material, unit mismatch and fractional NOS block load',()=>{
  const x=checkReview(reviewRows([line(2,{item:null,resolved:false}),line(3,{rawUom:'NOS'}),line(4,{item:{...item,_id:'item2',uom:'NOS',decimals:0},rawUom:'NOS'})]),'product');
  assert.equal(Object.keys(x.errors).length,3);
});
test('manual selection requires explicit confirmation',()=>{
  const rows=reviewRows([line(2,{rawSku:'OTHER',match:'AMBIGUOUS',resolved:false})]);
  rows[0].manual=true;
  assert.ok(checkReview(rows,'product').errors[2]);
  rows[0].confirmed=true;
  assert.deepEqual(checkReview(rows,'product').errors,{});
});
