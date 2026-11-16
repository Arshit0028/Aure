import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import express from 'express';
import { createBusinessDocumentsRouter } from '../../src/modules/businessDocuments/routes.js';
import { createPoGate } from '../../src/modules/businessDocuments/poGate.js';
import {
  ENTITIES, validateFields, decideHeaderSync, isCommitted, httpError,
} from '../../src/services/documents/businessDocuments.js';
import { touchedPaths, assertMutable, normaliseReference } from '../../src/models/businessDocument.js';

/* ------------------------------------------------------------------ policy */

const today = new Date('2026-10-06T10:00:00Z');
const so = ENTITIES.SalesOrder;

test('validateFields: PO needs number and date; no future dates; strict formats', () => {
  assert.throws(() => validateFields(so, { docType: 'CUSTOMER_PO', documentDate: '2026-10-01' }, { today }), { code: 'REFERENCE_REQUIRED' });
  assert.throws(() => validateFields(so, { docType: 'CUSTOMER_PO', reference: '4500123' }, { today }), { code: 'DATE_REQUIRED' });
  assert.throws(() => validateFields(so, { docType: 'CUSTOMER_PO', reference: 'x', documentDate: '2026-12-01' }, { today }), { code: 'DATE_FUTURE' });
  assert.throws(() => validateFields(so, { docType: 'CUSTOMER_PO', reference: 'x', documentDate: '2026-02-30' }, { today }), { code: 'DATE_INVALID' });
  assert.throws(() => validateFields(so, { docType: 'ENQUIRY_X' }, { today }), { code: 'DOC_TYPE' });
  assert.throws(() => validateFields(ENTITIES.Lead, { docType: 'PO_AMENDMENT' }, { today }), { code: 'DOC_TYPE' }, 'amendments belong to orders');
  assert.throws(() => validateFields(so, { docType: 'OTHER', amount: '-5' }, { today }), { code: 'AMOUNT_INVALID' });
  assert.throws(() => validateFields(so, { docType: 'OTHER', supersedes: { $ne: null } }, { today }), { code: 'SUPERSEDES_INVALID' });

  const ok = validateFields(so, { docType: 'customer_po', reference: ' PO/4500\u202E123 ', documentDate: '2026-10-01', amount: '1,25,000.50', acknowledgeDuplicate: 'true' }, { today });
  assert.equal(ok.docType, 'CUSTOMER_PO');
  assert.equal(ok.reference, 'PO/4500 123', 'bidi control removed, spaces tidied');
  assert.equal(ok.amount, 125000.5);
  assert.equal(ok.title, 'Customer purchase order PO/4500 123');
  assert.equal(ok.acknowledgeDuplicate, true);
  assert.equal(normaliseReference('po-4500/123'), 'PO4500123');
});

test('decideHeaderSync: fill, match, refuse mismatch, follow a replaced PO, never touch an invoiced order', () => {
  const input = { reference: 'PO-123', documentDate: new Date('2026-10-01T00:00:00Z') };
  assert.equal(decideHeaderSync({ order: { number: 'SO/1' }, input }).action, 'FILLED');
  assert.equal(decideHeaderSync({ order: { number: 'SO/1', customerPoNumber: 'po 123', customerPoDate: '2026-10-01' }, input }).action, 'MATCHED');
  assert.equal(decideHeaderSync({ order: { number: 'SO/1', customerPoNumber: 'PO123' }, input }).action, 'FILLED', 'date filled in');
  assert.throws(() => decideHeaderSync({ order: { number: 'SO/1', customerPoNumber: 'PO-999', customerPoDate: '2026-10-01' }, input }), { code: 'PO_MISMATCH' });
  assert.throws(() => decideHeaderSync({ order: { number: 'SO/1', customerPoNumber: 'PO-123', customerPoDate: '2026-09-01' }, input }), { code: 'PO_MISMATCH' }, 'date differs');
  assert.equal(decideHeaderSync({ order: { number: 'SO/1', customerPoNumber: 'PO-999' }, input: { ...input, syncHeader: true } }).action, 'REPLACED');
  assert.equal(decideHeaderSync({ order: { number: 'SO/1', customerPoNumber: 'PO-999' }, input, superseded: { reference: 'PO 999' } }).action, 'REPLACED');
  assert.throws(() => decideHeaderSync({ order: { number: 'SO/1', customerPoNumber: 'PO-999', invoiceStatus: 'INVOICED' }, input: { ...input, syncHeader: true } }), { code: 'PO_MISMATCH_INVOICED' });
});

test('isCommitted', () => {
  assert.equal(isCommitted({ status: 'DRAFT' }), false);
  assert.equal(isCommitted({ status: 'DRAFT', confirmedAt: new Date() }), true);
  assert.equal(isCommitted({ status: 'IN_PRODUCTION' }), true);
  assert.equal(isCommitted({ status: 'DRAFT', invoiceStatus: 'PARTIALLY_INVOICED' }), true);
});

