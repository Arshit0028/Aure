import mongoose from 'mongoose';
import { digest } from '../policy.js';
import { badRequest } from '../../../utils/errors.js';

// Read-only review data is isolated from the ERP's signed project imports.
// A cache hit still requires an authorized upload AND a successful PDF open.
const schema=new mongoose.Schema({
  _id:String, plant:{type:mongoose.Schema.Types.ObjectId,ref:'Plant',required:true}, payload:String, expiresAt:{type:Date,expires:0}
},{versionKey:false});
const Page=mongoose.models.TenderReaderPage || mongoose.model('TenderReaderPage',schema);
export async function checkpoints(plant,scope) {
  // Do not retain a transcript without the TTL index, even with autoIndex off.
  await Page.createIndexes();
  const key=page=>digest(['reader-v1',String(plant),scope,page]);
  return {
    async get(page) {
      const entry=await Page.findOne({_id:key(page),plant,expiresAt:{$gt:new Date()}}).lean();
      return entry && JSON.parse(entry.payload);
    },
    async set(page,data) {
      const payload=JSON.stringify(data);
      if (Buffer.byteLength(payload)>1500000) throw badRequest('This page is too dense for safe review. Split it and retry.');
      // A scoped upsert adds both plant equality and a membership filter.
      // Mongo cannot infer an insert from those two predicates. Keep all
      // tenancy hooks active and handle concurrent creation explicitly.
      const filter={_id:key(page),plant};
      const values={payload,expiresAt:new Date(Date.now()+86400000)};
      const update=()=>Page.updateOne(filter,{$set:values});
      try {
        if (!(await update()).matchedCount) await Page.create({...filter,...values});
      } catch (error) {
        if (error.code===11000 && (await update()).matchedCount) return;
        throw badRequest('Could not save the page checkpoint. Resume after checking database access.');
      }
    }
  };
}
