import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { inspectFile, sanitizeFileName, contentDisposition } from '../../src/services/documents/fileInspection.js';
import { scanBuffer } from '../../src/services/documents/malwareScan.js';

/* A minimal ZIP writer (stored entries) — enough to build Office files. */
function zip(entries, { declaredSize } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const data = Buffer.from(content);
    const n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(declaredSize ?? data.length, 24);
    central.writeUInt16LE(n.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, n, data);
    centrals.push(central, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const PDF = Buffer.from('%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');
const refusedWith = (buf, name, code, opts) => assert.throws(() => inspectFile(buf, name, opts), (e) => e.code === code && e.status === 400);

test('PDF: accepted, truncated refused, active content flagged', () => {
  assert.equal(inspectFile(PDF, 'po.pdf').key, 'pdf');
  refusedWith(Buffer.from('%PDF-1.7\n1 0 obj'), 'po.pdf', 'PDF_TRUNCATED');
  const js = Buffer.from('%PDF-1.7\n<< /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >>\n%%EOF');
  assert.deepEqual(inspectFile(js, 'x.pdf').flags, ['pdf-javascript']);
  const json = Buffer.from('%PDF-1.7\n<< /JSON 1 >>\n%%EOF');
  assert.deepEqual(inspectFile(json, 'x.pdf').flags, [], '/JSON is not /JS');
});

test('images by signature, whatever the name says', () => {
  assert.equal(inspectFile(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]), 'a.pdf').key, 'png');
  assert.equal(inspectFile(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]), 'scan.png').key, 'jpeg');
  assert.equal(inspectFile(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')]), 'x').key, 'webp');
  assert.equal(inspectFile(Buffer.from([0x49, 0x49, 0x2a, 0x00, 8, 0]), 'fax.tif').key, 'tiff');
  refusedWith(Buffer.concat([Buffer.alloc(4), Buffer.from('ftypheic'), Buffer.alloc(8)]), 'IMG_1.HEIC', 'HEIC');
});

test('Office: docx / xlsx accepted, macros, plain archives and bombs refused', () => {
  const ct = ['[Content_Types].xml', '<Types/>'];
  assert.equal(inspectFile(zip([ct, ['word/document.xml', '<w/>']]), 'a.docx').key, 'docx');
  assert.equal(inspectFile(zip([ct, ['xl/workbook.xml', '<x/>']]), 'a.xlsx').key, 'xlsx');
  assert.deepEqual(inspectFile(zip([ct, ['xl/workbook.xml', '<x/>'], ['xl/embeddings/oleObject1.bin', 'x']]), 'a.xlsx').flags, ['embedded-objects']);
  refusedWith(zip([ct, ['xl/workbook.xml', '<x/>'], ['xl/vbaProject.bin', 'macro']]), 'po.xlsx', 'MACRO');
  refusedWith(zip([['readme.txt', 'hi']]), 'files.zip', 'ARCHIVE');
  refusedWith(zip([ct, ['xl/workbook.xml', 'x']], { declaredSize: 400 * 1024 * 1024 }), 'bomb.xlsx', 'ZIP_BOMB');
});

test('CAD, e-mail and CSV', () => {
  assert.equal(inspectFile(Buffer.from('AC1032\0\0\0\0'), 'gtp.dwg').key, 'dwg');
  assert.equal(inspectFile(Buffer.from('  0\nSECTION\n  2\nHEADER\n'), 'plan.dxf').key, 'dxf');
  const eml = 'Received: from mx\r\nFrom: buyer@customer.in\r\nTo: sales@nemr.in\r\nSubject: PO 4500123\r\nMIME-Version: 1.0\r\n\r\nPlease find our PO.';
  assert.equal(inspectFile(Buffer.from(eml), 'po.eml').key, 'eml');
  assert.equal(inspectFile(Buffer.from('item,qty\nTRF-001,2\n'), 'lines.csv').key, 'csv');
  refusedWith(Buffer.from('item,qty\nTRF-001,2\n'), 'lines.txt', 'PLAIN_TEXT');
});

