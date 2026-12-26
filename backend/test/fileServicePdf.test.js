import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCloudinaryPublicId,
  inferFileMeta,
  readFileAsset,
} from '../src/services/fileService.js';

test('buildCloudinaryPublicId preserves .pdf extension on raw uploads and omits double extension on images', () => {
  const pdfId = buildCloudinaryPublicId('GA Drawing Rev-02 (Final).pdf', 'application/pdf');
  assert.match(pdfId, /^GA_Drawing_Rev-02_Final_[0-9a-f]{8}\.pdf$/);

  const imgId = buildCloudinaryPublicId('panel photo.png', 'image/png');
  assert.match(imgId, /^panel_photo_[0-9a-f]{8}$/);
  assert.ok(!imgId.endsWith('.png'));

  const dwgId = buildCloudinaryPublicId('busbar_layout.dwg', 'application/octet-stream');
  assert.match(dwgId, /^busbar_layout_[0-9a-f]{8}\.dwg$/);
});

test('inferFileMeta detects PDF MIME type and appends .pdf extension on legacy records', () => {
  const pdfBytes = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF');

  const fromLegacyName = inferFileMeta({ originalName: 'Transformer_GA.pdf', mimeType: undefined, format: undefined });
  assert.equal(fromLegacyName.mimeType, 'application/pdf');
  assert.equal(fromLegacyName.filename, 'Transformer_GA.pdf');

  const fromMagic = inferFileMeta({ originalName: 'drawing_rev1', mimeType: 'application/octet-stream', buffer: pdfBytes });
  assert.equal(fromMagic.mimeType, 'application/pdf');
  assert.equal(fromMagic.filename, 'drawing_rev1.pdf');
});

test('readFileAsset rejects HTML error pages returned for a PDF and strips leading BOM bytes before %PDF-', async () => {
  const htmlErr = Buffer.from('<!doctype html><html><body>401 Unauthorized</body></html>');
  const bomPdf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('%PDF-1.4\n%test\n%%EOF')]);

  /* Direct URL returns HTML error -> must NOT return corrupted HTML as a PDF */
  await assert.rejects(
    () => readFileAsset(
      {
        _id: '507f1f77bcf86cd799439011',
        provider: 'cloudinary',
        resourceType: 'raw',
        publicId: 'factory-erp/designs/legacy_abc123',
        secureUrl: 'https://res.cloudinary.com/demo/raw/upload/v1/factory-erp/designs/legacy_abc123',
        originalName: 'GA_Drawing.pdf',
      },
      {
        fetchImpl: async () => new Response(htmlErr, { status: 200, headers: { 'content-type': 'text/html' } }),
      },
    ),
    (err) => err.code === 'STORAGE_CORRUPT' && err.status === 502,
  );

  /* Direct URL returns valid PDF with leading UTF-8 BOM -> normalised to start at %PDF- */
  const ok = await readFileAsset(
    {
      _id: '507f1f77bcf86cd799439012',
      provider: 'cloudinary',
      resourceType: 'raw',
      publicId: 'factory-erp/designs/good_1234.pdf',
      secureUrl: 'https://res.cloudinary.com/demo/raw/upload/v1/factory-erp/designs/good_1234.pdf',
      originalName: 'GA_Drawing',
      mimeType: 'application/pdf',
    },
    {
      fetchImpl: async () => new Response(bomPdf, { status: 200, headers: { 'content-type': 'application/octet-stream' } }),
    },
  );
  assert.equal(ok.mimeType, 'application/pdf');
  assert.equal(ok.filename, 'GA_Drawing.pdf');
  assert.equal(ok.buffer.subarray(0, 5).toString('latin1'), '%PDF-');
});