test('write-once: updates touching recorded fields are refused', () => {
  assert.deepEqual(touchedPaths({ $set: { title: 'x', 'file.id': 1 }, notes: 'y' }).sort(), ['file', 'notes', 'title']);
  assert.doesNotThrow(() => assertMutable({ $set: { title: 'x', notes: 'y', status: 'VOIDED' } }));
  assert.throws(() => assertMutable({ $set: { reference: 'other' } }), { code: 'DOCUMENT_IMMUTABLE' });
  assert.throws(() => assertMutable({ $unset: { 'file.sha256': 1 } }), { code: 'DOCUMENT_IMMUTABLE' });
});

/* --------------------------------------------------------------- PO gate */

const runGate = async (gate, id = 'a'.repeat(24)) => {
  const out = { next: false, status: null, body: null };
  const res = { status(s) { out.status = s; return this; }, json(b) { out.body = b; return this; } };
  await gate({ params: { id } }, res, () => { out.next = true; });
  return out;
};

test('PO gate: holds orders without a PO, mismatched headers; passes confirmed, unknown and gated-off', async () => {
  const svc = (status) => ({ commitmentStatus: async () => (status instanceof Error ? Promise.reject(status) : status) });
  const base = { orderNumber: 'SO/2026/00013', confirmed: false, header: { number: 'PO-1' }, documents: [] };

  let r = await runGate(createPoGate({ service: svc({ ...base, hasCommitment: false }), policy: () => 'require' }));
  assert.equal(r.status, 409); assert.equal(r.body.error.code, 'CUSTOMER_PO_REQUIRED'); assert.equal(r.next, false);

  r = await runGate(createPoGate({ service: svc({ ...base, hasCommitment: true, headerMatchesPo: false, documents: [{ docType: 'CUSTOMER_PO', reference: 'PO-2' }] }), policy: () => 'require' }));
  assert.equal(r.body.error.code, 'PO_HEADER_MISMATCH');

  for (const s of [{ ...base, hasCommitment: true, headerMatchesPo: true }, { ...base, confirmed: true, hasCommitment: false }, httpError(404, 'nf')]) {
    r = await runGate(createPoGate({ service: svc(s), policy: () => 'require' }));
    assert.equal(r.next, true);
  }
  r = await runGate(createPoGate({ service: svc(new Error('db down')), policy: () => 'require' }));
  assert.equal(r.status, 503, 'fails closed on unexpected errors');
  r = await runGate(createPoGate({ service: svc({ ...base, hasCommitment: false }), policy: () => 'off' }));
  assert.equal(r.next, true);
  r = await runGate(createPoGate({ service: svc({ ...base, hasCommitment: false }), policy: () => 'require' }), 'not-an-id');
  assert.equal(r.next, true, 'malformed ids are left to the real handler');
});

/* ---------------------------------------------------------------- routes */

function harness({ max = 50 } = {}) {
  const calls = [];
  const service = {
    ENTITIES,
    maxBytes: () => 64 * 1024,
    listDocuments: async (a) => { calls.push(['list', a]); return [{ _id: 'd1' }]; },
    commitmentStatus: async () => ({ hasCommitment: false }),
    leadSuggestions: async () => [],
    uploadDocument: async (a) => { calls.push(['upload', a]); return { document: { _id: 'new' }, warnings: [] }; },
    updateDocument: async (a) => { calls.push(['update', a]); return { _id: a.docId }; },
    voidDocument: async (a) => { calls.push(['void', a]); return { _id: a.docId, status: 'VOIDED' }; },
    carryForward: async () => { throw httpError(409, 'PO X already on SO/1', 'DUPLICATE_CUSTOMER_PO', { orders: ['SO/1'] }); },
    openDocumentFile: async () => ({
      name: 'खरीद PO.pdf', mimeType: 'application/pdf', size: 5, sha256: 'ab'.repeat(32), inlineAllowed: true,
      stream: () => Readable.from([Buffer.from('%PDF-')]),
    }),
  };
  const authenticate = (req, res, next) => { req.user = { _id: req.get('x-user') || 'u1', perms: (req.get('x-perms') || '').split(',') }; next(); };
  const requirePermission = (...perms) => (req, res, next) => (perms.some((p) => req.user.perms.includes(p))
    ? next() : next(Object.assign(new Error('Forbidden'), { status: 403, code: 'FORBIDDEN' })));
  const app = express();
  app.use('/api/business-documents', createBusinessDocumentsRouter({ authenticate, requirePermission, service, uploadLimit: { windowMs: 60_000, max } }));
  return new Promise((resolve) => {
    const server = app.listen(0, () => resolve({ server, calls, url: `http://127.0.0.1:${server.address().port}/api/business-documents` }));
  });
}
const ID = 'b'.repeat(24);
const form = (bytes, fields = {}) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  if (bytes) fd.append('file', new Blob([bytes]), 'po.pdf');
  return fd;
};

