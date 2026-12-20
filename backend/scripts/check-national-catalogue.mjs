/** Read-only preflight. Use a read-only database account; explicit DB required. No migrations. */
import mongoose from 'mongoose';
import { NATIONAL_CODES, NEMR_CODES, resolveWorkspaceIds } from '../src/tenancy/plantCodes.js';
const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
const dbName = process.env.DB_NAME;
if (!uri || !dbName) throw new Error('Supply MONGO_URI and DB_NAME explicitly using a read-only account.');
const client = new mongoose.mongo.MongoClient(uri,{serverSelectionTimeoutMS:10000});
try {
  await client.connect(); const db=client.db(dbName);
  const plants=await db.collection('plants').find({code:{$in:[...NEMR_CODES,...NATIONAL_CODES]},isActive:{$ne:false}},{projection:{code:1}}).toArray();
  const {national, nemr:legacy}=resolveWorkspaceIds(plants);
  if(!national||!legacy) throw new Error('Expected both active plant codes; nothing modified.');
  const warehouses=await db.collection('warehouses').find({plant:national,isActive:{$ne:false}},{projection:{_id:1,code:1}}).toArray();
  const items=db.collection('items'); const candidates=await items.find({plant:null,sku:/^(NG-SSD584-|NILS(?:002)?-)/},{projection:{sku:1,isProduct:1}}).limit(500).toArray();
  const mismatch=await db.collection('stockbalances').aggregate([{$match:{warehouse:{$in:warehouses.map(w=>w._id)}}},{$lookup:{from:'items',localField:'item',foreignField:'_id',as:'owner'}},{$match:{'owner.plant':{$ne:national}}},{$count:'n'}]).toArray();
  const result={nationalWarehouses:warehouses.map(w=>w.code),nationalProducts:await items.countDocuments({plant:national,isProduct:true}),nationalMaterials:await items.countDocuments({plant:national,isProduct:{$ne:true}}),unownedCandidateCount:candidates.length,unownedCandidateCodes:candidates.map(i=>i.sku),nationalStockBalancesWithUnverifiedItem:mismatch[0]?.n||0};
  console.log(JSON.stringify(result,null,2));
  if(!warehouses.length||candidates.length||result.nationalStockBalancesWithUnverifiedItem)process.exitCode=2;
}finally{await client.close();}
