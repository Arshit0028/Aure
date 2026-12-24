import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import PDF from 'pdfkit';
import XLSX from 'xlsx';
import { z } from 'zod';
import { openDocuments } from '../../src/modules/projects/reader/document.js';
import { carry, extractPage } from '../../src/modules/projects/reader/extraction.js';
import { decimal } from '../../src/modules/projects/reader/figures.js';
import { providerClient, providerStatus } from '../../src/modules/projects/reader/provider.js';
import { buildReport, workbookSheets } from '../../src/modules/projects/reader/report.js';
import { readTender } from '../../src/modules/projects/reader/run.js';
import readerRoutes from '../../src/modules/projects/reader/routes.js';
import { assistTender } from '../../src/modules/projects/tenderAssistant.js';
import { combineTender } from '../../src/modules/projects/tenderPackage.js';
import { prepareTender } from '../../src/modules/projects/tenderTables.js';
import { reviewScans } from '../../src/modules/projects/groqReview.js';
import { inspectPackageWithGroqVision } from '../../src/modules/projects/groqVisionImport.js';
import { encodeWorkbook } from '../../src/modules/projects/workbook.js';
import { errorHandler } from '../../src/middleware/error.js';

async function makePdf(paint) {
  const doc = new PDF({ autoFirstPage: false });
  paint(doc);
  doc.end();
  const chunks = [];
  for await (const chunk of doc) chunks.push(chunk);
  return Buffer.concat(chunks);
}

const line = (page, n, text) => ({ page, line: n, text, bbox: [0, n * 0.05, 1, n * 0.05 + 0.03] });
const field = (name, quote, first, last = first) => ({ name, quote, first, last });
const record = (kind, fields, continuationOf = '') => ({ kind, fields, continuationOf });

test('decimal handles /- and only suffixes with Indian grouping', () => {
  assert.equal(decimal('Rs. 1,25,000.00/- only'), '125000');
  assert.equal(decimal('INR 2,50,000/-'), '250000');
  assert.equal(decimal('₹ 50,000 only'), '50000');
});

test('providerStatus and providerClient send expected model params and honor x-ratelimit-reset headers', async () => {
  assert.deepEqual(providerStatus({ GROQ_API_KEY: '  gsk_x  ' }), { groq: true, openai: false });
  assert.deepEqual(providerStatus({ OPENAI_API_KEY: 'sk_x', GROQ_API_KEY: '' }), { groq: false, openai: true });

  const calls = [], delays = [];
  const client = providerClient('groq', {
    keys: { GROQ_API_KEY: 'fixture-groq' },
    sleep: async ms => delays.push(ms),
    request: async (_, options) => {
      const body = JSON.parse(options.body);
      calls.push(body);
      if (calls.length === 1) {
        return new Response(null, { status: 429, headers: { 'x-ratelimit-reset-tokens': '2.4s' } });
      }
      if (body.messages[0].content instanceof Array) {
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ complete: true, rows: [{ text: 'Award Rs. 5,00,000/-', bbox: [10, 10, 300, 40] }] }) } }]
        });
      }
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ ok: true }) } }] });
    }
  });

  const scanned = await client.scan(Buffer.from('jpeg'), 1);
  assert.equal(scanned[0].text, 'Award Rs. 5,00,000/-');
  assert.equal(delays[0], 2400);
  assert.equal(calls[1].reasoning_effort, 'none');
  assert.equal(calls[1].reasoning_format, 'hidden');

  await client.extract('Extract', '[P1-L1] Test', z.strictObject({ ok: z.boolean() }));
  assert.equal(calls[2].reasoning_effort, 'low');

  // Verify 400 json_validate_failed retries gracefully once in json_object mode
  const fallbackModes = [];
  const fbClient = providerClient('groq', {
    keys: { GROQ_API_KEY: 'fixture-groq' },
    request: async (_, options) => {
      const body = JSON.parse(options.body);
      fallbackModes.push(body.response_format.type);
      if (fallbackModes.length === 1) {
        return new Response(JSON.stringify({ error: { code: 'json_validate_failed', message: 'grammar glitch' } }), { status: 400 });
      }
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ ok: true }) } }] });
    }
  });
  const fbRes = await fbClient.extract('Extract', '[P1-L1] Test', z.strictObject({ ok: z.boolean() }));
  assert.deepEqual(fbRes, { ok: true });
  assert.deepEqual(fallbackModes, ['json_schema', 'json_object']);
});

