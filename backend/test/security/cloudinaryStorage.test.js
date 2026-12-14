import test from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { v2 as cloudinary } from 'cloudinary';
import { cloudinaryCredentials, allowNonCloudUploads, env } from '../../src/config/env.js';
import { storePrivateBlob, readPrivateBlob, blobBytes } from '../../src/services/privateCloudStorage.js';

test('Cloudinary configuration supports a complete URL or explicit credentials, never a mixed set', () => {
  const url = 'cloudinary://test-key:test-secret@demo';
  assert.deepEqual(cloudinaryCredentials({ CLOUDINARY_URL: url }), { cloudName: 'demo', apiKey: 'test-key', apiSecret: 'test-secret' });
  assert.deepEqual(cloudinaryCredentials({ CLOUDINARY_URL: url, CLOUDINARY_CLOUD_NAME: 'other' }), { cloudName: 'other', apiKey: '', apiSecret: '' });
  assert.equal(allowNonCloudUploads({ NODE_ENV: 'production', ALLOW_LOCAL_FILES: 'true' }), false);
  assert.equal(allowNonCloudUploads({ NODE_ENV: 'development' }), false);
  assert.equal(allowNonCloudUploads({ NODE_ENV: 'development', ALLOW_LOCAL_FILES: 'true' }), true);
  assert.equal(allowNonCloudUploads({ NODE_ENV: 'test' }), true);
});

test('private Cloudinary upload is authenticated, checksum-verified and never silently falls back', async t => {
  const original = env.cloudinary;
  const originalSDK = cloudinary.config();
  env.cloudinary = { cloudName: 'demo', apiKey: 'test-key', apiSecret: 'test-secret' };
  t.after(() => { env.cloudinary = original; cloudinary.config(originalSDK); });
  const bytes = Buffer.from('private file bytes');
  let uploaded, deleted = 0, corrupt = false;
  t.mock.method(cloudinary.uploader, 'upload_stream', (opts, cb) => {
    assert.equal(opts.type, 'authenticated');
    assert.equal(opts.resource_type, 'raw');
    assert.equal(opts.overwrite, false);
    return new Writable({ write(chunk, enc, done) { uploaded = Buffer.from(chunk); done(); }, final(done) {
      cb(null, { public_id: opts.public_id, bytes: uploaded.length, type: 'authenticated', resource_type: 'raw' }); done();
    } });
  });
  t.mock.method(cloudinary, 'url', (id, opts) => {
    assert.match(id, /^factory-erp\/private\/business-documents\//);
    assert.equal(opts.sign_url, true);
    assert.equal(opts.type, 'authenticated');
    return 'https://res.cloudinary.com/demo/raw/authenticated/signed-test';
  });
  t.mock.method(globalThis, 'fetch', async () => new Response(corrupt ? Buffer.from('bad') : uploaded));
  t.mock.method(cloudinary.uploader, 'destroy', async () => { deleted += 1; });
  const ref = await storePrivateBlob(bytes, 'business-documents');
  assert.deepEqual(await readPrivateBlob(ref), bytes);
  assert.deepEqual(await blobBytes({ data: bytes }), bytes);
  assert.deepEqual(await blobBytes({ cloudinaryBlob: ref }), bytes);
  corrupt = true;
  await assert.rejects(storePrivateBlob(bytes, 'business-documents'), /could not verify/);
  assert.equal(deleted, 1);
  await assert.rejects(readPrivateBlob({ ...ref, publicId: 'https://example.com/private' }), /could not verify/);
});
