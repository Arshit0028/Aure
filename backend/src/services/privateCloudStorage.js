import crypto from 'node:crypto';
import { v2 as cloudinary } from 'cloudinary';
import { env, isCloudinaryConfigured, allowNonCloudUploads } from '../config/env.js';

// Keep provider response bodies, signed URLs and credentials out of public errors and logs.
const storageError = (stage = 'configuration', details = {}) => Object.assign(new Error('Cloudinary storage could not verify the file. No replacement was saved; retry or contact the administrator.'), { status: 503, statusCode: 503, expose: true, code: 'STORAGE_REFUSED', storageDiagnostic: { stage, ...details } });
const digest = buffer => crypto.createHash('sha256').update(buffer).digest('hex');
// Classify provider messages without emitting arbitrary response text or secrets.
export function classifyUploadRejection(message) {
  const m = String(message || '').slice(0, 2048);
  if (/invalid signature|signature.*invalid|timestamp.*(?:invalid|expired)/i.test(m)) return 'signature-or-clock';
  if (/public.?id|folder|asset.?folder/i.test(m)) return 'asset-naming';
  if (/file.?name|extension|file format|unsupported format|invalid (?:file|image)|allowed formats/i.test(m)) return 'file-name-or-format';
  if (/quota|limit|too large|maximum|credits|storage.*full/i.test(m)) return 'account-or-size-limit';
  if (/preset/i.test(m)) return 'upload-preset';
  if (/authenticated|delivery type|not allowed|not enabled|not supported|permission|forbidden/i.test(m)) return 'account-or-delivery-policy';
  if (/api.?key|credentials|cloud.?name/i.test(m)) return 'credentials-or-account';
  if (/missing.*file|file.*missing|multipart|empty file/i.test(m)) return 'multipart-file';
  return 'unclassified-provider-rejection';
}

// Keep the original safe extension and declared MIME; never include customer filenames
// or directory components in Cloudinary identifiers. Old .bin references still work.
const MIME_EXT = {
  'application/pdf': 'pdf', 'text/plain': 'txt', 'text/csv': 'csv',
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/msword': 'doc', 'application/zip': 'zip', 'video/mp4': 'mp4',
  'image/vnd.dwg': 'dwg', 'application/dxf': 'dxf', 'image/vnd.dxf': 'dxf',
};
export function privateUploadFormat({ fileName, mimeType } = {}) {
  const mime = String(mimeType || '').trim().toLowerCase().split(';')[0].trim();
  const safeMime = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(mime) ? mime : 'application/octet-stream';
  const ext = String(fileName || '').split(/[\\/]/).pop().match(/\.([a-z0-9]{1,10})$/i)?.[1]?.toLowerCase();
  return { extension: ext || MIME_EXT[safeMime] || 'bin', mimeType: safeMime };
}

/** Signed REST multipart, with an explicit raw filename and no disk copy. */
async function uploadAuthenticatedRaw(buffer, publicId, mimeType) {
  const params = { public_id: publicId, type: 'authenticated', overwrite: 'false', timestamp: String(Math.floor(Date.now() / 1000)) };
  const signature = cloudinary.utils.api_sign_request(params, env.cloudinary.apiSecret);
  const form = new FormData();
  for (const [key, value] of Object.entries(params)) form.set(key, value);
  form.set('api_key', env.cloudinary.apiKey);
  form.set('signature', signature);
  form.set('file', new Blob([buffer], { type: mimeType }), publicId.split('/').pop());
  const endpoint = 'https://api.cloudinary.com/v1_1/' + encodeURIComponent(env.cloudinary.cloudName) + '/raw/upload';
  let res;
  try {
    res = await fetch(endpoint, { method: 'POST', body: form, signal: AbortSignal.timeout(60000), redirect: 'error' });
  } catch { throw storageError('upload', { transport: 'signed-multipart', reason: 'network-or-redirect' }); }
  let result;
  try { result = await res.json(); } catch { throw storageError('upload', { transport: 'signed-multipart', httpStatus: res.status, reason: 'invalid-provider-response' }); }
  if (!res.ok || result?.error) {
    throw storageError('upload', { transport: 'signed-multipart', httpStatus: res.status, reason: classifyUploadRejection(result?.error?.message) });
  }
  return result;
}
const validId = id => /^factory-erp\/private\/[a-z-]+\/[0-9a-f-]{36}\.[a-z0-9]{1,10}$/.test(id || '');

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
      apiUrl = cloudinary.utils.private_download_url(ref.publicId, ref.publicId.split('.').pop(), { resource_type: 'raw', type: 'authenticated', expires_at: Math.floor(Date.now()/1000)+120 });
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

export async function storePrivateBlob(buffer, group, file = {}) {
  if (!isCloudinaryConfigured()) {
    if (allowNonCloudUploads()) return null;
    throw storageError();
  }
  configure();
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > 25 * 1024 * 1024 || !/^[a-z-]+$/.test(group)) throw storageError('input-validation');
  const { extension, mimeType } = privateUploadFormat(file);
  const publicId = 'factory-erp/private/' + group + '/' + crypto.randomUUID() + '.' + extension;
  const ref = { publicId, size: buffer.length, sha256: digest(buffer) };
  try {
    const result = await uploadAuthenticatedRaw(buffer, publicId, mimeType);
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
