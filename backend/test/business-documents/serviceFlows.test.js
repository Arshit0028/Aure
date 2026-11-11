import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { BusinessDocument } from '../../src/models/businessDocument.js';
import documentStore from '../../src/services/documents/documentStore.js';
import svc from '../../src/services/documents/businessDocuments.js';

/*
 * The register's real service, run against in-memory stand-ins for the
 * collections, so every rule is exercised without a database:
 * BusinessDocument's static query methods, the SalesOrder / Lead models and
 * GridFS are replaced for this process only. Documents are still validated
 * against the real BusinessDocument schema.
 *
 *   cd backend && node --test test/business-documents/
 */

mongoose.set('bufferCommands', false); // audit/timeline writes fail fast instead of waiting for a connection

const { ObjectId } = mongoose.Types;
const S = (v) => (v instanceof ObjectId ? v.toHexString() : v && typeof v === 'object' && v._bsontype ? String(v) : v);
const get = (o, p) => p.split('.').reduce((x, k) => (x == null ? x : x[k]), o);
const eq = (a, b) => String(S(a)) === String(S(b));
function matches(doc, filter = {}) {
  return Object.entries(filter).every(([k, cond]) => {
    const v = get(doc, k);
    if (cond instanceof RegExp) return cond.test(String(v ?? ''));
    if (cond && typeof cond === 'object' && !(cond instanceof ObjectId) && !(cond instanceof Date)) {
      if ('$ne' in cond) return !eq(v, cond.$ne);
      if ('$in' in cond) return cond.$in.some((x) => eq(v, x));
      if ('$type' in cond) return v instanceof ObjectId;
      if ('$exists' in cond) return (v !== undefined) === cond.$exists;
    }
    if (cond === null) return v == null;
    return eq(v, cond);
  });
}
/* Deep copy that keeps ObjectId and Date instances, as lean() does. */
function clone(v) {
  if (v instanceof ObjectId) return new ObjectId(v.toHexString());
  if (v instanceof Date) return new Date(v);
  if (Array.isArray(v)) return v.map(clone);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)]));
  return v;
}
function q(run) {
  const p = { select: () => p, sort: () => p, limit: () => p, setOptions: () => p, lean: () => p, then: (a, b) => Promise.resolve().then(run).then(a, b), catch: (b) => Promise.resolve().then(run).catch(b) };
  return p;
}
const applyUpdate = (doc, u) => {
  for (const [k, v] of Object.entries(u.$set || {})) doc[k] = v;
  for (const k of Object.keys(u.$unset || {})) delete doc[k];
};
function fakeCollection(rows) {
  return {
    rows,
    find: (f) => q(() => rows.filter((r) => matches(r, f)).map((r) => clone(r))),
    findOne: (f) => q(() => clone(rows.find((r) => matches(r, f)) || null)),
    findById: (id) => q(() => clone(rows.find((r) => eq(r._id, id)) || null)),
    countDocuments: (f) => q(() => rows.filter((r) => matches(r, f)).length),
    exists: (f) => q(() => (rows.find((r) => matches(r, f)) ? { _id: rows.find((r) => matches(r, f))._id } : null)),
    updateOne: (f, u) => q(() => { const d = rows.find((r) => matches(r, f)); if (d) applyUpdate(d, u); return { modifiedCount: d ? 1 : 0 }; }),
    findOneAndUpdate: (f, u) => q(() => { const d = rows.find((r) => matches(r, f)); if (!d) return null; applyUpdate(d, u); return clone(d); }),
    collection: { updateOne: async (f, u) => { const d = rows.find((r) => matches(r, f)); if (d) applyUpdate(d, u); return { modifiedCount: d ? 1 : 0 }; } },
  };
}

/* ---- world ---------------------------------------------------------- */
let docs; let orders; let leads; let stored; let world;
const PLANT = new ObjectId(); const CUSTOMER = new ObjectId(); const OTHER_CUSTOMER = new ObjectId();
const actor = { _id: new ObjectId(), name: 'Vikas' };
const pdf = (tag) => Buffer.from(`%PDF-1.7\n% ${tag}\n%%EOF\n`);

