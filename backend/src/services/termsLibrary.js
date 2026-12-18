import mongoose from 'mongoose';
import { DocumentTermsTemplate, DOCUMENT_KINDS } from '../models/documentCentre.js';
import { recordAudit } from './audit.js';
import { badRequest, notFound, conflict } from '../utils/errors.js';

/**
 * Terms and conditions library for every printed document outside the
 * quotation chain.
 *
 * ── Templates are copied onto documents, never referenced live ─────────────
 *
 * A raised invoice carries the exact clauses it was printed with. If it only
 * pointed at a template, editing the template next year would silently change
 * the terms of every invoice already sent — and the reprint a customer's
 * auditor asks for would no longer match the one they signed for. `snapshot()`
 * is the only way a document should take terms.
 */

const normaliseClauses = (clauses) =>
  (Array.isArray(clauses) ? clauses : [])
    .map((c) => (typeof c === 'string' ? { text: c } : c))
    .map((c) => ({ heading: c.heading?.trim() || undefined, text: String(c.text || '').trim() }))
    .filter((c) => c.text);

const assertModule = (module) => {
  if (!DOCUMENT_KINDS.includes(module)) {
    throw badRequest(`Unknown module "${module}". Use one of: ${DOCUMENT_KINDS.join(', ')}.`);
  }
};

export async function listTemplates({ module, includeInactive = false } = {}) {
  const filter = {};
  if (module) { assertModule(module); filter.module = module; }
  if (!includeInactive) filter.isActive = true;
  return DocumentTermsTemplate.find(filter).sort({ module: 1, isDefault: -1, title: 1 }).lean();
}

export async function getTemplate(id) {
  if (!mongoose.isValidObjectId(id)) throw notFound('Terms template not found');
  const t = await DocumentTermsTemplate.findById(id).lean();
  if (!t) throw notFound('Terms template not found');
  return t;
}

/** Clears any other default for the module first, so the unique partial index never trips. */
async function takeDefault(module, exceptId) {
  await DocumentTermsTemplate.updateMany(
    { module, isDefault: true, ...(exceptId ? { _id: { $ne: exceptId } } : {}) },
    { $set: { isDefault: false } },
  );
}

export async function createTemplate(body, actor) {
  const module = String(body.module || '').toUpperCase();
  assertModule(module);
  const clauses = normaliseClauses(body.clauses);
  if (!clauses.length) throw badRequest('Add at least one clause.');
  const code = String(body.code || body.title || '').toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  if (!code) throw badRequest('Give the template a title.');

  if (await DocumentTermsTemplate.exists({ module, code })) {
    throw conflict(`A ${module.replace(/_/g, ' ').toLowerCase()} template with code ${code} already exists.`);
  }

  const isDefault = Boolean(body.isDefault) || !(await DocumentTermsTemplate.exists({ module, isActive: true }));
  if (isDefault) await takeDefault(module);

  const t = await DocumentTermsTemplate.create({
    module, code, title: String(body.title || code).trim(), clauses, isDefault, isActive: true,
    createdBy: actor?._id, updatedBy: actor?._id,
  });

  await recordAudit({
    action: 'CREATE', module: 'admin', entityType: 'DocumentTermsTemplate', entityId: t._id, entityNumber: `${module}/${code}`,
    actor, message: `Terms template "${t.title}" created for ${module}${isDefault ? ' (default)' : ''}`,
  });
  return t.toObject();
}

export async function updateTemplate(id, body, actor) {
  const t = await DocumentTermsTemplate.findById(id);
  if (!t) throw notFound('Terms template not found');

  if (body.expectedVersion !== undefined && body.expectedVersion !== t.version)
    throw conflict('This template changed. Reload and review the current version before saving.');
  if (body.clauses !== undefined) t.$where = { version: t.version };
  if (body.title !== undefined) t.title = String(body.title).trim();
  if (body.clauses !== undefined) {
    const clauses = normaliseClauses(body.clauses);
    if (!clauses.length) throw badRequest('A template needs at least one clause.');
    t.clauses = clauses;
    t.version += 1; // documents already raised keep their snapshot; the version says which one they took
  }
  if (body.isActive !== undefined) {
    t.isActive = Boolean(body.isActive);
    if (!t.isActive) t.isDefault = false;
  }
  if (body.isDefault === true) {
    if (!t.isActive) throw badRequest('Activate the template before making it the default.');
    await takeDefault(t.module, t._id);
    t.isDefault = true;
  } else if (body.isDefault === false) {
    t.isDefault = false;
  }
  t.updatedBy = actor?._id;
  await t.save();

  await recordAudit({
    action: 'UPDATE', module: 'admin', entityType: 'DocumentTermsTemplate', entityId: t._id,
    entityNumber: `${t.module}/${t.code}`, actor, message: `Terms template "${t.title}" updated (v${t.version})`,
  });
  return t.toObject();
}

/** Retired, not deleted — raised documents may name it in their snapshot. */
export async function retireTemplate(id, actor) {
  return updateTemplate(id, { isActive: false }, actor);
}

/**
 * The clauses a document should print, frozen at this moment.
 *
 * Explicit template id wins; otherwise the module's default; otherwise null,
 * and the document prints without a terms block rather than failing.
 */
export async function snapshot(module, templateId) {
  assertModule(module);
  let t = null;
  if (templateId) {
    t = await DocumentTermsTemplate.findOne({ _id: templateId, module, isActive: true }).lean();
    if (!t) throw badRequest('The chosen terms template is not an active template for this document type.');
  } else {
    t = await DocumentTermsTemplate.findOne({ module, isDefault: true, isActive: true }).lean();
  }
  if (!t) return null;
  return {
    template: t._id,
    code: t.code,
    title: t.title,
    version: t.version,
    clauses: t.clauses.map((c) => ({ heading: c.heading, text: c.text })),
    takenAt: new Date(),
  };
}

export default { listTemplates, getTemplate, createTemplate, updateTemplate, retireTemplate, snapshot, DOCUMENT_KINDS };
