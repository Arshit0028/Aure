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