test('extractPage filters bare line-ID section hallucinations, empty quotes, bracketed IDs, and routes summary/date fields', async () => {
  const pageLines = [
    line(1, 7, 'Award Date: 15/08/2026'),
    line(1, 8, '101 Excavation work M3 10 50 500')
  ];
  const records = await extractPage(pageLines, [], {
    extract: async () => ({
      complete: true,
      records: [
        record('summary', [
          field('awardDate', '15/08/2026', '[P1-L7]', '[P1-L7]'),
          field('tenderNumber', '', 'P1-L7', 'P1-L7')
        ]),
        record('boq', [
          field('itemNumber', '101', '[P1-L8]', '[P1-L8]'),
          field('description', 'Excavation work', 'P1-L8'),
          field('section', 'P1-L8', 'P1-L8')
        ]),
        record('boq', [field('section', 'P1-L8', 'P1-L8')])
      ]
    })
  });
  assert.equal(records.length, 2);
  assert.equal(records[0].kind, 'dates');
  assert.equal(records[0].fields[0].first, 'P1-L7');
  assert.equal(records[0].fields[0].outside, false);
  assert.equal(records[1].fields[0].first, 'P1-L8');
  assert.equal(records[1].fields.some(f => f.name === 'section'), false);
});

test('openDocuments, readTender and buildReport handle multi-PDF packages, context resets, award prices and annexures', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'multi-pdf-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const doc1Path = join(dir, 'Award-Letter.pdf');
  const doc2Path = join(dir, 'Annexure-I-Schedule.pdf');
  await writeFile(doc1Path, await makePdf(d => {
    d.addPage().text('LETTER OF AWARD No. LOA/2026/09');
    d.text('Contract Price: Rs. 500.00 (excluding GST)');
    d.text('Encloses Annexure I and Annexure II for execution');
  }));
  await writeFile(doc2Path, await makePdf(d => {
    d.addPage().text('ANNEXURE - I').text('01 Supply cable NOS 5 100 500');
    d.addPage().text('02 Extra work');
  }));

  const pkg = await openDocuments([
    { name: 'Award-Letter.pdf', path: doc1Path },
    { name: 'Annexure-I-Schedule.pdf', path: doc2Path }
  ]);
  t.after(() => pkg.close());

  assert.equal(pkg.total, 3);
  assert.deepEqual(pkg.documents.map(d => [d.index, d.startPage, d.endPage]), [[1, 1, 1], [2, 2, 3]]);
  assert.deepEqual(pkg.locate(2), { docIndex: 2, docName: 'Annexure-I-Schedule.pdf', localPage: 1, totalInDoc: 2, path: doc2Path });

  const page2Read = await pkg.read(2);
  assert.equal(page2Read.localPage, 1);
  assert.equal(page2Read.lines[0].page, 2);

  const contextsSeen = [];
  const storeMap = new Map();
  const res = await readTender({
    doc: pkg,
    store: { get: p => storeMap.get(p), set: (p, v) => storeMap.set(p, v) },
    progress: () => {},
    client: {
      extract: async (_, input) => {
        const [ctx, cur] = input.split('\nCURRENT\n');
        contextsSeen.push({ ctx, cur });
        if (cur.includes('[P1-L1]')) {
          return {
            complete: true,
            records: [
              record('summary', [
                field('awardNumber', 'LOA/2026/09', 'P1-L1'),
                field('awardPrice', 'Rs. 500.00', 'P1-L2')
              ]),
              record('annexure', [field('annexure', 'Annexure I', 'P1-L3')]),
              record('annexure', [field('annexure', 'Annexure II', 'P1-L3')])
            ]
          };
        }
        if (cur.includes('[P2-L2]')) {
          return {
            complete: true,
            records: [record('boq', [
              field('itemNumber', '01', 'P2-L2'),
              field('description', 'Supply cable', 'P2-L2'),
              field('unit', 'NOS', 'P2-L2'),
              field('quantity', '5', 'P2-L2'),
              field('rate', '100', 'P2-L2'),
              field('amount', '500', 'P2-L2')
            ])]
          };
        }
        // Continuation across page boundary inside doc 2 is still allowed
        return { complete: true, records: [] };
      }
    }
  });

  // Boundary between doc 1 (page 1) and doc 2 (page 2) must reset context!
  assert.equal(contextsSeen[1].ctx, 'CONTEXT\n');
  assert.equal(res.documents.length, 2);
  assert.equal(res.report.total, '500');
  assert.equal(res.report.summary.find(c => c.name === 'awardPrice').normalized, '500');
  assert.deepEqual(res.report.annexures.supplied, ['I']);
  assert.deepEqual(res.report.annexures.missing, ['II']);
  assert.ok(res.report.issues.some(i => i.label.includes('Missing annexure PDF: Annexure II')));
  assert.equal(res.report.issues.some(i => i.label.includes('No comparable estimated tender value')), false);
  assert.equal(res.report.documents[1].subtotal, '500');

  const sheets = workbookSheets(res.report);
  const wb = XLSX.read(await encodeWorkbook(sheets));
  assert.deepEqual(wb.SheetNames, ['Summary', 'Works', 'BOQ', 'Dates', 'Issues']);
  assert.equal(wb.Sheets.BOQ.M1.v, 'Document');
  assert.equal(wb.Sheets.BOQ.M2.v, 'Annexure-I-Schedule.pdf');
  assert.equal(wb.Sheets.BOQ.N2.v, 1);
});

