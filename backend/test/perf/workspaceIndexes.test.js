import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { connectDb } from '../../src/config/db.js';
import { workspaceIndexes } from '../../src/models/workspaceIndexes.js';
import { Item } from '../../src/models/masters.js';
import { StockBalance } from '../../src/models/inventory.js';
import { NationalProject } from '../../src/models/nationalProject.js';

test('migration and Mongoose use identical ordered, non-unique keys', () => {
  for (const model of [Item, StockBalance, NationalProject]) {
    for (const [name, keys] of workspaceIndexes[model.collection.name]) {
      const [actual, options] = model.schema.indexes().find(([, o]) => o.name === name);
      assert.deepEqual(Object.entries(actual), Object.entries(keys));
      assert.ok(!options.unique);
    }
  }
});

test('coalesce cold opens, respect configured pool ceiling, retry after failure', async t => {
  const uri = 'mongodb://localhost:27017/fixture';
  const mock = t.mock.method(mongoose, 'connect', async () => { throw Error('offline'); });
  const p = connectDb(uri);
  assert.equal(connectDb(uri), p);
  await assert.rejects(connectDb(uri + '2'), /Disconnect/);
  await assert.rejects(p, /offline/);
  await assert.rejects(connectDb(uri), /offline/);
  assert.equal(mock.mock.callCount(), 2);
  const options = mock.mock.calls[0].arguments[1];
  assert.ok(options.minPoolSize <= options.maxPoolSize);
  assert.equal(options.bufferCommands, false);
});
