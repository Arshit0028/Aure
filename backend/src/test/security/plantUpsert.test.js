import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { plantContext } from '../../src/tenancy/plantScope.js';
import '../../src/models/index.js';

/* Your case: admin's home plant is NEMR001; the logo is uploaded for NILS002. */
const NEMR = new mongoose.Types.ObjectId(); const NILS = new mongoose.Types.ObjectId();
mongoose.models.UserPlantAccess.findOne = () => ({ lean: () => Promise.resolve({ allPlants: true, defaultPlant: NEMR }) });
const schema = new mongoose.Schema({ plant: { type: mongoose.Schema.Types.ObjectId, ref: 'Plant' }, kind: String, fileName: String });
const Asset = mongoose.model('TestPlantAsset', schema);
const hooks = Asset.schema.s.hooks._pres.get('updateOne').map((h) => h.fn);
const run = (filter, update) => new Promise((resolve, reject) => plantContext({ user: { _id: new mongoose.Types.ObjectId(), roleCodes: ['ADMIN'], permissionSet: new Set(['admin.update']) } }, {}, async () => {
  let u = update;
  const q = { op: 'updateOne', getOptions: () => ({ upsert: true }), getUpdate: () => u, setUpdate: (x) => { u = x; }, getFilter: () => filter, and() {} };
  try { for (const f of hooks) await f.call(q); resolve(u); } catch (e) { reject(e); }
}));

test('an upsert that names the plant in its filter is not re-stamped with the uploader’s home plant', async () => {
  const u = await run({ plant: NILS, kind: 'LOGO' }, { $set: { fileName: 'nils.png' } });
  assert.equal(u.$setOnInsert?.plant, undefined, 'NILS002’s logo stays NILS002’s');
});

test('an upsert that names no plant at all still lands in the user’s home plant', async () => {
  const u = await run({ kind: 'LOGO' }, { $set: { fileName: 'x.png' } });
  assert.equal(String(u.$setOnInsert?.plant), String(NEMR));
});
