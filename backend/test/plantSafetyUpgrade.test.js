import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveWritePlant,plantUpdateFields,safeLegacyPlant} from '../src/tenancy/plantWritePolicy.js';
import {allowedFloors} from '../src/tenancy/shopfloorPolicy.js';
import {cachedUser,forgetUser,forgetUsers} from '../src/services/authCache.js';
const A='plant1',B='plant2';
test('automatic plant from working plant',()=>assert.equal(resolveWritePlant({working:A,allowed:[A]}),A));
test('parent plant follows document',()=>assert.equal(resolveWritePlant({parentPlants:[A,A],working:A,allowed:[A]}),A));
test('reject mixed parents',()=>assert.throws(()=>resolveWritePlant({parentPlants:[A,B]}),{code:'PLANT_MISMATCH'}));
test('reject explicit override of linked plant',()=>assert.throws(()=>resolveWritePlant({parentPlants:[A],explicit:B}),{code:'PLANT_MISMATCH'}));
test('reject foreign working context even if both plants granted',()=>assert.throws(()=>resolveWritePlant({working:A,parentPlants:[B],allowed:[A,B]}),{code:'PLANT_MISMATCH'}));
test('unassigned cannot inherit company plant',()=>assert.throws(()=>resolveWritePlant({sole:A,allowed:[]}),{code:'PLANT_FORBIDDEN'}));
test('multi-plant ambiguity requires context',()=>assert.throws(()=>resolveWritePlant({allowed:[A,B]}),{code:'PLANT_REQUIRED'}));
test('global audit can remain unassigned',()=>assert.equal(resolveWritePlant({requirePlant:false}),null));
test('backfill never guesses or chooses between conflicts',()=>{
 assert.equal(safeLegacyPlant([]),null);assert.equal(safeLegacyPlant([A,B]),null);assert.equal(safeLegacyPlant([A,null]),null);assert.equal(safeLegacyPlant([A,A]),A);
});
test('detect plant unset, rename, nested and replacement style fields',()=>{
 assert.equal(plantUpdateFields({$unset:{plant:1}})[0].op,'$unset');
 assert.equal(plantUpdateFields({$rename:{x:'plant'}})[0].op,'$rename');
 assert.equal(plantUpdateFields({$set:{'plant.x':1}}).length,1);
 assert.equal(plantUpdateFields({plant:A}).length,1);
 assert.equal(plantUpdateFields({$set:{status:'OPEN'}}).length,0);
 assert.throws(()=>plantUpdateFields([{$set:{plant:B}}]));
});
test('floor policy normalizes valid codes only; never expands Other',()=>{
 assert.deepEqual(allowedFloors({roleCodes:['PRODUCTION_MANAGER'],shopfloors:[' transformer ','bad']}),['TRANSFORMER']);
 assert.deepEqual(allowedFloors({roleCodes:['PRODUCTION_MANAGER'],shopfloors:['OTHER']}),['OTHER']);
});
test('in-flight authorization cache refresh after permission change',async()=>{
 forgetUsers();
 let release;let calls=0;
 const load=async()=>{calls++;if(calls===1){await new Promise(r=>release=r);return {shopfloors:['TRANSFORMER']};}return {shopfloors:['HT_PANEL']};};
 const first=cachedUser('plant-test',load);
 await Promise.resolve();forgetUser('plant-test');release();
 const user=await first;assert.deepEqual(user.shopfloors,['HT_PANEL']);assert.equal(calls,2);forgetUsers();
});