beforeEach(() => {
  docs = []; stored = [];
  const lead = { _id: new ObjectId(), number: 'LD/2026/00007', customer: CUSTOMER, plant: PLANT };
  const draft = { _id: new ObjectId(), number: 'SO/2026/00013', customer: CUSTOMER, plant: PLANT, lead: lead._id, status: 'DRAFT', invoiceStatus: 'NOT_INVOICED' };
  const confirmed = { _id: new ObjectId(), number: 'SO/2026/00011', customer: CUSTOMER, plant: PLANT, status: 'CONFIRMED', confirmedAt: new Date(), invoiceStatus: 'NOT_INVOICED', customerPoNumber: 'PO-11', customerPoDate: new Date('2026-09-20T00:00:00Z') };
  const invoiced = { _id: new ObjectId(), number: 'SO/2026/00009', customer: CUSTOMER, plant: PLANT, status: 'IN_PRODUCTION', confirmedAt: new Date(), invoiceStatus: 'INVOICED', customerPoNumber: 'PO-9', customerPoDate: new Date('2026-09-01T00:00:00Z') };
  const cancelled = { _id: new ObjectId(), number: 'SO/2026/00010', customer: CUSTOMER, plant: PLANT, status: 'CANCELLED', customerPoNumber: 'PO-77' };
  const otherCustomer = { _id: new ObjectId(), number: 'SO/2026/00012', customer: OTHER_CUSTOMER, plant: PLANT, status: 'DRAFT', customerPoNumber: 'PO-55' };
  orders = [draft, confirmed, invoiced, cancelled, otherCustomer];
  leads = [lead];
  world = { lead, draft, confirmed, invoiced, cancelled };

  mongoose.models.SalesOrder = fakeCollection(orders);
  mongoose.models.Lead = fakeCollection(leads);
  const bd = fakeCollection(docs);
  for (const m of ['find', 'findOne', 'findById', 'countDocuments', 'exists', 'updateOne', 'findOneAndUpdate']) BusinessDocument[m] = bd[m];
  BusinessDocument.create = async (obj) => {
    const d = new BusinessDocument(obj);
    await d.validate(); // the real schema: enums, required fields, referenceKey
    docs.push(d.toObject());
    return d;
  };
  documentStore.putFile = async ({ buffer, fileName }) => {
    const id = new ObjectId();
    stored.push({ id, fileName });
    return { id, size: buffer.length, sha256: crypto.createHash('sha256').update(buffer).digest('hex') };
  };
  documentStore.removeOrphan = async (id) => { stored = stored.filter((s) => !eq(s.id, id)); };
});

const upload = (order, fields, buf = pdf(Math.random()), name = 'PO scan.pdf') => svc.uploadDocument({
  entityType: 'SalesOrder', entityId: String(order._id), file: { buffer: buf, originalname: name }, fields, actor,
});
const po = (ref, date = '2026-10-01', extra = {}) => ({ docType: 'CUSTOMER_PO', reference: ref, documentDate: date, ...extra });

test('a PO on a new order is stored, versioned 1, and fills the order header', async () => {
  const { document, warnings } = await upload(world.draft, po('PO/4500-123'));
  assert.deepEqual(warnings, []);
  assert.equal(document.status, 'ACTIVE');
  assert.equal(document.version, 1);
  assert.equal(document.file.name, 'PO scan.pdf');
  assert.equal(document.headerSync.action, 'FILLED');
  assert.match(document.url, /^\/api\/business-documents\/SalesOrder\/[a-f0-9]{24}\/[a-f0-9]{24}\/file$/);
  const header = orders.find((o) => o.number === 'SO/2026/00013');
  assert.equal(header.customerPoNumber, 'PO/4500-123');
  assert.equal(docs[0].referenceKey, 'PO4500123');
  assert.equal(String(docs[0].plant), String(PLANT), 'plant copied from the order');

  const status = await svc.commitmentStatus({ entityId: String(world.draft._id) });
  assert.equal(status.hasCommitment, true);
  assert.equal(status.headerMatchesPo, true);
});

