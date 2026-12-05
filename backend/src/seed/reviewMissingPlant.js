// Read-only diagnostic; never creates indexes or writes records.
import mongoose from 'mongoose';
import '../tenancy/plantScope.js';
import '../models/index.js';
import { MODES, linkedPlants } from '../tenancy/plantScope.js';
import { safeLegacyPlant } from '../tenancy/plantWritePolicy.js';
const uri=process.env.PLANT_REVIEW_MONGO_URI;
if(!uri) {console.error('Set PLANT_REVIEW_MONGO_URI to a read-only database connection (prefer a staging snapshot).');process.exit(2);}
const NO={ $or:[{plant:null},{plant:{$exists:false}}] };
try {
  await mongoose.connect(uri,{autoIndex:false,autoCreate:false,serverSelectionTimeoutMS:15000});
  const plants=await mongoose.models.Plant.collection.find({},{projection:{code:1}}).toArray();
  const codes=new Map(plants.map(p=>[String(p._id),p.code]));
  const result=[];
  for(const [name,mode] of MODES) {
    if(!['plant','added'].includes(mode)||!mongoose.models[name]) continue;
    const col=mongoose.models[name].collection;
    const count=await col.countDocuments(NO);
    if(!count) continue;
    const samples=[];
    for await(const row of col.find(NO).limit(25)) {
      const candidate=safeLegacyPlant(await linkedPlants(name,row));
      samples.push({id:String(row._id),action:row.action??undefined,module:row.module??undefined,entityType:row.entityType??undefined,
        candidatePlant:candidate?codes.get(String(candidate))||'unknown':null});
    }
    result.push({model:name,count,samples});
  }
  console.log(JSON.stringify({plants:plants.map(p=>p.code),recordsWithoutPlant:result},null,2));
} catch(e) {console.error('Review failed:',e.name,e.code||'');process.exitCode=1;}
finally {await mongoose.disconnect();}
