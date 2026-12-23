import test from 'node:test';
import assert from 'node:assert/strict';
import {worker} from '../../src/modules/costing/books.js';

test('worker configuration, transport and access failures are distinguished without exposing credentials',async()=>{
  const health={type:'health'},config={PRICE_SECRET:'test-only',PRICE_WORKER:'http://localhost:8000/'};
  await assert.rejects(worker(health,{}),/PRICE_WORKER/);
  await assert.rejects(worker(health,config,async()=>{throw Error('test-only')}),/Cannot reach/);
  await assert.rejects(worker(health,config,async()=>new Response(null,{status:403})),/authentication failed/);
  await assert.rejects(worker(health,config,async()=>new Response(null,{status:503})),/Redis/);
  assert.deepEqual(await worker(health,config,async(url,options)=>{
    assert.equal(options.redirect,'error');
    assert.equal(options.headers.Authorization,'Bearer test-only');
    assert.deepEqual(JSON.parse(options.body),health);
    return Response.json({ready:true});
  }),{ready:true});
});