test('refusals happen before anything is stored', async () => {
  await assert.rejects(upload(world.draft, po('PO-1'), Buffer.from('<html><script>x</script>')), { code: 'ACTIVE_CONTENT' });
  await assert.rejects(upload(world.draft, { docType: 'CUSTOMER_PO', documentDate: '2026-10-01' }), { code: 'REFERENCE_REQUIRED' });
  await assert.rejects(upload(world.cancelled, { docType: 'OTHER' }), { code: 'RECORD_CLOSED' });
  await assert.rejects(upload(world.draft, { docType: 'ENQUIRYX' }), { code: 'DOC_TYPE' });
  await assert.rejects(svc.uploadDocument({ entityType: 'SalesOrder', entityId: String(new ObjectId()), file: { buffer: pdf(1) }, fields: po('X'), actor }), { status: 404 });
  assert.equal(stored.length, 0);
  assert.equal(docs.length, 0);
});

test('the same file twice on one record is refused', async () => {
  const buf = pdf('same');
  await upload(world.draft, { docType: 'DRAWING' }, buf);
  await assert.rejects(upload(world.draft, { docType: 'GTP' }, buf), { code: 'DUPLICATE_FILE' });
});

test('a PO number already on another live order of the customer needs an acknowledged reason', async () => {
  await assert.rejects(upload(world.draft, po('po 11')), (e) => e.code === 'DUPLICATE_CUSTOMER_PO' && e.details.orders.includes('SO/2026/00011'));
  await assert.rejects(upload(world.draft, po('PO-11', '2026-09-20', { acknowledgeDuplicate: 'true' })), { code: 'DUPLICATE_REASON' });
  const { document } = await upload(world.draft, po('PO-11', '2026-09-20', { acknowledgeDuplicate: 'true', duplicateReason: 'Blanket PO for two transformers' }));
  assert.deepEqual(document.duplicateAck.orders, ['SO/2026/00011']);
  /* cancelled orders and other customers do not count */
  assert.ok(await upload(world.confirmed, po('PO-77', '2026-09-20', { syncHeader: 'true' })));
  assert.equal(stored.length, 2);
});

test('a PO that disagrees with the order header needs confirmation; an invoiced order never changes', async () => {
  await assert.rejects(upload(world.confirmed, po('PO-12', '2026-09-20')), (e) => e.code === 'PO_MISMATCH' && e.details.header.number === 'PO-11');
  assert.equal(stored.length, 0);
  const { document } = await upload(world.confirmed, po('PO-12', '2026-09-20', { syncHeader: 'true' }));
  assert.equal(document.headerSync.action, 'REPLACED');
  assert.equal(document.headerSync.previousNumber, 'PO-11');
  assert.equal(orders.find((o) => o.number === 'SO/2026/00011').customerPoNumber, 'PO-12');

  await assert.rejects(upload(world.invoiced, po('PO-10', '2026-09-01', { syncHeader: 'true' })), { code: 'PO_MISMATCH_INVOICED' });
  const same = await upload(world.invoiced, po('po-9', '2026-09-01'));
  assert.equal(same.document.headerSync.action, 'MATCHED');
});

test('a corrected PO supersedes the old one, which stays on record; the header follows', async () => {
  const v1 = (await upload(world.draft, po('PO-100'))).document;
  const v2 = (await upload(world.draft, po('PO-101', '2026-10-02', { supersedes: String(v1._id) }))).document;
  assert.equal(v2.version, 2);
  const old = docs.find((d) => eq(d._id, v1._id));
  assert.equal(old.status, 'SUPERSEDED');
  assert.equal(String(old.supersededBy), String(v2._id));
  assert.equal(orders.find((o) => o.number === 'SO/2026/00013').customerPoNumber, 'PO-101', 'header followed the replacement');
  await assert.rejects(upload(world.draft, po('PO-102', '2026-10-02', { supersedes: String(v1._id) })), { code: 'NOT_ACTIVE' });
  await assert.rejects(upload(world.draft, { docType: 'DRAWING', supersedes: String(v2._id) }), { code: 'SUPERSEDE_TYPE' });
  const list = await svc.listDocuments({ entityType: 'SalesOrder', entityId: String(world.draft._id) });
  assert.equal(list.length, 2);
});

