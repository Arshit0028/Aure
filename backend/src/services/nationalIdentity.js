import mongoose from 'mongoose';
import { NATIONAL_CODE } from '../tenancy/cataloguePolicy.js';
import { currentPlantScope } from '../tenancy/plantScope.js';

export const NATIONAL_NAME='National Enterprises';
export const NATIONAL_DOMAIN='nationalgroupinc.com';
export const NATIONAL_WEBSITE='https://nationalgroupinc.com';
export const nationalEmail=email=>/^[^@\s]+@nationalgroupinc\.com$/i.test(String(email||'').trim());

/** Resolve only an actual document plant or the server-authorized current plant, not display names. */
export async function nationalPlantId(plant){
 if(!plant){
  const scope=await currentPlantScope();
  if(scope?.ids?.length!==1)return null;
  plant=scope.ids[0];
 }
 const id=plant?._id||plant;
 if(!mongoose.isValidObjectId(String(id)))return null;
 const P=mongoose.models.Plant;if(!P)return null;
 const row=await P.collection.findOne({_id:new mongoose.Types.ObjectId(String(id)),code:NATIONAL_CODE},{projection:{_id:1}});
 return row?._id||null;
}
export const isNationalPlant=async plant=>Boolean(await nationalPlantId(plant));

/** A selected National plant never sees unowned legacy-mail history. Legacy plant keeps its own and historical untagged rows. */
export async function mailHistoryPlantFilter(){
 const scope=await currentPlantScope();
 if(scope?.ids?.length===1){
  const id=new mongoose.Types.ObjectId(String(scope.ids[0]));
  return await nationalPlantId(id)?{plant:id}:{plant:{$in:[id,null]}};
 }
 if(scope?.ids?.length===0)return {_id:{$in:[]}};
 const P=mongoose.models.Plant;
 const national=P?await P.collection.findOne({code:NATIONAL_CODE},{projection:{_id:1}}):null;
 return national?{plant:{$ne:national._id}}:{};
}
