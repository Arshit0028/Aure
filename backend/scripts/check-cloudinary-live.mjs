// Explicit synthetic cloud probe. No ERP document or employee data is created.
import PDFDocument from 'pdfkit';
import XLSX from 'xlsx';
import { v2 as cloudinary } from 'cloudinary';
import { isCloudinaryConfigured } from '../src/config/env.js';
import { storePrivateBlob, readPrivateBlob, removePrivateBlob } from '../src/services/privateCloudStorage.js';

if (!process.argv.includes('--run') || !isCloudinaryConfigured()) throw new Error('Requires --run and a configured Cloudinary account.');

const pdf = await new Promise((resolve, reject) => {
  const doc = new PDFDocument();
  const chunks = [];
  doc.on('data', chunk => chunks.push(chunk));
  doc.once('error', reject);
  doc.once('end', () => resolve(Buffer.concat(chunks)));
  doc.text('Synthetic ERP Cloudinary storage check');
  doc.end();
});
const workbook = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['Synthetic ERP storage check', 1]]), 'Probe');
const spreadsheet = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
const cases = [
  { fileName: 'probe.txt', mimeType: 'text/plain', bytes: Buffer.from('ERP storage test') },
  { fileName: 'probe.pdf', mimeType: 'application/pdf', bytes: pdf },
  { fileName: 'probe.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', bytes: spreadsheet },
];
for (const file of cases) {
  let ref;
  try {
    ref = await storePrivateBlob(file.bytes, 'health-probe', file);
    if (!ref) throw new Error('Cloudinary upload not performed');
    if (!(await readPrivateBlob(ref)).equals(file.bytes)) throw new Error('Byte mismatch');
    const unsigned = cloudinary.url(ref.publicId, { resource_type: 'raw', type: 'authenticated', sign_url: false, secure: true });
    const res = await fetch(unsigned, { redirect: 'error', signal: AbortSignal.timeout(15000) });
    await res.body?.cancel();
    if (![401,403,404].includes(res.status)) throw Object.assign(new Error('Unsigned asset access was not conclusively denied'), { storageDiagnostic: { stage: 'unsigned-access', httpStatus: res.status } });
    console.log(JSON.stringify({ result: 'PASS', format: file.fileName, upload: true, signedDownload: true, checksum: true, unsignedDenied: true }));
  } catch (error) {
    console.error(JSON.stringify({ result: 'FAIL', format: file.fileName, diagnostic: error?.storageDiagnostic || { stage: 'probe', reason: 'verification-failed' } }));
    process.exitCode = 1;
  } finally {
    if (ref) {
      try { await removePrivateBlob(ref); console.log(JSON.stringify({ format: file.fileName, cleanup: 'confirmed' })); }
      catch { console.error(JSON.stringify({ format: file.fileName, cleanup: 'unconfirmed' })); process.exitCode = 1; }
    }
  }
}