test('routes: entity and permission checks', async () => {
  const h = await harness();
  try {
    let r = await fetch(`${h.url}/Invoice/${ID}`, { headers: { 'x-perms': 'sales.read' } });
    assert.equal(r.status, 404);
    r = await fetch(`${h.url}/__proto__/${ID}`, { headers: { 'x-perms': 'sales.read' } });
    assert.equal(r.status, 404);
    r = await fetch(`${h.url}/Lead/${ID}`, { headers: { 'x-perms': 'accounts.read' } });
    assert.equal(r.status, 403, 'accounts may read order documents, not lead documents');
    r = await fetch(`${h.url}/SalesOrder/${ID}`, { headers: { 'x-perms': 'accounts.read' } });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.error, null);
    assert.ok(body.data.docTypes.some((t) => t.key === 'CUSTOMER_PO'));
    assert.equal(body.data.limits.maxMb, 0.0625);
    r = await fetch(`${h.url}/SalesOrder/${ID}/d1/void`, { method: 'POST', headers: { 'x-perms': 'sales.update', 'content-type': 'application/json' }, body: '{"reason":"wrong file"}' });
    assert.equal(r.status, 403, 'voiding needs approve/delete');
    r = await fetch(`${h.url}/SalesOrder/${ID}/d1/void`, { method: 'POST', headers: { 'x-perms': 'sales.approve', 'content-type': 'application/json' }, body: '{"reason":"wrong file"}' });
    assert.equal(r.status, 200);
    assert.equal(h.calls.at(-1)[1].reason, 'wrong file');
  } finally { h.server.close(); }
});

test('routes: upload limits and payload', async () => {
  const h = await harness({ max: 2 });
  const headers = { 'x-perms': 'sales.update' };
  try {
    let r = await fetch(`${h.url}/SalesOrder/${ID}`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 415);
    r = await fetch(`${h.url}/SalesOrder/${ID}`, { method: 'POST', headers, body: form(Buffer.alloc(70 * 1024)) });
    assert.equal(r.status, 413);
    assert.equal((await r.json()).error.code, 'LIMIT_FILE_SIZE');
    r = await fetch(`${h.url}/SalesOrder/${ID}`, { method: 'POST', headers: { ...headers, 'x-user': 'u2' }, body: form(Buffer.from('%PDF-1.4'), { docType: 'CUSTOMER_PO', reference: 'PO-1' }) });
    assert.equal(r.status, 201);
    const call = h.calls.find((c) => c[0] === 'upload')[1];
    assert.equal(call.fields.reference, 'PO-1');
    assert.equal(call.file.buffer.toString(), '%PDF-1.4');
    assert.equal(call.actor._id, 'u2');
    r = await fetch(`${h.url}/SalesOrder/${ID}`, { method: 'POST', headers: { ...headers, 'x-user': 'u2' }, body: form(Buffer.from('x')) });
    r = await fetch(`${h.url}/SalesOrder/${ID}`, { method: 'POST', headers: { ...headers, 'x-user': 'u2' }, body: form(Buffer.from('x')) });
    assert.equal(r.status, 429, 'third upload in the window is limited');
    assert.ok(r.headers.get('retry-after'));
  } finally { h.server.close(); }
});

test('routes: file download headers', async () => {
  const h = await harness();
  try {
    let r = await fetch(`${h.url}/SalesOrder/${ID}/d1/file`, { headers: { 'x-perms': 'sales.read' } });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), '%PDF-');
    assert.match(r.headers.get('content-disposition'), /^attachment; filename=".*"; filename\*=UTF-8''/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('cache-control'), 'private, no-store');
    assert.match(r.headers.get('content-security-policy'), /sandbox/);
    r = await fetch(`${h.url}/SalesOrder/${ID}/d1/file?inline=1`, { headers: { 'x-perms': 'sales.read' } });
    assert.match(r.headers.get('content-disposition'), /^inline;/);
    r = await fetch(`${h.url}/SalesOrder/${ID}/d1/file`, { headers: { 'x-perms': 'sales.read', 'if-none-match': `"${'ab'.repeat(32)}"` } });
    assert.equal(r.status, 304);
  } finally { h.server.close(); }
});

test('routes: domain errors reach the client with code and details', async () => {
  const h = await harness();
  try {
    const r = await fetch(`${h.url}/SalesOrder/${ID}/carry-forward`, { method: 'POST', headers: { 'x-perms': 'sales.update', 'content-type': 'application/json' }, body: '{"sourceId":"x"}' });
    assert.equal(r.status, 409);
    const { error } = await r.json();
    assert.equal(error.code, 'DUPLICATE_CUSTOMER_PO');
    assert.deepEqual(error.details.orders, ['SO/1']);
  } finally { h.server.close(); }
});
