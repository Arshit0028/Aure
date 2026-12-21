import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { openOrders } from '../../src/services/dashboardOverview.js';
import { remember, forget } from '../../src/services/shortCache.js';

test('a slow old refresh cannot replace or evict a newer result for the same plant', async () => {
  const key='dash:overview:person:NILS';
  let resolveOld, resolveNew;
  const old=remember(key,10000,()=>new Promise(resolve=>{resolveOld=resolve;}));
  await Promise.resolve();
  const other=await remember('dash:overview:person:NEMR',10000,()=>42);
  assert.equal(other,42);
  forget(key);
  const fresh=remember(key,10000,()=>new Promise(resolve=>{resolveNew=resolve;}));
  await Promise.resolve();
  resolveOld(1);
  assert.equal(await old,1);
  const follower=remember(key,10000,()=>99);
  resolveNew(2);
  assert.deepEqual(await Promise.all([fresh,follower]),[2,2]);
  assert.equal(await remember(key,10000,()=>99),2);
  assert.equal(await remember('dash:overview:person:NEMR',10000,()=>99),42);
  forget();
});

test('incomplete dashboard answers are visible once, then recomputed', async () => {
  const options={cacheable:data=>!data.sectionErrors.length};
  let calls=0;
  const read=()=>remember('overview',30000,()=>({sectionErrors:++calls===1?['orders']:[]}),options);
  assert.equal((await read()).sectionErrors.length,1);
  assert.deepEqual((await read()).sectionErrors,[]);
  await read();
  assert.equal(calls,2);
  forget();
});

test('independent dashboard reads overlap and preserve first-match legacy and explicit invoice lines',async t=>{
  const keys=['SalesOrder','Item','WorkOrder','SalesInvoice'];
  const saved=keys.map(key=>mongoose.models[key]);
  t.after(()=>keys.forEach((k,i)=>{if(saved[i])mongoose.models[k]=saved[i];else delete mongoose.models[k];}));
  const pending=[];
  const query=rows=>({
    select(){return this;},populate(){return this;},sort(){return this;},limit(){return this;},lean(){return this;},
    maxTimeMS(){return rows;},
  });
  const defer=data=>new Promise(resolve=>pending.push(()=>resolve(data)));
  const lines=[{_id:'a',item:'I',quantity:10,rate:50},{_id:'b',item:'I',quantity:3,rate:100}];
  mongoose.models.SalesOrder={find:()=>query([{_id:'order',lines}])};
  mongoose.models.Item={find:()=>query(defer([{_id:'I',sku:'SKU'}]))};
  mongoose.models.WorkOrder={find:()=>query(defer([]))};
  mongoose.models.SalesInvoice={collection:{find:(filter,options)=>{
    assert.deepEqual(filter.salesOrder.$in,['order']);
    for(const k of ['lines.item','lines.quantity','soBilling.lines.soLine','soBilling.lines.quantity']){
      assert.equal(options.projection[k],1);
    }
    return {toArray:()=>defer([
      {salesOrder:'order',lines:[{item:'I',quantity:2}]},
      {salesOrder:'order',soBilling:{lines:[{soLine:'b',quantity:1}]}},
    ])};
  }}};
  const task=openOrders({catOf:()=>({key:'A'})});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(pending.length,3);
  pending.forEach(done=>done());
  const [order]=await task;
  assert.deepEqual(order.lines.map(l=>l.pendingValue),[400,200]);
  assert.equal(order.pendingValue,600);
});
