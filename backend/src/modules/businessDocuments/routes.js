import express, { Router } from 'express';
import { pipeline } from 'node:stream';
import multer from 'multer';
import * as defaultService from '../../services/documents/businessDocuments.js';
import { contentDisposition, ACCEPT_SUMMARY } from '../../services/documents/fileInspection.js';
import { DOC_TYPES } from '../../models/businessDocument.js';

/**
 * Business documents — customer POs and the files a customer sends.
 *
 *   GET    /api/business-documents/:entityType/:entityId                    documents + order PO status + lead suggestions
 *   POST   /api/business-documents/:entityType/:entityId                    upload (multipart: file + fields)
 *   POST   /api/business-documents/:entityType/:entityId/carry-forward      file a lead document on its order
 *   PATCH  /api/business-documents/:entityType/:entityId/:docId             title / notes
 *   POST   /api/business-documents/:entityType/:entityId/:docId/void        void with a reason (kept on record)
 *   POST   /api/business-documents/SalesOrder/:entityId/:docId/approval   customer approval of a GTP / drawing (badge)
 *   GET    /api/business-documents/:entityType/:entityId/:docId/file        the file (?inline=1 for PDF / images)
 *   GET    /api/business-documents/SalesOrder/:entityId/commitment          PO / LOI on file?
 *
 * :entityType is Lead or SalesOrder. Permissions come from the register
 * (services/documents/businessDocuments.js › ENTITIES), checked per entity.
 *
 * Built by a factory so tests can run it with stand-in auth and service; the
 * application wires the real ones in install.js.
 */

const envelope = (data) => ({ data, meta: null, error: null });

function rateLimiter({ windowMs, max }) {
  const hits = new Map();
  return (req, res, next) => {
    const key = String(req.user?._id || req.ip);
    const now = Date.now();
    let h = hits.get(key);
    if (!h || now - h.start > windowMs) { h = { start: now, count: 0 }; hits.set(key, h); }
    h.count += 1;
    if (hits.size > 10_000) for (const [k, v] of hits) if (now - v.start > windowMs) hits.delete(k);
    if (h.count > max) {
      res.setHeader('Retry-After', Math.ceil((h.start + windowMs - now) / 1000));
      return next(Object.assign(new Error('Too many uploads in a short time. Wait a few minutes and try again.'), { status: 429, code: 'RATE_LIMITED', expose: true }));
    }
    return next();
  };
}

