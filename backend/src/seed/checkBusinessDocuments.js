import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js: classifies models as they compile
import { connectDb } from '../config/db.js';
import '../models/index.js';
import { MODES, scopedModels } from '../tenancy/plantScope.js';
import { BusinessDocument, DOC_TYPES } from '../models/businessDocument.js';
import { inspectFile, sanitizeFileName } from '../services/documents/fileInspection.js';
import documentStore from '../services/documents/documentStore.js';

/**
 * Health check for business documents, and the one-time import of legacy
 * lead / sales-order attachments into the register.
 *
 *   node src/seed/checkBusinessDocuments.js                     report
 *   node src/seed/checkBusinessDocuments.js --import-legacy     dry run of the import
 *   node src/seed/checkBusinessDocuments.js --import-legacy --apply
 *
 * Reports: wiring in app.js, multer version, plant isolation of the register,
 * GridFS storage, counts, draft orders that the PO gate will hold, confirmed
 * orders with no PO document, order headers that disagree with their PO.
 *
 * The import copies each legacy `attachments[]` entry of Lead and SalesOrder
 * into the register (bytes re-checked by content; refused files are listed,
 * not imported). Legacy entries are left in place. Safe to repeat: entries
 * already imported are skipped.
 */

const args = process.argv.slice(2);
const IMPORT = args.includes('--import-legacy');
const APPLY = args.includes('--apply');
const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, '..');

const ok = (m) => console.log(`  ✔ ${m}`);
const warn = (m) => console.log(`  ! ${m}`);
const bad = (m) => console.log(`  ✘ ${m}`);
const ymd = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '—');
const unscoped = { skipPlantScope: true };

