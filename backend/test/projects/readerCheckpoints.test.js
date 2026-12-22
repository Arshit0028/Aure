import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

const uri=process.env.MONGO_URI;
test('reader page creation and replacement retain the selected plant and isolate accounts',async t=>{
  if (!uri) return t.skip('Requires a local CI MongoDB');
  if (!/^mongodb:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/[\w-]*(?:ci|test|scratch)[\w-]*(?:\?|$)/i.test(uri)) {
    return t.skip('Only disposable local databases are supported');
  }
  const {plantContext}=await import('../../src/tenancy/plantScope.js');
  await import('../../src/models/index.js');
  const {checkpoints}=await import('../../src/modules/projects/reader/checkpoints.js');
  const plant=new mongoose.Types.ObjectId(), actor=new mongoose.Types.ObjectId();
  await mongoose.connect(uri);
  const db=mongoose.connection.db;
  try {
    await db.collection('plants').insertOne({_id:plant,code:'READ-'+plant,isActive:true});
    await db.collection('user_plant_access').insertOne({user:actor,allPlants:false,plants:[plant],defaultPlant:plant});
    const req={headers:{'x-plant':String(plant)},user:{_id:actor,permissionSet:new Set(['projects.import'])}};
    await new Promise((resolve,reject)=>plantContext(req,{},()=>testScope().then(resolve,reject)));
    async function testScope() {
      const cache=await checkpoints(plant,[String(actor),'sample']);
      const other=await checkpoints(plant,['someone-else','sample']);
      await cache.set(1,{lines:['one']});
      await cache.set(1,{lines:['one'],records:[]});
      assert.deepEqual(await cache.get(1),{lines:['one'],records:[]});
      assert.equal(await other.get(1),null);
      const pages=db.collection('tenderreaderpages');
      assert.equal(await pages.countDocuments({plant}),1);
      assert.ok((await pages.indexes()).some(i=>i.key.expiresAt && i.expireAfterSeconds===0));
    }
  } finally {
    await db.collection('tenderreaderpages').deleteMany({plant});
    await db.collection('user_plant_access').deleteOne({user:actor});
    await db.collection('plants').deleteOne({_id:plant});
    await mongoose.disconnect();
  }
});