test('buildReport blocks continuation merges across document boundaries and does not treat LOA cover as supplying annexures', () => {
  const report = buildReport([
    {
      page: 1, docIndex: 1, docName: 'LOA.pdf', localPage: 1,
      lines: [line(1, 1, 'Letter of Award'), line(1, 2, 'Annexure II, III & IV'), line(1, 3, 'Item 10 Work')],
      records: [record('work', [field('work', 'Item 10 Work', 'P1-L3')])]
    },
    {
      page: 2, docIndex: 2, docName: 'Specs.pdf', localPage: 1,
      lines: [line(2, 1, 'ANNEXURE - III'), line(2, 2, 'Continued scope text')],
      records: [record('work', [field('specifications', 'Continued scope text', 'P2-L2')], 'P1-L3')]
    }
  ], [], [
    { index: 1, name: 'LOA.pdf', pages: 1, startPage: 1, endPage: 1 },
    { index: 2, name: 'Specs.pdf', pages: 1, startPage: 2, endPage: 2 }
  ]);
  assert.deepEqual(report.annexures.supplied, ['III']);
  assert.deepEqual(report.annexures.missing.sort(), ['II', 'IV']);
  assert.ok(report.issues.some(i => /Unresolved continuation/.test(i.label)));
});

test('assistTender batches large multi-PDF text, validates award totals/dates/annexures and preserves partial results', async () => {
  const bigText = n => `Page ${n} Project: Solar Substation Contract value option 2 at 18% GST Contract value: Rs. 15,00,000.00 Award date: 10/08/2026 Completion date: 10-02-2027 Annexure-${n <= 3 ? 'I' : 'II'} ` + 'details '.repeat(220);
  const parts = [
    { name: 'award.pdf', role: 'REVIEW', result: { sheets: Array.from({ length: 6 }, (_, i) => ({ name: `PDF page ${i + 1}`, page: i + 1, rawText: bigText(i + 1), rows: [] })), rows: [] } },
    { name: 'annex1.pdf', role: 'REVIEW', result: { sheets: Array.from({ length: 6 }, (_, i) => ({ name: `PDF page ${i + 1}`, page: i + 1, rawText: bigText(i + 7), rows: [] })), rows: [] } }
  ];
  let call = 0;
  const out = await assistTender(parts, {
    key: 'fake-groq',
    request: async () => {
      call++;
      if (call === 1) {
        return Response.json({
          choices: [{
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                layouts: [],
                fields: [
                  { field: 'awardTotal', page: 'S1p1', quote: '2' },
                  { field: 'awardTotal', page: 'S1p1', quote: '18' },
                  { field: 'awardTotal', page: 'S1p1', quote: 'Rs. 15,00,000.00' },
                  { field: 'awardDate', page: 'S1p1', quote: '10/08/2026' },
                  { field: 'completionDate', page: 'S1p1', quote: '10-02-2027' },
                  { field: 'annexure', page: 'S1p1', quote: 'Annexure-I' }
                ]
              })
            }
          }]
        });
      }
      if (call === 2) {
        return Response.json({
          choices: [{
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                layouts: [],
                fields: [{ field: 'annexure', page: 'S2p6', quote: 'Annexure-II' }]
              })
            }
          }]
        });
      }
      return new Response('rate limit', { status: 429 });
    }
  });
  assert.ok(call >= 2, 'Expected multiple batches across multi-page PDFs');
  assert.equal(out.status, 'complete');
  assert.equal(out.suggestions.awardTotal.normalized, '1500000');
  assert.equal(out.suggestions.awardDate.quote, '2026-08-10');
  assert.equal(out.suggestions.completionDate.quote, '2027-02-10');
  assert.deepEqual(out.annexures.map(a => a.quote), ['Annexure-I', 'Annexure-II']);
});

