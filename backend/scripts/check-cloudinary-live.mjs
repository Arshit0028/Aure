// Explicit synthetic cloud probe. No ERP document or employee data is created.
import crypto from 'node:crypto';
import { v2 as cloudinary } from 'cloudinary';
import { isCloudinaryConfigured } from '../src/config/env.js';
import { storePrivateBlob, readPrivateBlob, removePrivateBlob } from '../src/services/privateCloudStorage.js';

if (!process.argv.includes('--run') || !isCloudinaryConfigured()) throw new Error('Requires --run and a configured Cloudinary account.');
const bytes = crypto.randomBytes(256);
let ref;
try {
  ref = await storePrivateBlob(bytes, 'health-probe');
  if (!ref) throw new Error('Cloudinary upload not performed');
  if (!(await readPrivateBlob(ref)).equals(bytes)) throw new Error('Byte mismatch');
  const unsigned = cloudinary.url(ref.publicId, { resource_type: 'raw', type: 'authenticated', sign_url: false, secure: true });
  const res = await fetch(unsigned, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  await res.body?.cancel();
  if (![401,403,404].includes(res.status)) throw new Error('Unsigned asset access was not conclusively denied');
  console.log('PASS: authenticated raw upload, signed download, byte integrity and unsigned-access denial.');
} catch (error) {
  console.error(JSON.stringify({ result: 'FAIL', diagnostic: error?.storageDiagnostic || { stage: 'probe', reason: 'verification-failed' } }));
  process.exitCode = 1;
} finally {
  if (ref) {
    try { await removePrivateBlob(ref); console.log('Synthetic asset cleanup confirmed.'); }
    catch { console.error('Synthetic asset cleanup unconfirmed. Inspect health-probe assets in Cloudinary.'); process.exitCode = 1; }
  }
}
