import test from 'node:test';
import assert from 'node:assert/strict';
import { destination, sendCritical, dispatchCritical } from '../../src/services/push/whatsapp.js';

const user={_id:'u1',email:'buyer@example.test',isActive:true};
const env={WA_GRAPH_VERSION:'v22.0',WA_ACCESS_TOKEN:'test-only',WA_PHONE_NUMBER_ID:'1234',
 WA_CRITICAL_TEMPLATE:'critical_alert', WA_TEMPLATE_LANGUAGE:'en',
 WA_VERIFIED_RECIPIENTS:JSON.stringify({u1:{email:user.email,mobile:'+12025550123'}})};

test('WhatsApp requires active matching identity, configured sender and consent for the current number', async()=>{
 const target=destination(user,env);
 assert.ok(target);
 assert.equal(destination(user,{}),null);
 for(const patch of [{email:'other@example.test'},{_id:'u2'},{isActive:false},{deletedAt:new Date()}])
   assert.equal(destination({...user,...patch},env),null);
 assert.equal(destination(user,{...env,WA_VERIFIED_RECIPIENTS:'invalid'}),null);
 const next={...env,WA_VERIFIED_RECIPIENTS:env.WA_VERIFIED_RECIPIENTS.replace('0123','0155')};
 let calls=0;
 const fake=async()=>{calls++;return {ok:true}};
 assert.equal(await sendCritical(user,null,env,fake),false);
 assert.equal(await sendCritical(user,target.fingerprint,next,fake),false);
 assert.equal(calls,0);
 await dispatchCritical([{severity:'INFO',recipient:'u1'}]);
});

test('mocked Cloud API sends a static template only',async()=>{
 const target=destination(user,env);
 const accepted=await sendCritical({...user,title:'Private order'},target.fingerprint,env,async(url,init)=>{
  assert.equal(url,'https://graph.facebook.com/v22.0/1234/messages');
  assert.deepEqual(JSON.parse(init.body),{messaging_product:'whatsapp',to:'12025550123',type:'template',
    template:{name:'critical_alert',language:{code:'en'}}});
  return {ok:true};
 });
 assert.equal(accepted,true);
});