test('combineTender detects supplied annexure headings from non-AWARD docs and contract price phrases on AWARD docs', () => {
  const mk = (name, rawText) => {
    const sheets = [{ name: 'PDF page 1', page: 1, rawText, rows: [] }];
    const result = { ...prepareTender(sheets), sheets };
    return { name, role: name.startsWith('Award') ? 'AWARD' : 'REVIEW', result };
  };
  const d = combineTender([
    mk('Award.pdf', 'Letter of Award\nAward price Rs. 4,50,000.00\nRefer Annexure I and Annexure II'),
    mk('Technical.pdf', 'ANNEXURE - I\nScope of technical works')
  ], 'hash');
  assert.equal(d.awardTotal, '450000.00');
  assert.deepEqual(d.suppliedAnnexures, ['I']);
  assert.deepEqual(d.missingAnnexures, ['II']);
});

test('reviewScans evaluates up to 12 scanned pages per upload', async () => {
  const d = {
    sheets: Array.from({ length: 14 }, (_, i) => ({ name: 'Page ' + (i + 1), ocr: true, page: i + 1 })),
    coverage: Array.from({ length: 14 }, (_, i) => ({ name: 'Page ' + (i + 1) })),
    rows: []
  };
  await reviewScans(d, [{}], { key: 'fake', render: async () => Buffer.from('img'), read: async () => [] });
  assert.equal(d.vision.eligible, 14);
  assert.equal(d.vision.checked, 12);
  assert.match(d.vision.notes.at(-1), /twelve scanned pages/i);
});

test('reader HTTP routes expose capabilities and validate multi-PDF uploads', async t => {
  const app = express();
  app.use((req, _res, next) => {
    req.user = { _id: 'u1', permissionSet: new Set(['projects.import']) };
    req.nationalPlant = { _id: 'p1' };
    next();
  });
  app.use('/', readerRoutes);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;

  const caps = await (await fetch(base + '/capabilities')).json();
  assert.equal(typeof caps.data.groq, 'boolean');
  assert.equal(typeof caps.data.openai, 'boolean');

  const dup = new FormData();
  const sample = new Blob([Buffer.from('%PDF-1.7 sample')], { type: 'application/pdf' });
  dup.append('provider', 'groq');
  dup.append('consent', 'yes');
  dup.append('file', sample, 'a.pdf');
  dup.append('file', sample, 'b.pdf');
  const dupRes = await fetch(base + '/', { method: 'POST', body: dup });
  assert.equal(dupRes.status, 400);
  assert.match((await dupRes.json()).error.message, /twice/);
});

