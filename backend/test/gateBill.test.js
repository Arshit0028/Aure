import test from 'node:test';
import assert from 'node:assert/strict';
import { scanBill, billMime, reviewedBill, saveArrival } from '../src/services/gateBill.js';

const file = { buffer: Buffer.from('ffd8ff', 'hex') };
const po = '1'.repeat(24);
const line = { purchaseOrderLine: '2'.repeat(24), documentQty: 3.25 };
const review = (over = {}) => reviewedBill({ entry: JSON.stringify({
  purchaseOrder: po, invoiceNo: 'B-15', vehicleNumber: 'HR1234', lines: [line], reviewed: true, ...over,
}) }, file);

test('photo transcription drops unrelated provider fields and impossible dates', async () => {
  const request = async (_, options) => {
    assert.match(options.body, /data:image\/jpeg;base64/);
    const content = JSON.stringify({ invoiceNo: 'B-15', invoiceDate: '2027-02-31', total: 555, lines: [
      { description: 'Oil', quantity: '3.25', uom: 'L', rate: 99 },
    ] });
    return { ok: true, json: async () => ({ choices: [{ finish_reason: 'stop', message: { content } }] }) };
  };
  const draft = await scanBill(file, request, 'mock');
  assert.equal(draft.invoiceDate, '');
  assert.equal(draft.total, undefined);
  assert.deepEqual(draft.lines, [{ sku: '', description: 'Oil', quantity: '3.25', uom: 'L' }]);
});
test('rejects non-images, excessive uploads, truncated output and provider failure', async () => {
  assert.throws(() => billMime({ buffer: Buffer.from('pdf') }));
  assert.throws(() => billMime({ buffer: Buffer.alloc(4 * 1024 * 1024) }));
  await assert.rejects(scanBill(file, async () => ({ ok: true, json: async () => ({ choices: [{ finish_reason: 'length' }] }) }), 'mock'), /complete bill/);
  await assert.rejects(scanBill(file, async () => { throw Error('private'); }, 'mock'), /complete bill/);
});
test('review requires explicit, precise, unique PO quantities', () => {
  for (const over of [{ reviewed: false }, { purchaseOrder: '' }, { invoiceNo: '' }, { lines: [] },
    { lines: [line, line] }, ...[0, -1, 1.555, '5'].map(documentQty => ({ lines: [{ ...line, documentQty }] }))])
    assert.throws(() => review(over));
  assert.deepEqual(review({ sourceType: 'OTHER', rate: 42 }).lines, [line]);
  assert.equal(review().sourceType, 'PURCHASE_ORDER');
});
test('arrival and photo use the same transaction and propagate attachment failures', async () => {
  const session = {};
  let photo;
  const model = { create: async (docs, opts) => {
    assert.equal(opts.session, session);
    return [{ _id: 'entry', number: 'GE1' }];
  }, db: { transaction: fn => fn(session), collection: name => {
    assert.equal(name, 'gate_documents');
    return { insertOne: (doc, options) => { assert.equal(options.session, session); photo = doc; } };
  } } };
  await saveArrival(model, review(), file, { _id: 'guard' });
  assert.equal(photo.entityId, 'entry');
  assert.equal(photo.uploadedBy, 'guard');
  assert.equal(photo.data, file.buffer);
  model.db.collection = () => ({ insertOne: () => { throw Error('disk'); } });
  await assert.rejects(saveArrival(model, review(), file), /disk/);
});
