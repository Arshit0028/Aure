import test from 'node:test';
import assert from 'node:assert/strict';
import { pdfReader } from '../../src/modules/projects/pdfReads.js';

test('duplicate reads share OCR only within a plant and drafts stay isolated', async () => {
  let calls = 0;
  const read = pdfReader(async () => ({ sheets: [{ page: ++calls }] }));
  const page = (plant = 'A', hash = 'file1') => read(Buffer.alloc(1), plant, hash);
  const [first, second] = await Promise.all([page(), page()]);
  first.sheets[0].page = 100;
  assert.equal(second.sheets[0].page, 1);
  assert.equal((await page()).sheets[0].page, 1);
  assert.equal((await page('B')).sheets[0].page, 2);
  assert.equal((await page('B','file2')).sheets[0].page, 3);
});

test('failures, busy responses and expired results can always be retried', async () => {
  let calls = 0;
  const read = pdfReader(async () => {
    if (++calls === 1) throw Error('timeout');
    return calls === 2 ? { rows: [] } : { sheets: [calls] };
  }, 0);
  const attempt = () => read(Buffer.alloc(1),'A','file1');
  await assert.rejects(attempt, /timeout/);
  assert.deepEqual(await attempt(), { rows: [] });
  assert.deepEqual(await attempt(), { sheets: [3] });
  assert.deepEqual(await attempt(), { sheets: [4] });
});

test('PDF counters distinguish contention, errors, shared work and cached results without content', async () => {
  const { pdfActivity, resetPdfActivity } = await import('../../src/services/pdfActivity.js');
  resetPdfActivity();
  const read = pdfReader(async b => b === 0 ? { busy: true } : b === 1 ? {} : { sheets: ['private'] });
  await Promise.all([read(2,'A','private'),read(2,'A','private')]);
  await read(2,'A','private');
  await read(0,'B','busy');
  await read(1,'B','bad');
  const { totalMs, ...counts } = pdfActivity();
  assert.ok(totalMs >= 0);
  assert.deepEqual(counts, { reads: 3, cacheHits: 1, shared: 1, busy: 1, incomplete: 1, running: 0 });
});

test('multi-document rechecks reuse all eight files and isolate another plant', async () => {
  let calls = 0;
  const read = pdfReader(async () => ({ sheets: [{ page: ++calls }] }));
  const review = plant => Promise.all(Array.from({length:8}, (_, i) => read(i, plant, 'file' + i)));
  const first = await review('NILS');
  assert.deepEqual(await review('NILS'), first);
  assert.equal(calls, 8);
  const other = await review('NEMR');
  assert.notDeepEqual(first, other);
  assert.equal(calls, 16);
  await review('NILS');
  assert.equal(calls, 24);
});

test('OCR cache respects total bytes and recency and bypasses oversized results', async () => {
  let calls = 0;
  const size = Buffer.byteLength(JSON.stringify({sheets:['x']}));
  const read = pdfReader(async x => { calls++; return { sheets: [x] }; }, 60000, { maxBytes: 2 * size });
  for (const hash of ['a','b','a','c','a','b']) await read(hash,'plant',hash);
  assert.equal(calls, 4);
  for (let i = 0; i < 2; i++) await read('x'.repeat(128), 'plant', 'large');
  assert.equal(calls, 6);
  await read('a','plant','a');
  assert.equal(calls, 6);
});

test('a long package can be reviewed again without redoing OCR, with fixed expiry',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1});
  let calls=0;
  const read=pdfReader(async()=>({sheets:[++calls]}));
  const load=()=>read(Buffer.alloc(0),'plant','hash');
  await load();
  t.mock.timers.tick(5*60_000);
  await load();
  assert.equal(calls,1);
  t.mock.timers.tick(10*60_000);
  await load();
  assert.equal(calls,2);
});