test('inspectPackageWithGroqVision reads scanned pages concurrently, re-verifies arithmetic mismatches, and falls back on credential error', async () => {
  const dummyPdf = { originalname: 'Annexure-IV.pdf', buffer: Buffer.from('%PDF-1.4 sample-scan') };
  let active = 0, peak = 0, auditCalls = 0;
  const openDoc = async () => ({
    total: 2,
    read: async p => ({ image: Buffer.from('page-' + p) }),
    close: () => {}
  });

  const { parts, visionReport, usedVision } = await inspectPackageWithGroqVision([dummyPdf], 'plant-1', {
    key: 'fake-groq',
    concurrency: 4,
    openDoc,
    request: async (_url, options) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 20));
      const body = JSON.parse(options.body);
      const promptText = body.messages[0].content[0].text;
      const b64 = body.messages[0].content[1].image_url.url.split(',')[1];
      const tag = Buffer.from(b64, 'base64').toString();
      active--;
      if (tag === 'page-1') {
        return Response.json({
          choices: [{
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                lines: ['Project name: Test Substation', 'Tender No. T-2026'],
                headers: ['S. No.', 'Description', 'Unit', 'Qty', 'Rate', 'Amount'],
                rows: [['1', 'Earthwork', 'CUM', '10', '20.00', '200.00']]
              })
            }
          }]
        });
      }
      if (promptText.includes('CRITICAL AUDIT')) {
        auditCalls++;
        return Response.json({
          choices: [{
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                lines: ['Sub Total 500.00'],
                headers: ['S. No.', 'Description', 'Unit', 'Qty', 'Rate', 'Amount'],
                rows: [['2', 'Cable work', 'MTR', '2', '150.00', '300.00']]
              })
            }
          }]
        });
      }
      return Response.json({
        choices: [{
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              lines: ['Sub Total 500.00'],
              headers: ['S. No.', 'Description', 'Unit', 'Qty', 'Rate', 'Amount'],
              rows: [['2', 'Cable work', 'MTR', '2', '999.00', '300.00']]
            })
          }
        }]
      });
    }
  });

  assert.equal(usedVision, true);
  assert.equal(peak, 2);
  assert.equal(auditCalls, 1);
  assert.equal(visionReport.checked, 2);
  assert.equal(parts[0].result.rows.length, 2);
  assert.equal(parts[0].result.rows[1].rate, '150.00');
  assert.equal(parts[0].result.declaredTotal, '500.00');
  assert.ok(visionReport.notes.some(n => n.includes('re-verified cleanly')));

  let fallbackCalled = 0;
  const fb = await inspectPackageWithGroqVision([dummyPdf], 'plant-1', {
    key: 'bad-key',
    openDoc,
    request: async () => new Response('invalid', { status: 401 }),
    fallback: async () => {
      fallbackCalled++;
      return { sheets: [{ name: 'PDF page 1 (OCR)', page: 1, ocr: true, rows: [], rawText: 'Fallback' }], rows: [] };
    }
  });
  assert.equal(fallbackCalled, 1);
  assert.equal(fb.visionReport.checked, 0);
  assert.match(fb.visionReport.notes[0], /credentials/);
});

