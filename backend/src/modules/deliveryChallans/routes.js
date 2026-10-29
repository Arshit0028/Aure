import express, { Router } from 'express';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { idempotent } from '../../middleware/idempotency.js';
import dc from '../../services/deliveryChallans.js';

/**
 * /api/delivery-challans — Finance › Delivery challans (services/deliveryChallans.js)
 *
 *   GET  /                      list (?status=&source=&q=)
 *   GET  /sources?type=&q=      documents a challan can be raised from, each with its existing challan
 *   GET  /prepare?source=&id=   what a challan from that source would carry (409 DC_EXISTS when it has one)
 *   POST /                      create a draft { source, salesOrder|salesInvoice|gatePass, party, lines, requestKey, … }
 *   GET  /:id                   one challan
 *   PATCH /:id                  edit a draft
 *   POST /:id/issue             issue it (printable, linked back to its gate pass / invoice)
 *   POST /:id/cancel            cancel { reason } — the number is never reused
 *   PDF: GET /api/print/delivery-challans/:id (modules/operations)
 *
 * Reads: Finance, Dispatch, Store and Sales. Writes: Finance (accounts.create / update);
 * cancelling an issued challan: accounts.cancel / accounts.approve.
 */
const router = Router();
const json = express.json({ limit: '128kb' });
const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const send = (res, data, status = 200) => res.status(status).json({ data, meta: null, error: null });
const READ = requirePermission('accounts.read', 'dispatch.read', 'inventory.read', 'sales.read');
const WRITE = requirePermission('accounts.create', 'accounts.update');

router.use(authenticate);
router.get('/', READ, run(async (req, res) => send(res, await dc.listChallans(req.query))));
router.get('/sources', READ, run(async (req, res) => send(res, await dc.sources(req.query))));
router.get('/prepare', WRITE, run(async (req, res) => send(res, await dc.prepare({ source: req.query.source, id: req.query.id }))));
router.post('/', WRITE, json, idempotent, run(async (req, res) => send(res, await dc.createChallan({ body: req.body || {}, actor: req.user }), 201)));
router.get('/:id', READ, run(async (req, res) => send(res, await dc.getChallan(req.params.id))));
router.patch('/:id', WRITE, json, run(async (req, res) => send(res, await dc.updateChallan({ id: req.params.id, body: req.body || {}, actor: req.user }))));
router.post('/:id/issue', WRITE, idempotent, run(async (req, res) => send(res, await dc.issueChallan({ id: req.params.id, actor: req.user }))));
router.post('/:id/cancel', requirePermission('accounts.cancel', 'accounts.approve', 'accounts.update'), json, run(async (req, res) => {
  const d = await dc.getChallan(req.params.id);
  const held = (p) => Boolean(req.user?.permissionSet?.has?.(p));
  if (d.status === 'POSTED' && !held('accounts.cancel') && !held('accounts.approve'))
    throw Object.assign(new Error(`${d.number} is issued — cancelling it needs the accounts manager (accounts.cancel).`), { status: 403, statusCode: 403, expose: true, code: 'FORBIDDEN' });
  send(res, await dc.cancelChallan({ id: req.params.id, reason: req.body?.reason, actor: req.user }));
}));

// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  const status = Number(err.status || err.statusCode) || (/^(CastError|BSONError)$/.test(err.name) ? 400 : 500);
  if (status >= 500 && !err.expose) console.error('[delivery-challans]', req.method, req.originalUrl, err);
  res.status(status).json({ data: null, meta: null, error: { message: status < 500 || err.expose ? err.message : 'Something went wrong.', code: err.code || 'ERROR', ...(err.details ? { details: err.details } : {}) } });
});

export default router;
