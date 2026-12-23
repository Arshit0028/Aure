import test from 'node:test';
import assert from 'node:assert/strict';
import {gstClient} from '../../src/services/gstinLookup.js';

const gstin='27AAPFU0939F1ZV';
test('checksum and local PAN/state are independent of provider availability',async()=>{
  const lookup=gstClient({});
  await assert.rejects(lookup(gstin.slice(0,-1)+'0'));
  const data=await lookup(gstin);
  assert.equal(data.pan,'AAPFU0939F');
  assert.equal(data.state,'Maharashtra');
  assert.ok(data.notice);
});
test('one search for concurrent calls and no result from different or inactive registration',async()=>{
  for(const row of [{gstin,sts:'Active'},{gstin,sts:'Cancelled'},{gstin:'different',sts:'Active'}]){
    let calls=0;
    const lookup=gstClient({key:'key',secret:'secret',request:async(url,o)=>{
      calls++;
      if(url.endsWith('authenticate'))return Response.json({data:{access_token:'token'}});
      assert.equal(o.headers.authorization,'token');
      assert.equal(JSON.parse(o.body).gstin,gstin);
      return Response.json({data:{data:{...row,lgnm:'Test',pradr:{addr:{bno:'23',pncd:'400001'}}}}});
    }});
    const [a,b]=await Promise.all([lookup(gstin),lookup(gstin)]);
    assert.deepEqual(a,b);
    assert.equal(calls,2);
    if(row.gstin===gstin&&row.sts==='Active'){
      assert.equal(a.address,'23');assert.equal(a.pincode,'400001');
      await lookup(gstin);assert.equal(calls,2);
    }else{assert.ok(a.notice);assert.equal(a.name,undefined)}
  }
});