test('combineTender builds awardBreakdown across separate LOAs and prefers exact paise table totals', () => {
  const mkAward = (name, rawText) => {
    const sheets = [{ name: 'PDF page 1', page: 1, rawText, rows: [] }];
    return { name, role: 'AWARD', result: { ...prepareTender(sheets), sheets } };
  };
  const d = combineTender([
    mkAward('Award-Supply.pdf', 'Letter of Award\nAward price Rs. 1,000/-\nTotal Supply Portion 1,000.50\nRefer Annexure I'),
    mkAward('Award-Erection.pdf', 'Letter of Award\nTotal Erection Portion 2,000.25\nRefer Annexure II')
  ], 'hash');
  assert.equal(d.awardTotal, null);
  assert.deepEqual(d.awardBreakdown, {
    items: [
      { name: 'Award-Supply.pdf', amount: '1000.50' },
      { name: 'Award-Erection.pdf', amount: '2000.25' }
    ],
    combined: '3000.75'
  });
});

test('providerClient supports Groq concurrency > 1 and readTender pipelines lookahead scans cleanly', async () => {
  let active = 0, peak = 0;
  const client = providerClient('groq', {
    keys: { GROQ_API_KEY: 'fixture-groq' },
    concurrency: 4,
    request: async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 20));
      active--;
      return Response.json({
        choices: [{
          finish_reason: 'stop',
          message: { content: JSON.stringify({ complete: true, rows: [{ text: '1 Item NOS 1 10 10', bbox: [10, 10, 400, 40] }] }) }
        }]
      });
    }
  });
  await Promise.all([1, 2, 3, 4].map(p => client.scan(Buffer.from('jpg'), p)));
  assert.ok(peak >= 2, 'Expected concurrent Groq requests when concurrency=4, got peak=' + peak);

  let scanActive = 0, scanPeak = 0;
  const seenCtx = [];
  const doc = {
    total: 4,
    read: async () => ({ image: Buffer.from('jpg') })
  };
  const store = new Map();
  const res = await readTender({
    doc,
    lookahead: 4,
    store: { get: p => store.get(p), set: (p, v) => store.set(p, v) },
    progress: () => {},
    client: {
      scan: async (_, page) => {
        scanActive++;
        scanPeak = Math.max(scanPeak, scanActive);
        await new Promise(resolve => setTimeout(resolve, 20));
        scanActive--;
        return [line(page, 1, 'Item ' + page)];
      },
      extract: async (_, input) => {
        seenCtx.push(input.split('\nCURRENT\n')[0]);
        return { complete: true, records: [] };
      }
    }
  });
  assert.ok(scanPeak >= 2, 'Expected pipelined scan concurrency >= 2, got ' + scanPeak);
  assert.equal(res.processed, 4);
  assert.match(seenCtx[1], /P1-L1/);
  assert.match(seenCtx[3], /P3-L1/);
});

test('inspectPackageWithGroqVision handles fenced JSON, blank pages, 1-item subtotal promotion, and transient single-page retry', async () => {
  let p1Calls = 0;
  const dummyPdf = { originalname: 'scanned-mixed.pdf', buffer: Buffer.from('%PDF-1.4 scan-mix') };
  const res = await inspectPackageWithGroqVision([dummyPdf], 'plant-1', {
    key: 'fake-groq',
    openDoc: async () => ({ total: 2, read: async p => ({ image: Buffer.from('pg-' + p) }), close: () => {} }),
    request: async (_u, opts) => {
      const tag = Buffer.from(JSON.parse(opts.body).messages[0].content[1].image_url.url.split(',')[1], 'base64').toString();
      if (tag === 'pg-1') {
        p1Calls++;
        if (p1Calls === 1) return Response.json({ choices: [{ finish_reason: 'length', message: { content: 'truncated' } }] });
        return Response.json({
          choices: [{
            finish_reason: 'stop',
            message: {
              content: '```json\n' + JSON.stringify({
                lines: ['Taxable Value: Rs. 200.00/-'],
                headers: ['Sl.No.', 'Description', 'Unit', 'Qty', 'Rate', 'Amount'],
                rows: [['1', 'Switch', 'NOS', '2', '100.00', '200.00']]
              }) + '\n```'
            }
          }]
        });
      }
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ lines: [], headers: [], rows: [] }) } }] });
    }
  });
  assert.equal(res.usedVision, true);
  assert.equal(p1Calls, 2);
  assert.equal(res.parts[0].result.rows.length, 1);
  assert.equal(res.parts[0].result.declaredTotal, '200.00');
  assert.equal(res.parts[0].result.coverage.length, 2);
  assert.equal(res.parts[0].result.coverage[1].tableDetected, false);
});

