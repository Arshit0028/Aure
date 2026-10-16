import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { createApp } from '../../src/app.js';

/* /health shows the round trip to the database, and answers at once when there is no database. */
test('/health reports the database round trip, and answers without a database', async () => {
  assert.equal(mongoose.connection.readyState, 0);
  const server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  try {
    const t0 = Date.now();
    const res = await fetch(`http://127.0.0.1:${server.address().port}/health`);
    assert.equal(res.status, 200);
    const { data } = await res.json();
    assert.equal(data.status, 'ok');
    assert.deepEqual(data.database, { state: 'disconnected', pingMs: null });
    assert.ok(Date.now() - t0 < 1000);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