function checkWiring() {
  console.log('\nWiring');
  const app = fs.readFileSync(path.join(src, 'app.js'), 'utf8');
  const a = app.indexOf('installBusinessDocuments(app)');
  const b = app.indexOf('installSalesLifecycle(app)');
  if (a < 0) bad('app.js does not call installBusinessDocuments(app) — run node src/seed/patchAppBusinessDocuments.js');
  else if (b >= 0 && a < b) warn('installBusinessDocuments(app) runs before installSalesLifecycle(app); expected right after it');
  else ok('app.js mounts business documents');

  for (const [label, rel] of [['sales order confirm', 'modules/sales/v2'], ['workflow accept', 'modules/workflow']]) {
    const dir = path.join(src, rel);
    if (!fs.existsSync(dir)) { warn(`${rel}/ not found — the PO gate on "${label}" guards a route that may not exist`); continue; }
    const text = fs.readdirSync(dir).filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
    const has = label === 'sales order confirm' ? /['"]\/:id\/confirm['"]/.test(text) : /['"]\/orders\/:id\/accept['"]/.test(text);
    (has ? ok : warn)(`${label} route ${has ? 'found' : 'NOT found'} in ${rel}/ (PO gate path: ${label === 'sales order confirm' ? '/api/sales/orders/:id/confirm' : '/api/workflow/orders/:id/accept'})`);
  }

  try {
    const v = JSON.parse(fs.readFileSync(path.resolve(src, '../node_modules/multer/package.json'), 'utf8')).version;
    const [maj, min] = v.split('.').map(Number);
    (maj > 2 || (maj === 2 && min >= 4) ? ok : bad)(`multer ${v}${maj < 2 || (maj === 2 && min < 4) ? ' — upgrade: npm install multer@^2.4.0' : ''}`);
  } catch { bad('multer not installed'); }

  const legacy = path.join(src, 'modules/sales/v2/attachments.routes.js');
  if (fs.existsSync(legacy)) {
    const t = fs.readFileSync(legacy, 'utf8');
    (t.includes('/* download-owner-check */') ? ok : bad)(`legacy sales attachment download ${t.includes('/* download-owner-check */') ? 'checks the owner' : 'is open by file id — run patchLegacySalesAttachments.js'}`);
  }
}

async function checkStorage() {
  console.log('\nStorage and isolation');
  const mode = MODES.get('BusinessDocument');
  (mode === 'plant' ? ok : bad)(`BusinessDocument plant isolation: ${mode || 'NOT classified (compiled before tenancy/plantScope.js?)'}`);
  const { missed } = scopedModels();
  if (missed.length) warn(`models compiled before the plant plugin: ${missed.join(', ')}`);
  const files = await mongoose.connection.db.collection(`${documentStore.BUCKET_NAME}.files`).estimatedDocumentCount();
  ok(`GridFS bucket "${documentStore.BUCKET_NAME}" reachable — ${files} file(s)`);
  const noPlant = await BusinessDocument.countDocuments({ $or: [{ plant: null }, { plant: { $exists: false } }] }).setOptions(unscoped);
  (noPlant ? warn : ok)(`${noPlant} document(s) without a plant${noPlant ? ' — restricted users cannot see them' : ''}`);
}

async function checkOrders() {
  console.log('\nRegister');
  const rows = await BusinessDocument.aggregate([{ $group: { _id: { e: '$entityType', t: '$docType', s: '$status' }, n: { $sum: 1 } } }]).option(unscoped);
  if (!rows.length) ok('no documents yet');
  for (const r of rows.sort((x, y) => `${x._id.e}${x._id.t}`.localeCompare(`${y._id.e}${y._id.t}`))) {
    console.log(`    ${r._id.e.padEnd(11)} ${(DOC_TYPES[r._id.t] || r._id.t).padEnd(34)} ${r._id.s.padEnd(11)} ${r.n}`);
  }

  const SO = mongoose.models.SalesOrder;
  if (!SO) { warn('SalesOrder model not loaded'); return; }
  const committed = new Set((await BusinessDocument.distinct('entityId', { entityType: 'SalesOrder', status: 'ACTIVE', docType: { $in: ['CUSTOMER_PO', 'LOI'] } }).setOptions(unscoped)).map(String));
  const orders = await SO.find({ status: { $ne: 'CANCELLED' } }).select('number status confirmedAt customerPoNumber customerPoDate').setOptions(unscoped).lean();

  const held = orders.filter((o) => !o.confirmedAt && !committed.has(String(o._id)));
  const missing = orders.filter((o) => o.confirmedAt && !committed.has(String(o._id)));
  console.log('\nSales orders');
  (held.length ? warn : ok)(`${held.length} unconfirmed order(s) need a PO or LOI before they can be confirmed${held.length ? `: ${held.slice(0, 15).map((o) => o.number).join(', ')}${held.length > 15 ? ' …' : ''}` : ''}`);
  (missing.length ? warn : ok)(`${missing.length} confirmed order(s) have no PO document on file${missing.length ? ` (historical — attach when available): ${missing.slice(0, 15).map((o) => `${o.number}${o.customerPoNumber ? ` [PO ${o.customerPoNumber}]` : ''}`).join(', ')}${missing.length > 15 ? ' …' : ''}` : ''}`);

  const pos = await BusinessDocument.find({ entityType: 'SalesOrder', docType: 'CUSTOMER_PO', status: 'ACTIVE' }).select('entityId reference referenceKey documentDate entityNumber').setOptions(unscoped).lean();
  const byId = new Map(orders.map((o) => [String(o._id), o]));
  const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const mismatched = pos.filter((d) => { const o = byId.get(String(d.entityId)); return o && norm(o.customerPoNumber) !== d.referenceKey; });
  (mismatched.length ? bad : ok)(`${mismatched.length} order header(s) disagree with the attached PO${mismatched.length ? `: ${mismatched.map((d) => `${d.entityNumber} (header ${byId.get(String(d.entityId))?.customerPoNumber || '—'} vs PO ${d.reference})`).join('; ')}` : ''}`);
}

/* ------------------------------------------------------------------------ */

const KIND_TO_TYPE = { PO_COPY: 'CUSTOMER_PO', DRAWING: 'DRAWING', DATASHEET: 'DATASHEET' };

async function importLegacy() {
  console.log(`\nLegacy attachments → register${APPLY ? '' : ' (DRY RUN)'}`);
  let salesFiles;
  try { salesFiles = (await import('../services/salesFiles.js')).default; } catch (e) { bad(`services/salesFiles.js could not be loaded: ${e.message}`); return; }

  const done = new Set((await BusinessDocument.distinct('legacyAttachmentId', { legacyAttachmentId: { $type: 'objectId' } }).setOptions(unscoped)).map(String));
  const totals = { imported: 0, skipped: 0, refused: 0, failed: 0 };

  for (const [entityType, modelName, fields] of [
    ['Lead', 'Lead', 'number leadNumber title companyName customer plant attachments'],
    ['SalesOrder', 'SalesOrder', 'number customer plant customerPoNumber customerPoDate attachments'],
  ]) {
    const M = mongoose.models[modelName];
    if (!M) { warn(`${modelName} model not loaded`); continue; }
    const parents = await M.find({ 'attachments.0': { $exists: true } }).select(fields).setOptions(unscoped).lean();
    for (const p of parents) {
      const number = p.number || p.leadNumber || p.title || p.companyName || String(p._id);
      for (const a of p.attachments || []) {
        if (done.has(String(a._id))) { totals.skipped += 1; continue; }
        const label = `${entityType} ${number} · ${a.name || a.file}`;
        try {
          const buffer = await salesFiles.readBuffer(a.file);
          let type;
          try { type = inspectFile(buffer, a.name || ''); } catch (e) { totals.refused += 1; warn(`refused ${label}: ${e.message}`); continue; }

          let docType = KIND_TO_TYPE[a.kind] || 'OTHER';
          let reference;
          let documentDate;
          if (docType === 'CUSTOMER_PO') {
            reference = entityType === 'SalesOrder' ? p.customerPoNumber : undefined;
            documentDate = entityType === 'SalesOrder' ? p.customerPoDate : undefined;
            if (!reference || !documentDate) docType = 'OTHER'; // a PO copy without its number/date is filed, not trusted
          }
          console.log(`    ${APPLY ? 'import' : 'would import'} ${label} → ${DOC_TYPES[docType]}${reference ? ` ${reference}` : ''}`);
          if (!APPLY) { totals.imported += 1; continue; }

          const name = sanitizeFileName(a.name, type.ext);
          const stored = await documentStore.putFile({ buffer, fileName: name, mimeType: type.mime, metadata: { entityType, entityId: p._id, legacyAttachmentId: a._id } });
          try {
            await BusinessDocument.create({
              entityType, entityId: p._id, entityNumber: number, customer: p.customer || undefined, plant: p.plant || undefined,
              docType, title: a.name || DOC_TYPES[docType], reference, documentDate,
              notes: 'Imported from the earlier attachments list.',
              file: { storage: 'gridfs', id: stored.id, name, originalName: a.name, mimeType: type.mime, ext: type.ext, size: stored.size, sha256: crypto.createHash('sha256').update(buffer).digest('hex'), flags: type.flags },
              uploadedBy: a.uploadedBy || undefined, uploadedByName: 'import', legacyAttachmentId: a._id,
            });
          } catch (e) {
            await documentStore.removeOrphan(stored.id);
            throw e;
          }
          totals.imported += 1;
        } catch (e) {
          totals.failed += 1;
          bad(`${label}: ${e.message}`);
        }
      }
    }
  }
  console.log(`\n  ${APPLY ? 'imported' : 'to import'} ${totals.imported} · already imported ${totals.skipped} · refused ${totals.refused} · failed ${totals.failed}${APPLY ? '' : '\n  Re-run with --apply to import.'}`);
}

async function main() {
  checkWiring();
  await connectDb();
  await checkStorage();
  await checkOrders();
  if (IMPORT) await importLegacy();
  console.log('');
}

main()
  .catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