test('production visionPdfCache preserves 64-hex sourceHash across default path, serializes fallbacks, and extractPdfLocal queues concurrent reads', async () => {
  const { extractPdfLocal } = await import('../../src/modules/projects/pdfLocal.js');
  const makeDigitalBoq = (tag, price) => makePdf(d => {
    const xs = [35, 95, 290, 350, 420, 500];
    d.addPage({ size: 'A4' }).fontSize(9);
    ['Sl.No.', 'Description', 'Unit', 'Qty', 'Rate', 'Amount'].forEach((t, j) => d.text(t, xs[j], 50, { lineBreak: false }));
    ['1', 'Equipment ' + tag, 'NOS', '2', price, String(Number(price) * 2) + '.00'].forEach((v, j) => d.text(v, xs[j], 75, { lineBreak: false }));
    d.text('Sub Total', xs[1], 105, { lineBreak: false });
    d.text(String(Number(price) * 2) + '.00', xs[5], 105, { lineBreak: false });
  });
  const pdfA = { originalname: 'wo-a.pdf', buffer: await makeDigitalBoq('A', '100.00') };
  const pdfB = { originalname: 'wo-b.pdf', buffer: await makeDigitalBoq('B', '250.00') };

  // Exercise the exact default production visionPdfCache path (no injected mocks)
  const prevKey = process.env.GROQ_API_KEY;
  process.env.GROQ_API_KEY = 'fixture-default-key';
  try {
    const first = await inspectPackageWithGroqVision([pdfA, pdfB], 'plant-cache-test');
    assert.equal(first.usedVision, true);
    assert.equal(first.parts.length, 2);
    assert.ok(first.visionReport.notes.some(n => n.includes('selectable text')));
    assert.ok(!first.visionReport.notes.some(n => /fell back/i.test(n)));
    for (const part of first.parts) {
      assert.match(part.result.sourceHash, /^[a-f\d]{64}$/);
      assert.equal(part.result.rows.length, 1);
    }
    // Second run hits visionPdfCache cleanly and keeps pure 64-hex sourceHash
    const cached = await inspectPackageWithGroqVision([pdfA], 'plant-cache-test');
    assert.match(cached.parts[0].result.sourceHash, /^[a-f\d]{64}$/);
    assert.equal(cached.parts[0].result.rows.length, 1);
  } finally {
    if (prevKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = prevKey;
  }

  // Fallback path must serialize across multiple PDFs (peak === 1)
  let fbActive = 0, fbPeak = 0;
  const fbRes = await inspectPackageWithGroqVision(
    [{ originalname: 's1.pdf', buffer: Buffer.from('%PDF-1.4 f1') }, { originalname: 's2.pdf', buffer: Buffer.from('%PDF-1.4 f2') }],
    'plant-fb-test',
    {
      key: 'bad-key',
      openDoc: async () => ({ total: 1, read: async () => ({ image: Buffer.from('img') }), close: () => {} }),
      request: async () => new Response('unauthorized', { status: 401 }),
      fallback: async (file) => {
        fbActive++;
        fbPeak = Math.max(fbPeak, fbActive);
        await new Promise(r => setTimeout(r, 25));
        fbActive--;
        return { sheets: [{ name: 'PDF page 1', page: 1, ocr: true, rows: [], rawText: file.originalname }], rows: [] };
      }
    }
  );
  assert.equal(fbPeak, 1);
  assert.equal(fbRes.parts.length, 2);

  // Concurrent extractPdfLocal calls queue cleanly instead of failing with busy
  const concurrent = await Promise.all([extractPdfLocal(pdfA.buffer), extractPdfLocal(pdfB.buffer)]);
  assert.ok(concurrent.every(r => !r.busy && r.sheets?.length === 1));
});

