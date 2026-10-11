import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { plantContext, currentPlantScope } from '../../src/tenancy/plantScope.js';
import '../../src/models/index.js';
import { primeAccess } from '../../src/tenancy/divisionScope.js';
import { usersWithoutPlant } from '../../src/services/plantIsolation.js';

const NEMR = new mongoose.Types.ObjectId(); const NILS = new mongoose.Types.ObjectId();
const accessOf = new Map();
mongoose.models.UserPlantAccess.findOne = ({ user }) => ({ lean: () => Promise.resolve(accessOf.get(String(user)) || null) });
const scopeAs = (user) => new Promise((resolve, reject) => plantContext({ user }, {}, () => currentPlantScope().then(resolve, reject)));
const person = (roles = ['STORE'], perms = []) => ({ _id: new mongoose.Types.ObjectId(), roleCodes: roles, permissionSet: new Set(perms) });

test('a person assigned to NEMR001 sees NEMR001 only', async () => {
  const u = person();
  accessOf.set(String(u._id), { user: u._id, plants: [NEMR], defaultPlant: NEMR });
  const s = await scopeAs(u);
  assert.deepEqual(s.ids.map(String), [String(NEMR)]);
});

test('strict off: someone with no assignment still sees every plant (today’s behaviour)', async () => {
  primeAccess({ policy: { plantStrict: false }, divisions: [] });
  assert.equal(await scopeAs(person()), null);
});

test('strict on: someone with no assignment sees no plant — but administrators and management are never locked out', async () => {
  primeAccess({ policy: { plantStrict: true }, divisions: [] });
  const s = await scopeAs(person());
  assert.ok(s && s.ids.length === 0, 'no plant at all');
  assert.equal(await scopeAs(person(['ADMIN'], ['admin.update'])), null);
  assert.equal(await scopeAs(person(['MANAGEMENT'])), null);
  primeAccess({ policy: {}, divisions: [] });
});

test('the strict pre-flight names the people who would see nothing', () => {
  const a = { _id: 'a', name: 'Vikas', roles: ['r1'] }; const b = { _id: 'b', name: 'Admin', roles: ['r2'] }; const c = { _id: 'c', name: 'Old', roles: ['r1'], isActive: false };
  const d = { _id: 'd', name: 'Sunita', roles: ['r1'] };
  const acc = new Map([['d', { plants: [NILS] }]]);
  const codes = (u) => (u.roles.includes('r2') ? ['ADMIN'] : ['SALES_EXECUTIVE']);
  assert.deepEqual(usersWithoutPlant([a, b, c, d], acc, codes).map((u) => u.name), ['Vikas']);
});