export function createBusinessDocumentsRouter({
  authenticate,
  requirePermission,
  service = defaultService,
  uploadLimit = { windowMs: 15 * 60 * 1000, max: 60 },
} = {}) {
  if (typeof authenticate !== 'function' || typeof requirePermission !== 'function') {
    throw new Error('createBusinessDocumentsRouter needs authenticate and requirePermission.');
  }
  const router = Router({ mergeParams: true });
  const json = express.json({ limit: '16kb' });
  const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  /* One permission middleware per entity and action, built once. */
  const guards = {};
  for (const [type, cfg] of Object.entries(service.ENTITIES)) {
    guards[type] = Object.fromEntries(Object.entries({ upload: cfg.permissions.write, ...cfg.permissions }).map(([action, perms]) => [action, requirePermission(...perms)]));
  }
  const allow = (action) => (req, res, next) => {
    const type = req.params.entityType;
    if (!Object.hasOwn(guards, type)) {
      return next(Object.assign(new Error('Documents cannot be attached to that kind of record.'), { status: 404, code: 'NOT_FOUND', expose: true }));
    }
    return guards[type][action](req, res, next);
  };

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: service.maxBytes(), files: 1, fields: 20, fieldSize: 2048, fieldNameSize: 50, parts: 25, headerPairs: 200 },
  }).single('file');
  const receive = (req, res) => new Promise((resolve, reject) => {
    if (!req.is('multipart/form-data')) {
      reject(Object.assign(new Error('Send the file as multipart/form-data with the file in the "file" field.'), { status: 415, code: 'MULTIPART_REQUIRED', expose: true }));
      return;
    }
    upload(req, res, (err) => {
      if (!err) return resolve();
      const mb = service.maxBytes() / 1024 / 1024;
      const map = {
        LIMIT_FILE_SIZE: [413, `Files are limited to ${mb} MB.`],
        LIMIT_FILE_COUNT: [400, 'Attach one file at a time.'],
        LIMIT_UNEXPECTED_FILE: [400, 'Attach the file in the "file" field, one at a time.'],
        LIMIT_PART_COUNT: [400, 'Too many form parts.'],
        LIMIT_FIELD_COUNT: [400, 'Too many form fields.'],
        LIMIT_FIELD_VALUE: [400, 'A form field is too long.'],
        LIMIT_FIELD_KEY: [400, 'A form field name is too long.'],
      };
      const [status, message] = map[err.code] || [400, 'The upload could not be read. Try again.'];
      return reject(Object.assign(new Error(message), { status, code: err.code || 'UPLOAD_INVALID', expose: true }));
    });
  });

  const uploadsLimited = rateLimiter(uploadLimit);
  const ids = (req) => ({ entityType: req.params.entityType, entityId: req.params.entityId });

  /* ---------------------------------------------------------------- read */

  router.get('/:entityType/:entityId', authenticate, allow('read'), run(async (req, res) => {
    const { entityType } = req.params;
    const cfg = service.ENTITIES[entityType];
    const [listed, commitment, suggestions] = await Promise.all([
      service.listDocuments(ids(req)),
      entityType === 'SalesOrder' ? service.commitmentStatus(ids(req)) : null,
      entityType === 'SalesOrder' ? service.leadSuggestions(ids(req)) : [],
    ]);
    /* Where each document stands between Sales and Design (document exchange), on the same list. */
    let documents = listed;
    if (['OrderInquiry', 'SalesOrder'].includes(entityType)) {
      const { latestFor } = await import('../../services/documentExchange.js');
      const latest = await latestFor(entityType, req.params.entityId).catch(() => new Map());
      documents = listed.map((d) => ({ ...d, exchange: latest.get(String(d._id)) || null }));
    }
    res.json(envelope({
      documents,
      commitment,
      suggestions,
      docTypes: cfg.docTypes.map((key) => ({ key, label: DOC_TYPES[key] })),
      limits: { maxMb: service.maxBytes() / 1024 / 1024, accept: ACCEPT_SUMMARY },
      /* What this user may do here — the screen shows the buttons from this, not from a copy of the rules. */
      allowed: (() => {
        const set = req.user?.permissionSet;
        const has = (list) => Boolean(set?.has && list.some((p) => set.has(p)));
        /* upload: Design files its own kinds (designTypes) on orders and inquiries without Sales' write. */
        return set?.has ? { write: has(cfg.permissions.write), void: has(cfg.permissions.void), upload: has(cfg.permissions.upload || cfg.permissions.write), designTypes: cfg.designTypes || null } : null;
      })(),
    }));
  }));

  router.get('/:entityType/:entityId/commitment', authenticate, allow('read'), run(async (req, res) => {
    if (req.params.entityType !== 'SalesOrder') return res.status(404).json({ data: null, meta: null, error: { message: 'Only sales orders have a PO status.', code: 'NOT_FOUND' } });
    return res.json(envelope(await service.commitmentStatus(ids(req))));
  }));

  router.get('/:entityType/:entityId/:docId/file', authenticate, allow('read'), run(async (req, res) => {
    const f = await service.openDocumentFile({ ...ids(req), docId: req.params.docId, actor: req.user });
    const etag = `"${f.sha256}"`;
    const inline = req.query.inline === '1' && f.inlineAllowed;
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
    res.setHeader('Content-Security-Policy', inline
      ? "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; object-src 'self'; frame-ancestors 'self'"
      : "default-src 'none'; sandbox");
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    res.setHeader('Content-Type', f.mimeType);
    res.setHeader('Content-Length', f.size);
    res.setHeader('Content-Disposition', contentDisposition(f.name, { inline }));
    return new Promise((resolve) => {
      pipeline(f.stream(), res, (err) => {
        if (err && !res.headersSent) {
          res.removeHeader('Content-Disposition');
          res.removeHeader('Content-Length');
          res.status(err.code === 'ENOENT' || /FileNotFound/i.test(err.message) ? 404 : 500)
            .type('application/json')
            .send(JSON.stringify({ data: null, meta: null, error: { message: 'The stored file could not be read.', code: 'FILE_UNREADABLE' } }));
        } else if (err) {
          res.destroy(err);
        }
        resolve();
      });
    });
  }));

  /* --------------------------------------------------------------- write */

  /* upload: Sales, and on orders / inquiries Design for its own document kinds (checked in the service). */
  router.post('/:entityType/:entityId', authenticate, allow('upload'), uploadsLimited, run(async (req, res) => {
    await receive(req, res);
    const result = await service.uploadDocument({ ...ids(req), file: req.file, fields: req.body || {}, actor: req.user });
    res.status(201).json(envelope(result));
  }));

  router.post('/:entityType/:entityId/carry-forward', authenticate, allow('write'), json, run(async (req, res) => {
    const { sourceId, ...fields } = req.body || {};
    const result = await service.carryForward({ ...ids(req), sourceId, fields, actor: req.user });
    res.status(201).json(envelope(result));
  }));

  router.patch('/:entityType/:entityId/:docId', authenticate, allow('write'), json, run(async (req, res) => {
    const body = req.body || {};
    res.json(envelope(await service.updateDocument({ ...ids(req), docId: req.params.docId, fields: { title: body.title, notes: body.notes }, actor: req.user })));
  }));

  /* The customer's approval of a GTP / drawing / specification on a sales order (badge only). */
  router.post('/:entityType/:entityId/:docId/approval', authenticate, allow('write'), json, run(async (req, res) => {
    res.json(envelope(await service.setApproval({ ...ids(req), docId: req.params.docId, status: req.body?.status, remark: req.body?.remark, actor: req.user })));
  }));

  router.post('/:entityType/:entityId/:docId/void', authenticate, allow('void'), json, run(async (req, res) => {
    res.json(envelope(await service.voidDocument({ ...ids(req), docId: req.params.docId, reason: req.body?.reason, actor: req.user })));
  }));

  /* ---------------------------------------------------------------- errors */

  // eslint-disable-next-line no-unused-vars
  router.use((err, req, res, next) => {
    const status = Number(err.status || err.statusCode) || (/^(CastError|BSONError)$/.test(err.name) ? 400 : 500);
    const known = status < 500 || err.expose;
    if (!known) console.error('[business-documents]', req.method, req.originalUrl, err);
    if (res.headersSent) return res.destroy(err);
    return res.status(status).json({
      data: null,
      meta: null,
      error: {
        message: known ? err.message : 'Something went wrong while handling the document. It has been logged.',
        code: err.code || (known ? 'ERROR' : 'INTERNAL'),
        ...(known && err.details ? { details: err.details } : {}),
      },
    });
  });

  return router;
}

export default createBusinessDocumentsRouter;
