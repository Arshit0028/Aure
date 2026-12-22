// Synthetic fixtures only. No environment-provided hostname or credentials.
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
const require=createRequire(new URL('../../backend/package.json',import.meta.url));
const mongoose=require('mongoose'), argon2=require('argon2');
const uri='mongodb://127.0.0.1:27017/aure_ci_pricing?replicaSet=rs0&directConnection=true';
assert.equal(process.env.MONGO_URI,uri);
await mongoose.connect(uri);
try {
  const db=mongoose.connection.db;
  const id=()=>new mongoose.Types.ObjectId();
  const user=id(), role=id(), plant=id();
  await db.collection('plants').insertOne({_id:plant,code:'NEMR001',name:'Pricing CI',isActive:true});
  await db.collection('roles').insertOne({_id:role,code:'COSTING_ADMIN',name:'Price administrator',isActive:true,
    permissions:['costing.read','costing.post','costing.export','costing.import']});
  await db.collection('users').insertOne({_id:user,name:'Price tester',email:'price@example.test',
    passwordHash:await argon2.hash('SyntheticPriceOnly42!'),roles:[role],isActive:true});
  await db.collection('user_plant_access').insertOne({user,allPlants:false,plants:[plant],defaultPlant:plant,version:1});
} finally {
  await mongoose.disconnect();
}
