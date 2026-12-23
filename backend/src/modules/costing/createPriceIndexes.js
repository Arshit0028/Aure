// Run once per database using the same private connection string as the ERP.
import mongoose from 'mongoose';

const uri=process.env.MONGO_URI||process.env.MONGODB_URI;
if(!uri)throw Error('Set MONGO_URI');
try {
  await mongoose.connect(uri,{autoIndex:false});
  const db=mongoose.connection.db;
  for(const [collection,keys] of [
    ['Items',{plant:1,active:1,status:1,_id:1}],
    ['Items',{plant:1,active:1,make:1,category:1,_id:1}],
    ['Items',{plant:1,active:1,category:1,'attributes.poles':1,'attributes.rating':1,'attributes.kA':1}],
    ['History',{plant:1,code:1,at:-1}],
    ['Rows',{plant:1,book:1,'source.page':1}],
    ['Pages',{plant:1,book:1,page:1}],
    ['Books',{plant:1,at:-1,_id:1}],
    ['Quotes',{plant:1,actor:1,at:-1,_id:1}],
  ])await db.collection('price'+collection).createIndex(keys);
} finally {
  await mongoose.disconnect();
}
