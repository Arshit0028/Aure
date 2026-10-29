import express, { Router } from 'express';
import * as svc from '../../services/costingRequests.js';

/**
 * Costing & pricing — /api/costing
 *
 *   GET  /requests?status=OPEN|DONE|CLOSED|ALL&mine=1&product=&customer=&q=
 *   POST /requests                          sales: { product | productName, quantity, customer, requiredBy, targetPrice, priority, notes }
 *   GET  /requests/:id                      with every quotation / order line that used it
 *   POST /requests/:id/take                 costing desk takes it
 *   POST /requests/:id/versions             { basis: BOM|MANUAL, heads:[{key, amount}], markupPct, minimumPrice, validUntil, notes }
 *   POST /requests/:id/send                 { applyToProduct } — approve the version and send it to sales
 *   POST /requests/:id/reject               { reason }
 *   POST /requests/:id/revise               sales: { reason }
 *   POST /requests/:id/cancel               sales: { reason }
 *   POST /requests/:id/comments             { text }
 *   GET  /offers?product=&customer=         costed prices a quotation line can use
 *   GET  /products/:id/price-summary        what the product is quoted and sold at
 */

export function createCostingRouter({ authenticate, requirePermission, service = svc }) {
  const r = Router();
  const json = express.json({ limit: '128kb' });
  const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  const send = (res, data, status = 200) => res.status(status).json({ data, meta: null, error: null });
  const can = (...p) => requirePermission(...p);
  r.use(authenticate);

  /* Sales sees the recommended and floor price; cost, markup and margin are for
     the costing desk and, for margins, admin and finance (profit.read). */
  const held = (req, p) => Boolean(req.user?.permissionSet?.has?.(p));
  const seesCost = (req) => held(req, 'costing.update') || held(req, 'costing.approve') || held(req, 'profit.read');
  const redactRequest = (req, d) => (seesCost(req) || !d ? d : {
    ...d,
    versions: (d.versions || []).filter((v) => v.sent).map(({ heads, unitCost, markupPct, confidenceNote, ...v }) => v),
    sent: d.sent ? { ...d.sent, unitCost: undefined } : d.sent,
    /* The desk's "Costing saved" line spells out the cost; Sales keeps the line, not the figures. */
    ...(d.history ? { history: d.history.map((h) => (h.action === 'COSTED_DRAFT' ? { ...h, text: null } : h)) } : {}),
  });

  r.get('/requests', can('costing.read'), run(async (req, res) => send(res, (await service.listRequests({ ...req.query, actor: req.user })).map((d) => redactRequest(req, d)))));
  r.post('/requests', can('costing.create'), json, run(async (req, res) => send(res, await service.createRequest({ body: req.body, actor: req.user }), 201)));
  r.get('/requests/:id', can('costing.read'), run(async (req, res) => send(res, redactRequest(req, await service.getRequest(req.params.id)))));
  r.post('/requests/:id/take', can('costing.update'), run(async (req, res) => send(res, await service.takeRequest({ id: req.params.id, actor: req.user }))));
  r.post('/requests/:id/versions', can('costing.update'), json, run(async (req, res) => send(res, await service.saveVersion({ id: req.params.id, body: req.body, actor: req.user }))));
  r.post('/requests/:id/send', can('costing.approve'), json, run(async (req, res) => send(res, await service.sendToSales({ id: req.params.id, applyToProduct: req.body?.applyToProduct === true, actor: req.user }))));
  r.post('/requests/:id/reject', can('costing.update'), json, run(async (req, res) => send(res, await service.rejectRequest({ id: req.params.id, reason: req.body?.reason, actor: req.user }))));
  r.post('/requests/:id/revise', can('costing.create'), json, run(async (req, res) => send(res, await service.requestRevision({ id: req.params.id, reason: req.body?.reason, actor: req.user }))));
  r.post('/requests/:id/cancel', can('costing.create'), json, run(async (req, res) => send(res, await service.cancelRequest({ id: req.params.id, reason: req.body?.reason, actor: req.user }))));
  r.post('/requests/:id/comments', can('costing.read'), json, run(async (req, res) => send(res, await service.addComment({ id: req.params.id, text: req.body?.text, actor: req.user }))));
  r.get('/offers', can('sales.read', 'costing.read'), run(async (req, res) => send(res, await service.offersFor(req.query))));
  r.get('/products/:id/price-summary', can('sales.read', 'costing.read', 'inventory.read'), run(async (req, res) => {
    const s = await service.priceSummary(req.params.id);
    if (!held(req, 'profit.read')) { s.marginOnOrdersPct = undefined; s.product = { ...s.product, standardCost: undefined }; if (s.latestCosting && !seesCost(req)) s.latestCosting = { ...s.latestCosting, unitCost: undefined }; }
    send(res, s);
  }));

  // eslint-disable-next-line no-unused-vars
  r.use((err, req, res, next) => {
    const status = Number(err.status || err.statusCode) || (/^(CastError|BSONError)$/.test(err.name) ? 400 : 500);
    if (status >= 500 && !err.expose) console.error('[costing]', req.method, req.originalUrl, err);
    res.status(status).json({ data: null, meta: null, error: { message: status < 500 || err.expose ? err.message : 'Something went wrong.', code: err.code || 'ERROR' } });
  });
  return r;
}
export default createCostingRouter;
