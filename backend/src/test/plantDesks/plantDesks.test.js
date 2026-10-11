import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { narrowToSelected } from '../../src/tenancy/plantScope.js';
import { plantReach } from '../../src/services/hrAccess.js';
import { deskAccounts } from '../../src/seed/setupPlantDesks.js';

const id = () => new mongoose.Types.ObjectId();
const N1 = id(); const N2 = id(); const X = id();

test('working plant narrows a restricted person to one of THEIR plants, never another', () => {
  const two = { restricted: true, ids: [N1, N2], home: N1 };
  const n = narrowToSelected(two, String(N2));
  assert.equal(n.restricted, true);
  assert.deepEqual(n.ids.map(String), [String(N2)]);
  assert.equal(String(n.home), String(N2)); // new records land in the working plant
  const refused = narrowToSelected(two, String(X)); // not theirs: ignored, nothing widened
  assert.deepEqual(refused.ids.map(String), [String(N1), String(N2)]);
  assert.equal(refused.selectedIgnored, String(X));
  assert.equal(narrowToSelected(two, 'not-an-id'), two);
  assert.equal(narrowToSelected(two, null), two);
});

test('working plant narrows an all-plants person to the plant they pick', () => {
  const all = { restricted: false, ids: [], home: null };
  const n = narrowToSelected(all, String(N1));
  assert.equal(n.restricted, true);
  assert.deepEqual(n.ids.map(String), [String(N1)]);
  assert.equal(n.assigned, all); // what they hold is kept, for the picker and for granting
  assert.equal(narrowToSelected(null, String(N1)), null); // nobody signed in
});

test('a person with no plant stays with no plant whatever they pick', () => {
  const none = { restricted: true, ids: [], home: null };
  const n = narrowToSelected(none, String(N1));
  assert.deepEqual(n.ids, []);
  assert.equal(n.selectedIgnored, String(N1));
});

test('plant HR reaches only the logins of their plants', () => {
  const mine = [String(N1)];
  assert.equal(plantReach({ scopeIds: null, access: { allPlants: true } }), 'EDIT'); // all-plants HR / admin
  assert.equal(plantReach({ scopeIds: mine, access: { plants: [N1] } }), 'EDIT');
  assert.equal(plantReach({ scopeIds: mine, access: null }), 'EDIT'); // not yet given a plant
  assert.equal(plantReach({ scopeIds: mine, access: { plants: [N1, N2] } }), 'READ'); // also works elsewhere
  assert.equal(plantReach({ scopeIds: mine, access: { plants: [N2] } }), 'NONE');
  assert.equal(plantReach({ scopeIds: mine, access: { allPlants: true } }), 'NONE');
  assert.equal(plantReach({ scopeIds: mine, access: { plants: [N1] }, roleCodes: ['MANAGEMENT'] }), 'NONE');
});

test('one gate and one HR login per plant, named like the other plant desks', () => {
  const a = deskAccounts([{ _id: N1, code: 'NEMR001' }, { _id: N2, code: 'NILS002' }]);
  assert.deepEqual(a.map((x) => `${x.email} ${x.role}`), [
    'gate.nemr001@factory.local GATE_SECURITY', 'hr.nemr001@factory.local HR_EXECUTIVE',
    'gate.nils002@factory.local GATE_SECURITY', 'hr.nils002@factory.local HR_EXECUTIVE',
  ]);
  assert.equal(deskAccounts([{ code: 'NEMR001' }], { desks: ['gate'], domain: 'nemr.in' })[0].email, 'gate.nemr001@nemr.in');
  assert.equal(deskAccounts([{ code: 'NEMR001' }], { desks: ['hr'], hrRole: 'HR_MANAGER' })[0].name, 'HR manager (NEMR001)');
  assert.equal(deskAccounts([{ code: 'NEMR001' }], { desks: ['gate'], gateRole: 'GATE' })[0].role, 'GATE'); // your own gate role
});
