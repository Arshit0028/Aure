import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createPoRenderer } from '../../src/services/pdf/poLayout.js';

function fixture(options = {}) {
  const profile = { plant: { _id:'alpha', code:'NEMR' }, company: { legalName:'Example' },
    settings: { showLogo:true }, logo: Buffer.from('one'), signature: Buffer.from('abc') };
  const spec = { number: 'PO/1', watermark: 'NOT APPROVED', lines:[{catalogueNo:'01'}] };
  let count = 0;
  const render = async () => Object.assign(Buffer.from(String(++count)), {pageCount: 2});
  const layout = createPoRenderer({ render, ...options });
  return { profile, spec, layout, read: (id='a') => layout(profile, spec, id) };
}

test('only identical PO and plant inputs share work, with isolated buffer copies', async () => {
  const { read, profile, spec } = fixture();
  const results = await Promise.all(Array.from({length:10}, () => read()));
  assert.ok(results.every(v => v.toString() === '1' && v.pageCount === 2));
  results[0].fill(0);
  assert.equal(results[1].toString(), '1');
  assert.equal((await read()).toString(), '1');
  assert.equal((await read('b')).toString(), '2');
  profile.plant._id = 'beta';
  assert.equal((await read()).toString(), '3');
  profile.plant.code = 'NILS';
  assert.equal((await read()).toString(), '4');
  spec.watermark = null;
  assert.equal((await read()).toString(), '5');
  spec.lines[0].catalogueNo = '02';
  assert.equal((await read()).toString(), '6');
  spec.terms = { clauses: [{text:'Payment on receipt'}] };
  assert.equal((await read()).toString(), '7');
  profile.signature[1]++;
  assert.equal((await read()).toString(), '8');
  profile.company.legalName = 'Revised';
  assert.equal((await read()).toString(), '9');
  profile.settings.showLogo = false;
  assert.equal((await read()).toString(), '10');
});

test('PO layout storage honours entry, byte, age and identity limits', async () => {
  for (const limit of [{maxEntries:2},{maxBytes:2}]) {
    const { read } = fixture(limit);
    for (const [id, n] of [['a',1],['b',2],['a',1],['c',3],['b',4]]) {
      assert.equal((await read(id)).toString(),String(n));
    }
  }
  const { read } = fixture({ ttlMs: 5 });
  await read();
  await delay(20);
  assert.equal((await read()).toString(), '2');
  const bypass = fixture({maxBytes:0});
  await bypass.read();
  assert.equal((await bypass.read()).toString(), '2');
  const legacy = fixture();
  delete legacy.profile.plant;
  await legacy.read();
  assert.equal((await legacy.read()).toString(), '2');
});

test('a failed render never poisons retries', async () => {
  let next = 0;
  const { read } = fixture({render: async () => {
    if (!next++) throw new Error('Unavailable');
    return Buffer.from('ok');
  }});
  const calls = await Promise.allSettled([read(),read()]);
  assert.ok(calls.every(r => r.status === 'rejected'));
  assert.equal((await read()).toString(),'ok');
  assert.equal(next,2);
});