test('void: reason required; the only PO of a confirmed order cannot be voided', async () => {
  const draftPo = (await upload(world.draft, po('PO-200'))).document;
  await assert.rejects(svc.voidDocument({ entityType: 'SalesOrder', entityId: String(world.draft._id), docId: String(draftPo._id), reason: 'no', actor }), { code: 'REASON_REQUIRED' });
  const voided = await svc.voidDocument({ entityType: 'SalesOrder', entityId: String(world.draft._id), docId: String(draftPo._id), reason: 'Wrong customer file', actor });
  assert.equal(voided.status, 'VOIDED');
  assert.equal(voided.voidedByName, 'Vikas');
  await assert.rejects(svc.voidDocument({ entityType: 'SalesOrder', entityId: String(world.draft._id), docId: String(draftPo._id), reason: 'again please', actor }), { code: 'NOT_ACTIVE' });

  const conf = (await upload(world.confirmed, po('PO-11', '2026-09-20'))).document;
  await assert.rejects(svc.voidDocument({ entityType: 'SalesOrder', entityId: String(world.confirmed._id), docId: String(conf._id), reason: 'Customer re-issued', actor }), { code: 'LAST_COMMITMENT' });
  await upload(world.confirmed, { docType: 'LOI', documentDate: '2026-09-15' });
  const ok = await svc.voidDocument({ entityType: 'SalesOrder', entityId: String(world.confirmed._id), docId: String(conf._id), reason: 'Customer re-issued', actor });
  assert.equal(ok.status, 'VOIDED', 'allowed once an LOI covers the order');
});

test('only title and notes can be edited after upload', async () => {
  const d = (await upload(world.draft, { docType: 'DRAWING', title: 'GA drawing' })).document;
  const e = await svc.updateDocument({ entityType: 'SalesOrder', entityId: String(world.draft._id), docId: String(d._id), fields: { title: 'GA drawing rev B', notes: 'From the customer’s consultant' }, actor });
  assert.equal(e.title, 'GA drawing rev B');
  await assert.rejects(svc.updateDocument({ entityType: 'SalesOrder', entityId: String(world.draft._id), docId: String(d._id), fields: { reference: 'x' }, actor }), { code: 'NOTHING_TO_CHANGE' });
});

test('lead documents can be carried onto the order without re-uploading', async () => {
  const enquiry = await svc.uploadDocument({ entityType: 'Lead', entityId: String(world.lead._id), file: { buffer: pdf('rfq'), originalname: 'RFQ.pdf' }, fields: { docType: 'ENQUIRY', reference: 'RFQ-88' }, actor });
  const leadPo = await svc.uploadDocument({ entityType: 'Lead', entityId: String(world.lead._id), file: { buffer: pdf('lead-po'), originalname: 'PO.pdf' }, fields: po('PO-300'), actor });
  let suggestions = await svc.leadSuggestions({ entityType: 'SalesOrder', entityId: String(world.draft._id) });
  assert.equal(suggestions.length, 2);

  const carried = await svc.carryForward({ entityType: 'SalesOrder', entityId: String(world.draft._id), sourceId: String(leadPo.document._id), actor });
  assert.equal(carried.document.docType, 'CUSTOMER_PO');
  assert.equal(carried.document.file.sha256, leadPo.document.file.sha256);
  assert.equal(carried.document.headerSync.action, 'FILLED', 'carried PO follows the order rules');
  assert.equal(stored.length, 2, 'no new bytes stored');
  suggestions = await svc.leadSuggestions({ entityType: 'SalesOrder', entityId: String(world.draft._id) });
  assert.deepEqual(suggestions.map((s) => s.reference), ['RFQ-88']);
  await assert.rejects(svc.carryForward({ entityType: 'SalesOrder', entityId: String(world.draft._id), sourceId: String(leadPo.document._id), actor }), { code: 'DUPLICATE_FILE' });
  assert.ok(enquiry.document);
});

test('unknown record kinds and prototype keys are refused', async () => {
  for (const t of ['Invoice', '__proto__', 'constructor', 'toString']) {
    await assert.rejects(svc.listDocuments({ entityType: t, entityId: String(new ObjectId()) }), { status: 404 });
  }
  await assert.rejects(svc.listDocuments({ entityType: 'SalesOrder', entityId: { $ne: null } }), { status: 404 });
});
