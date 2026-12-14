import crypto from 'node:crypto';
import { v2 as cloudinary } from 'cloudinary';
import { env, isCloudinaryConfigured, allowNonCloudUploads } from '../config/env.js';

// Keep provider response bodies, signed URLs and credentials out of public errors and logs.
const storageError = (stage = 'configuration', details = {}) => Object.assign(new Error('Cloudinary storage could not verify the file. No replacement was saved; retry or contact the administrator.'), { status: 503, statusCode: 503, expose: true, code: 'STORAGE_REFUSED', storageDiagnostic: { stage, ...details } });
const digest = buffer => crypto.createHash('sha256').update(buffer).digest('hex');
const httpCode = error => {
  const n = Number(error?.http_code ?? error?.statusCode ?? error?.status);
  return Number.isInteger(n) && n >= 400 && n <= 599 ? n : null;
};
const validId = id => /^factory-erp\/private\/[a-z-]+\/[0-9a-f-]{36}\.bin$/.test(id || '');

function configure() {
  if (!isCloudinaryConfigured()) throw storageError();
  cloudinary.config({ cloud_name: env.cloudinary.cloudName, api_key: env.cloudinary.apiKey, api_secret: env.cloudinary.apiSecret, secure: true });
}

async function fetchVerified(url, ref, stage) {
  let res;
  try { res = await fetch(url, { signal: AbortSignal.timeout(30000), redirect: 'error' }); }
  catch { throw storageError(stage, { reason: 'network-or-redirect' }); }
  if (!res.ok || !res.body) {
    await res.body?.cancel().catch(() => {});
    throw storageError(stage, { reason: 'http', httpStatus: res.status });
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > ref.size) throw storageError(stage, { reason: 'length-mismatch' });
      chunks.push(Buffer.from(chunk));
    }
  } catch (err) {
    throw err?.storageDiagnostic ? err : storageError(stage, { reason: 'stream-failed' });
  }
  const buffer = Buffer.concat(chunks);
  if (size !== ref.size || digest(buffer) !== ref.sha256) throw storageError(stage, { reason: 'checksum-or-length-mismatch' });
  return buffer;
}

export async function readPrivateBlob(ref) {
  configure();
  if (!validId(ref?.publicId) || !Number.isSafeInteger(ref.size) || ref.size < 1 || ref.size > 25 * 1024 * 1024 || !/^[a-f0-9]{64}$/.test(ref.sha256 || '')) throw storageError('reference-validation');
  const opts = { resource_type: 'raw', type: 'authenticated', sign_url: true, secure: true };
  // Prefer the signed CDN path; on a CDN access denial, try Cloudinary's
  // time-limited authenticated download API. Never make an asset public.
  const url = cloudinary.url(ref.publicId, opts);
  try { return await fetchVerified(url, ref, 'signed-cdn-download'); }
  catch (err) {
    const diagnostic = err?.storageDiagnostic;
    if (!diagnostic || diagnostic.reason !== 'http' || ![401,403,404].includes(diagnostic.httpStatus)) throw err;
    let apiUrl;
    try {
      apiUrl = cloudinary.utils.private_download_url(ref.publicId, 'bin', { resource_type: 'raw', type: 'authenticated', expires_at: Math.floor(Date.now()/1000)+120 });
    } catch { throw storageError('authenticated-api-url', { cdnStatus: diagnostic.httpStatus }); }
    try { return await fetchVerified(apiUrl, ref, 'authenticated-api-download'); }
    catch (apiError) { throw storageError('authenticated-api-download', { ...apiError?.storageDiagnostic, cdnStatus: diagnostic.httpStatus }); }
  }
}

export async function removePrivateBlob(ref) {
  if (!ref?.publicId || !isCloudinaryConfigured()) return;
  configure();
  if (!validId(ref.publicId)) throw storageError('cleanup-reference');
  const result = await cloudinary.uploader.destroy(ref.publicId, { resource_type: 'raw', type: 'authenticated', invalidate: true });
  if (!['ok','not found'].includes(result?.result)) throw storageError('cleanup');
}

export async function storePrivateBlob(buffer, group) {
  if (!isCloudinaryConfigured()) {
    if (allowNonCloudUploads()) return null;
    throw storageError();
  }
  configure();
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > 25 * 1024 * 1024 || !/^[a-z-]+$/.test(group)) throw storageError('input-validation');
  const publicId = 'factory-erp/private/' + group + '/' + crypto.randomUUID() + '.bin';
  const ref = { publicId, size: buffer.length, sha256: digest(buffer) };
  try {
    let result;
    try {
      result = await new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream({ public_id: publicId, resource_type: 'raw', type: 'authenticated', overwrite: false, timeout: 60000 }, (err, out) => err ? reject(err) : resolve(out));
        stream.once('error', reject);
        stream.end(buffer);
      });
    } catch (err) { throw storageError('upload', { httpStatus: httpCode(err) }); }
    if (result?.public_id !== publicId || result?.bytes !== ref.size || result?.type !== 'authenticated' || result?.resource_type !== 'raw') throw storageError('upload-response', { idMatches: result?.public_id === publicId, sizeMatches: result?.bytes === ref.size, authenticated: result?.type === 'authenticated', raw: result?.resource_type === 'raw' });
    await readPrivateBlob(ref);
    return ref;
  } catch (err) {
    const diagnostic = err?.storageDiagnostic || { stage: 'unexpected' };
    let cleanup = 'confirmed';
    try { await removePrivateBlob(ref); } catch { cleanup = 'unconfirmed'; }
    throw storageError(diagnostic.stage, { ...diagnostic, cleanup });
  }
}

export async function blobBytes(record) {
  if (record.cloudinaryBlob?.publicId) return readPrivateBlob(record.cloudinaryBlob);
  if (!record.data) throw storageError('legacy-original-missing');
  return Buffer.isBuffer(record.data) ? record.data : Buffer.from(record.data.buffer || record.data);
}
