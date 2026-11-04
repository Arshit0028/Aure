import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { QuotationAnnexure, ANNEXURE_MAX_BYTES } from '../models/quotationAnnexure.js';
import { readWorkbook, inspectPdf } from './pdf/annexureMerge.js';
import { recordAudit } from './audit.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';

/**
 * Files attached to a quotation and printed into it as annexures D, E, …
 *
 * ── Frozen once sent ──────────────────────────────────────────────────────
 *
 * After a quotation is sent, what the customer holds is the document of
 * record. Adding, removing or reordering annexures after that would make a
 * reprint differ from what was sent, so it is refused; the path is a revision.
 *
 * ── Checked on upload, not at print time ──────────────────────────────────
 *
 * A PDF is opened and its pages counted, a workbook is parsed — so a corrupt,
 * password-protected or empty file is refused when attached, with the reason,
 * instead of breaking the quotation download later.
 */

const LOCKED = ['SENT', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'PARTIALLY_ORDERED', 'CONVERTED', 'CANCELLED', 'REVISED', 'SUPERSEDED'];
const MAX_ANNEXURES = 10;

async function loadQuotation(id) {
  if (!mongoose.isValidObjectId(id)) throw notFound('Quotation not found');
  /* Through the model: plant scoping applies to who may attach. */
  const q = await mongoose.model('Quotation').findById(id).select('number status').lean();
  if (!q) throw notFound('Quotation not found');
  return q;
}

function assertEditable(q) {
  if (LOCKED.includes(q.status)) {
    throw conflict(`${q.number} is ${String(q.status).toLowerCase()} — its annexures are what the customer received. Create a revision to change them.`);
  }
}

const view = (a) => ({
  _id: a._id, title: a.title, kind: a.kind, fileName: a.fileName, size: a.size,
  pageCount: a.pageCount || null, sheetNames: a.sheetNames || [], order: a.order, uploadedAt: a.createdAt,
});

export async function listAnnexures(quotationId) {
  const q = await loadQuotation(quotationId);
  const rows = await QuotationAnnexure.find({ quotation: q._id, detachedAt: null }).select('-data').sort({ order: 1, createdAt: 1 }).lean();
  return { quotation: { _id: q._id, number: q.number, status: q.status, locked: LOCKED.includes(q.status) }, annexures: rows.map(view) };
}

export async function addAnnexure(quotationId, { file, title }, actor) {
  const q = await loadQuotation(quotationId);
  assertEditable(q);
  if (!file?.buffer?.length) throw badRequest('No file received. Attach a PDF or Excel (.xlsx) file in the "file" field.');
  if (file.buffer.length > ANNEXURE_MAX_BYTES) throw badRequest('Annexures are limited to 15 MB.');

  const isPdf = file.buffer.toString('latin1', 0, 5) === '%PDF-';
  const isZip = file.buffer[0] === 0x50 && file.buffer[1] === 0x4b; // .xlsx is a zip container
  if (!isPdf && !isZip) throw badRequest('Attach a PDF or an Excel workbook (.xlsx). Older .xls files must be saved as .xlsx first.');

  const count = await QuotationAnnexure.countDocuments({ quotation: q._id, detachedAt: null });
  if (count >= MAX_ANNEXURES) throw badRequest(`A quotation can carry at most ${MAX_ANNEXURES} attached annexures.`);

  const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');
  if (await QuotationAnnexure.exists({ quotation: q._id, sha256, detachedAt: null })) throw badRequest('That exact file is already attached to this quotation.');

  const meta = { kind: isPdf ? 'pdf' : 'xlsx' };
  if (isPdf) {
    meta.pageCount = await inspectPdf(file.buffer);
    if (meta.pageCount > 200) throw badRequest('That PDF has more than 200 pages — attach the relevant section.');
  } else {
    let sheets;
    try { sheets = await readWorkbook(file.buffer); } catch (err) {
      if (err.expose) throw err;
      throw badRequest('That workbook could not be read. Save it as .xlsx from Excel and attach it again.');
    }
    if (!sheets.length) throw badRequest('That workbook has no visible sheet with data.');
    meta.sheetNames = sheets.map((s) => s.name);
  }

  const cleanTitle = String(title || file.originalname || 'Annexure').replace(/\.(pdf|xlsx)$/i, '').trim().slice(0, 120) || 'Annexure';
  const a = await QuotationAnnexure.create({
    quotation: q._id, title: cleanTitle, ...meta,
    fileName: String(file.originalname || `${cleanTitle}.${meta.kind}`).slice(0, 200),
    size: file.buffer.length, sha256, order: count, data: file.buffer, uploadedBy: actor?._id,
  });
  await recordAudit({
    action: 'UPLOAD', module: 'sales', entityType: 'Quotation', entityId: q._id, entityNumber: q.number, actor,
    message: `Annexure attached: "${a.title}" (${meta.kind.toUpperCase()}${meta.pageCount ? `, ${meta.pageCount} pages` : ''})`,
  }).catch(() => {});
  return listAnnexures(q._id);
}

export async function updateAnnexure(quotationId, annexureId, { title, order }, actor) {
  const q = await loadQuotation(quotationId);
  assertEditable(q);
  const a = await QuotationAnnexure.findOne({ _id: annexureId, quotation: q._id, detachedAt: null });
  if (!a) throw notFound('Annexure not found');
  if (title !== undefined) {
    const t = String(title).trim();
    if (!t) throw badRequest('Give the annexure a title — it is printed on the quotation.');
    a.title = t.slice(0, 120);
  }
  if (order !== undefined) {
    /* Move within the list and renumber, so orders stay 0..n-1. */
    const all = await QuotationAnnexure.find({ quotation: q._id, detachedAt: null }).sort({ order: 1, createdAt: 1 });
    const rest = all.filter((x) => String(x._id) !== String(a._id));
    const at = Math.max(0, Math.min(rest.length, Number(order) || 0));
    rest.splice(at, 0, a);
    await Promise.all(rest.map((x, i) => QuotationAnnexure.updateOne({ _id: x._id }, { $set: { order: i } })));
    a.order = at;
  }
  await a.save();
  await recordAudit({ action: 'UPDATE', module: 'sales', entityType: 'Quotation', entityId: q._id, entityNumber: q.number, actor, message: `Annexure "${a.title}" updated` }).catch(() => {});
  return listAnnexures(q._id);
}

export async function removeAnnexure(quotationId, annexureId, actor) {
  const q = await loadQuotation(quotationId);
  assertEditable(q);
  const a = await QuotationAnnexure.findOneAndUpdate(
    { _id: annexureId, quotation: q._id, detachedAt: null },
    { $set: { detachedAt: new Date(), detachedBy: actor?._id } },
  );
  if (!a) throw notFound('Annexure not found');
  await recordAudit({ action: 'DELETE', module: 'sales', entityType: 'Quotation', entityId: q._id, entityNumber: q.number, actor, message: `Annexure removed: "${a.title}"` }).catch(() => {});
  return listAnnexures(q._id);
}

export async function readAnnexureFile(quotationId, annexureId) {
  const q = await loadQuotation(quotationId);
  const a = await QuotationAnnexure.findOne({ _id: annexureId, quotation: q._id }).lean();
  if (!a) throw notFound('Annexure not found');
  return a;
}

export default { listAnnexures, addAnnexure, updateAnnexure, removeAnnexure, readAnnexureFile };
