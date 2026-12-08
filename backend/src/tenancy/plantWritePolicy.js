// Pure policy helpers. No database or request side effects.
const id = v => String(v?._id || v || '');
const error = (message, code='PLANT_MISMATCH', status=409) => Object.assign(new Error(message), {status,statusCode:status,code,expose:true});
export function resolveWritePlant({parentPlants=[], explicit=null, working=null, sole=null, allowed=null, requirePlant=true}={}) {
  const parents=[...new Map(parentPlants.filter(Boolean).map(v=>[id(v),v])).values()];
  if(parents.length>1) throw error('Linked records belong to different plants.');
  const plant=parents[0] || explicit || working || sole || null;
  if(explicit && plant && id(explicit)!==id(plant)) throw error('The document plant conflicts with its linked record.');
  if(working && plant && id(working)!==id(plant)) throw error('The document belongs to another working plant. Switch to the authorized plant first.');
  if(allowed!==null && plant && !allowed.some(v=>id(v)===id(plant))) throw error('The plant is outside your assigned access.','PLANT_FORBIDDEN',403);
  if(!plant && requirePlant) throw error('No working plant could be determined. Select an authorized plant.','PLANT_REQUIRED',400);
  return plant;
}
export function isPlantField(k, paths=['plant']) {
  return paths.some(p=>k===p || k.startsWith(p+'.'));
}
export function plantUpdateFields(update, paths=['plant']) {
  if(Array.isArray(update)) throw error('Pipeline updates to plant-owned records require a reviewed system operation.');
  const out=[];
  for(const [op,v] of Object.entries(update||{})) {
    if(op.startsWith('$')) {
      for(const [k,x] of Object.entries(v||{})) {
        if(isPlantField(k,paths) || (op==='$rename' && isPlantField(String(x),paths))) out.push({op,key:k,value:x});
      }
    } else if(isPlantField(op,paths)) out.push({op:'$set',key:op,value:v});
  }
  return out;
}
export function safeLegacyPlant(parentPlants) {
  if(parentPlants.some(v=>!v)) return null;
  const ids=[...new Map(parentPlants.filter(Boolean).map(v=>[id(v),v])).values()];
  return ids.length===1 ? ids[0] : null;
}
