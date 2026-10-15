import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cachedUser, forgetUser, forgetUsers } from '../../src/services/authCache.js';

test('the signed-in person is loaded once for a burst of requests and reused', async () => {
  forgetUsers();
  let loads = 0;
  const load = async (id) => { loads += 1; await new Promise((r) => setTimeout(r, 20)); return { _id: id, name: 'A', v: loads }; };
  const all = await Promise.all(Array.from({ length: 12 }, () => cachedUser('u1', load)));
  assert.equal(loads, 1);
  assert.ok(all.every((u) => u.v === 1));
  await cachedUser('u1', load);
  assert.equal(loads, 1);
});

test('a change to that person, or to any role, is seen on the very next request', async () => {
  forgetUsers();
  let version = 1;
  const load = async (id) => ({ _id: id, version });
  assert.equal((await cachedUser('u2', load)).version, 1);
  version = 2;
  assert.equal((await cachedUser('u2', load)).version, 1); // cached
  forgetUser('u2');
  assert.equal((await cachedUser('u2', load)).version, 2);
  version = 3;
  forgetUsers();
  assert.equal((await cachedUser('u2', load)).version, 3);
});

test('a load that was in flight when the person changed is not kept', async () => {
  forgetUsers();
  let version = 1;
  let release;
  const slow = (id) => { const read = version; return new Promise((r) => { release = () => r({ _id: id, version: read }); }); };
  const first = cachedUser('u3', slow);
  forgetUser('u3'); // e.g. deactivated while the old record was being read
  version = 2;
  release();
  assert.equal((await first).version, 1); // that request saw what it read…
  const fresh = await cachedUser('u3', async (id) => ({ _id: id, version }));
  assert.equal(fresh.version, 2); // …but it was not cached for anyone else
});

test('AUTH_CACHE_SECONDS=0 turns the cache off', async () => {
  process.env.AUTH_CACHE_SECONDS = '0';
  try {
    let loads = 0;
    const load = async (id) => { loads += 1; return { _id: id }; };
    await cachedUser('u4', load); await cachedUser('u4', load);
    assert.equal(loads, 2);
  } finally { delete process.env.AUTH_CACHE_SECONDS; }
});
