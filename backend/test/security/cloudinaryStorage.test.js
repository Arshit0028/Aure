import test from 'node:test';
import assert from 'node:assert/strict';
import { v2 as cloudinary } from 'cloudinary';
import { cloudinaryCredentials, allowNonCloudUploads, env } from '../../src/config/env.js';
import { storePrivateBlob, readPrivateBlob, blobBytes, classifyUploadRejection } from '../../src/services/privateCloudStorage.js';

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
  let uploaded, deleted = 0, corrupt = false, denyCdn = false, denyApi = false, rejectUpload = false;
  t.mock.method(cloudinary, 'url', (id, opts) => {
    assert.match(id, /^factory-erp\/private\/business-documents\//);
    assert.equal(opts.sign_url, true);
    assert.equal(opts.type, 'authenticated');
    return 'https://res.cloudinary.com/demo/raw/authenticated/signed-test';
  });
  t.mock.method(cloudinary.utils, 'private_download_url', (id, format, opts) => {
    assert.match(id, /\.bin$/);
    assert.equal(format, 'bin');
    assert.equal(opts.type, 'authenticated');
    assert.equal(opts.resource_type, 'raw');
    return 'https://api.cloudinary.com/test/download';
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === 'https://api.cloudinary.com/v1_1/demo/raw/upload') {
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'error');
      const form = options.body;
      const publicId = form.get('public_id');
      assert.equal(form.get('type'), 'authenticated');
      assert.equal(form.get('overwrite'), 'false');
      assert.equal(form.get('api_key'), 'test-key');
      assert.equal(form.get('signature'), cloudinary.utils.api_sign_request({ public_id: publicId, type: 'authenticated', overwrite: 'false', timestamp: form.get('timestamp') }, 'test-secret'));
      assert.equal(form.has('api_secret'), false);
      const file = form.get('file');
      assert.equal(file.name, publicId.split('/').pop());
      assert.match(file.name, /\.bin$/);
      assert.equal(file.type, 'application/octet-stream');
      uploaded = Buffer.from(await file.arrayBuffer());
      assert.deepEqual(uploaded, bytes);
      if (rejectUpload) return Response.json({ error: { message: 'Invalid file extension: sensitive provider details' } }, { status: 400 });
      return Response.json({ public_id: publicId, bytes: uploaded.length, type: 'authenticated', resource_type: 'raw' });
    }
    if (url.includes('res.cloudinary.com') && denyCdn) return new Response(null, { status: 401 });
    if (url.includes('api.cloudinary.com') && denyApi) return new Response(null, { status: 403 });
    return new Response(corrupt ? Buffer.from('bad') : uploaded);
  });
  t.mock.method(cloudinary.uploader, 'destroy', async () => { deleted += 1; return { result: 'ok' }; });
  const ref = await storePrivateBlob(bytes, 'business-documents');
  assert.deepEqual(await readPrivateBlob(ref), bytes);
  assert.deepEqual(await blobBytes({ data: bytes }), bytes);
  assert.deepEqual(await blobBytes({ cloudinaryBlob: ref }), bytes);
  denyCdn = true;
  assert.deepEqual(await readPrivateBlob(ref), bytes);
  denyApi = true;
  await assert.rejects(storePrivateBlob(bytes, 'business-documents'), err =>
    err.storageDiagnostic.stage === 'authenticated-api-download' && err.storageDiagnostic.cdnStatus === 401 && err.storageDiagnostic.httpStatus === 403 && err.storageDiagnostic.cleanup === 'confirmed');
  denyCdn = false; denyApi = false; corrupt = true;
  await assert.rejects(storePrivateBlob(bytes, 'business-documents'), err =>
    err.storageDiagnostic.stage === 'signed-cdn-download' && err.storageDiagnostic.cleanup === 'confirmed');
  corrupt = false; rejectUpload = true;
  await assert.rejects(storePrivateBlob(bytes, 'business-documents'), err =>
    err.storageDiagnostic.stage === 'upload' && err.storageDiagnostic.httpStatus === 400 && err.storageDiagnostic.transport === 'signed-multipart' && err.storageDiagnostic.reason === 'file-name-or-format' && !JSON.stringify(err.storageDiagnostic).includes('sensitive'));
  assert.equal(deleted, 3);
  await assert.rejects(readPrivateBlob({ ...ref, publicId: 'https://example.com/private' }), /could not verify/);
});

test('provider rejection classifications never return provider text', () => {
  assert.equal(classifyUploadRejection('Invalid signature abc123'), 'signature-or-clock');
  assert.equal(classifyUploadRejection('Invalid public ID'), 'asset-naming');
  assert.equal(classifyUploadRejection('Unsupported file format'), 'file-name-or-format');
  assert.equal(classifyUploadRejection('Authenticated delivery type not allowed'), 'account-or-delivery-policy');
  assert.equal(classifyUploadRejection('arbitrary confidential message'), 'unclassified-provider-rejection');
});
