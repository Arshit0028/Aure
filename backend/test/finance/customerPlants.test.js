import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { assessOwner, auditOwners } from '../../src/services/customerOwnershipAudit.js';

test('unassigned, ambiguous and unknown plant evidence needs review regardless of balance', () => {
  const plants=new Set(['a','b']);
  assert.equal(assessOwner({},[],plants),'NO_EVIDENCE');
  assert.equal(assessOwner({},['a'],plants),'REVIEW_SINGLE_PLANT');
  assert.equal(assessOwner({plant:'b'},['a'],plants),'SPLIT_OR_CONFLICT');
  assert.equal(assessOwner({plant:'a'},['missing'],plants),'UNKNOWN_PLANT');
  assert.equal(assessOwner({plant:'a'},['a'],plants),'ASSIGNED');
});

const uri='mongodb://127.0.0.1:27017/aure_ci_integration?replicaSet=rs0&directConnection=true';
test('same GSTIN at two plants has independent customer links and balances', {skip:process.env.MONGO_URI!==uri}, async t=>{
  process.env.PLANT_SCOPED_MODELS='Customer';
  const {plantContext}=await import('../../src/tenancy/plantScope.js');
  await import('../../src/models/index.js');
  const {ensureCustomerForLead}=await import('../../src/services/customerLink.js');
  const {adjustCustomerBalance,customerLookup}=await import('../../src/services/customerPlant.js');
  const id=()=>new mongoose.Types.ObjectId();
  await mongoose.connect(uri,{dbName:'aure_ci_customer_'+id(),autoIndex:false});
  t.after(async()=>{await mongoose.connection.dropDatabase();await mongoose.disconnect();});
  const {Customer,Plant,Lead}=mongoose.models;
  const a=id(), b=id(), user={_id:id(),roleCodes:['ADMIN'],permissionSet:new Set(['admin.update'])};
  await Plant.collection.insertMany([{_id:a,code:'A'},{_id:b,code:'B'}]);
  const at=(plant,fn)=>new Promise((resolve,reject)=>plantContext({user,headers:{'x-plant':plant?String(plant):''}},null,()=>Promise.resolve().then(fn).then(resolve,reject)));
  const gstin='04ABGPL7851D1ZT';
  const create=async plant=>at(plant,async()=>{
    const c=await Customer.create({name:'Test',gstin,code:'C'+plant});
    const lead={_id:id(),plant,gstin,companyName:'Test'};
    await Lead.collection.insertOne({...lead});
    const link=await ensureCustomerForLead({lead,actor:user});
    assert.equal(String(link.customer._id),String(c._id));
    return c;
  });
  const ca=await create(a), cb=await create(b);
  await at(a,async()=>{
    assert.equal(await Customer.countDocuments(),1);
    assert.equal(await Customer.findById(cb._id).setOptions({skipPlantScope:true}),null);
    await assert.rejects(Lead.updateOne({plant:a},{$set:{customer:cb._id}}).exec(),{code:'PLANT_FORBIDDEN'});
    await adjustCustomerBalance(ca,a,200);
    await adjustCustomerBalance(ca,a,-30);
    await adjustCustomerBalance(ca,a,30);
    assert.equal((await Customer.findById(ca)).outstanding,200);
  });
  await assert.rejects(at(null,()=>Customer.find().exec()),{code:'PLANT_FORBIDDEN'});
  await assert.rejects(adjustCustomerBalance(ca,b,500),{code:'CUSTOMER_PLANT_MISMATCH'});
  await at(b,async()=>assert.equal((await Customer.findById(cb)).outstanding,0));
  const joined=await Lead.collection.aggregate([{$match:{plant:a}},{$set:{customer:cb._id}},customerLookup('customer','party')]).toArray();
  assert.deepEqual(joined[0].party,[]);
  const report=await auditOwners(mongoose.connection.db,mongoose.models,{['ACCOUNTS_EMAIL_'+a]:'test@example.invalid'});
  assert.deepEqual(report.review,[]);
  assert.equal(report.plants.filter(p=>p.configured).length,1);
});