test('active content, programs and legacy Office', () => {
  refusedWith(Buffer.from('<html><script>alert(1)</script></html>'), 'po.pdf', 'ACTIVE_CONTENT');
  refusedWith(Buffer.from('<?xml version="1.0"?><svg onload="x()"/>'), 'logo.png', 'ACTIVE_CONTENT');
  refusedWith(Buffer.from('a,b\n=HYPERLINK("javascript:alert(1)")\n'), 'x.csv', 'ACTIVE_CONTENT');
  refusedWith(Buffer.from([0x4d, 0x5a, 0x90, 0x00]), 'po.pdf', 'EXECUTABLE');
  const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]);
  refusedWith(ole, 'po.xls', 'LEGACY_OFFICE');
  assert.equal(inspectFile(ole, 'po.xls', { allowLegacyOffice: true }).key, 'xls');
  refusedWith(ole, 'po.bin', 'LEGACY_OFFICE', { allowLegacyOffice: true });
  refusedWith(Buffer.alloc(0), 'x.pdf', 'EMPTY');
});

test('file names cannot lie or escape', () => {
  assert.equal(sanitizeFileName('PO 4500123.pdf.exe', 'pdf'), 'PO 4500123.pdf');
  assert.equal(sanitizeFileName('scan.pdf', 'jpg'), 'scan.jpg');
  assert.equal(sanitizeFileName('invoice\u202Efdp.exe', 'pdf'), 'invoicefdp.pdf');
  assert.equal(sanitizeFileName('../../etc/passwd', 'pdf'), 'passwd.pdf');
  assert.equal(sanitizeFileName('C:\\Users\\a\\PO:1<2>.pdf', 'pdf'), 'PO_1_2_.pdf');
  assert.equal(sanitizeFileName('', 'pdf'), 'document.pdf');
  assert.equal(sanitizeFileName('Scan 12.10.2026.pdf', 'pdf'), 'Scan 12.10.2026.pdf');
});

test('Content-Disposition carries a safe ASCII name and the exact UTF-8 name', () => {
  const v = contentDisposition('खरीद "PO" 12.pdf');
  assert.match(v, /^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''/);
  assert.ok(!/filename="[^"]*"[^;]*"/.test(v), 'no stray quotes in the fallback');
  assert.ok(v.includes(encodeURIComponent('खरीद')));
  assert.match(contentDisposition('a.pdf', { inline: true }), /^inline;/);
});

/* --- clamd stand-in speaking INSTREAM ------------------------------------ */
function fakeClamd() {
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let body = Buffer.alloc(0);
    let started = false;
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (!started) {
        const z = buf.indexOf(0);
        if (z < 0) return;
        started = true;
        buf = buf.subarray(z + 1);
      }
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0);
        if (len === 0) {
          sock.end(body.includes('EICAR') ? 'stream: Eicar-Test-Signature FOUND\0' : 'stream: OK\0');
          return;
        }
        if (buf.length < 4 + len) return;
        body = Buffer.concat([body, buf.subarray(4, 4 + len)]);
        buf = buf.subarray(4 + len);
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('virus scanner: clean, infected, unreachable (required → refuse; optional → flag)', async () => {
  const server = await fakeClamd();
  const cfg = { enabled: true, host: '127.0.0.1', port: server.address().port, timeoutMs: 3000, required: true };
  try {
    assert.deepEqual(await scanBuffer(Buffer.alloc(200_000, 7), cfg), { scanned: true, clean: true, engine: 'clamav' });
    const bad = await scanBuffer(Buffer.from('X5O!P%@AP EICAR-STANDARD-ANTIVIRUS-TEST-FILE'), cfg);
    assert.equal(bad.clean, false);
    assert.equal(bad.signature, 'Eicar-Test-Signature');
  } finally {
    server.close();
  }
  const down = { ...cfg, port: 1 };
  await assert.rejects(scanBuffer(Buffer.from('x'), down), (e) => e.status === 503 && e.code === 'SCANNER_UNAVAILABLE');
  const optional = await scanBuffer(Buffer.from('x'), { ...down, required: false });
  assert.equal(optional.scanned, false);
  assert.deepEqual(await scanBuffer(Buffer.from('x'), { enabled: false }), { scanned: false });
});
