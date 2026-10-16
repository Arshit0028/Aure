import express, { Router } from 'express';
import { asyncHandler, ok, created, parseQuery, paginate } from '../../utils/http.js';
import svc from '../../services/customerReceipts.js';

/**
 * /api/sales/receipts — mounted before sales v2 (which owns /api/sales/* and
 * has no receipts route — the cause of "No route for GET /api/sales/receipts").
 *   GET  /                 list (search, status, customer, paging)
 *   GET  /accounts         bank / cash accounts
 *   GET  /open-invoices    posted invoices of a customer with money outstanding
 *   GET  /quotations       accepted quotations to record money against (with what is left)
 *   GET  /quotations/:id/payments   the quotation's money and trail: lead, receipts, order, invoices
 *   GET  /proforma-due     proforma invoices still waiting for money
 *   GET  /proforma/:id/payments     one PI: asked for, received, to collect, and the trail
 *   POST / { proformaInvoice }      a payment against a PI (recorded against its quotation)
 *   GET  /:id              one receipt with its allocations
 *   POST /                 draft; { post: true } saves and posts atomically (accounts.post).
 *                          { quotation } records it against the accepted quotation — the way
 *                          receipts and advances are recorded; an order from a quotation goes
 *                          through its quotation too.
 *   PATCH /:id             change a draft                accounts.update
 *   POST /:id/post         post to the ledger            accounts.post
 *   POST /:id/cancel       cancel / reverse with reason  accounts.approve
 */
export function installCustomerReceipts(app, { authenticate, requirePermission }) {
  const r = Router();
  const json = express.json({ limit: '64kb' });
  r.use(authenticate);
  const READ = requirePermission('accounts.read', 'sales.read');
  r.get('/', READ, asyncHandler(async (req, res) => {
    const M = (await import('mongoose')).default.models.CustomerReceipt;
    const q = parseQuery(req, { searchable: ['number', 'referenceNo', 'quotationNumber'], allowed: ['status', 'customer', 'mode', 'salesOrder', 'purpose', 'quotation', 'rootQuotation'] });
    const out = await paginate(M, q, [{ path: 'customer', select: 'name code' }, { path: 'bankAccount', select: 'code name' }, { path: 'salesOrder', select: 'number' }]);
    ok(res, out.data, out.meta);
  }));
  r.get('/accounts', READ, asyncHandler(async (req, res) => ok(res, await svc.moneyAccounts())));
  r.get('/open-invoices', READ, asyncHandler(async (req, res) => ok(res, await svc.openInvoices(req.query.customer))));
  /* Advances against an order: the picker, and the order's money position. */
  r.get('/orders', READ, asyncHandler(async (req, res) => ok(res, await svc.ordersForReceipt({ customer: req.query.customer, q: req.query.q }))));
  r.get('/orders/:soId/payments', READ, asyncHandler(async (req, res) => ok(res, await svc.orderPayments(req.params.soId))));
  /* Quotation first: the accepted quotations, and one quotation's money and trail. */
  r.get('/quotations', READ, asyncHandler(async (req, res) => ok(res, await svc.quotationsForReceipt({ q: req.query.q, customer: req.query.customer }))));
  r.get('/quotations/:id/payments', READ, asyncHandler(async (req, res) => ok(res, await svc.quotationPosition(req.params.id))));
  /* Proforma invoices: what each asks for and what is received against it; those still waiting for money. */
  r.get('/proforma-due', READ, asyncHandler(async (req, res) => ok(res, await svc.proformasDue({ q: req.query.q }))));
  r.get('/proforma/:id/payments', READ, asyncHandler(async (req, res) => ok(res, await svc.proformaPosition(req.params.id))));
  r.get('/:id', READ, asyncHandler(async (req, res) => ok(res, await svc.getReceipt(req.params.id))));
  /* Sales records a receipt (an advance against an order, or a payment against an
     invoice) as a draft; Finance checks it against the bank and posts it. */
  /* { post: true } is Finance's "Save and post": created and posted in one transaction, or not at all. */
  r.post('/', requirePermission('accounts.create', 'sales.create'), json, asyncHandler(async (req, res) => {
    const post = req.body?.post === true;
    if (post && !['accounts.post', '*'].some((k) => req.user?.permissionSet?.has?.(k))) {
      throw Object.assign(new Error('Posting a receipt needs accounts.post — save it as a draft for Finance to post.'), { status: 403, statusCode: 403, expose: true, code: 'FORBIDDEN' });
    }
    created(res, await svc.createReceipt({ body: req.body, actor: req.user, post }));
  }));
  r.patch('/:id', requirePermission('accounts.update', 'sales.update'), json, asyncHandler(async (req, res) => ok(res, await svc.updateReceipt({ id: req.params.id, body: req.body, actor: req.user }))));
  r.post('/:id/post', requirePermission('accounts.post'), json, asyncHandler(async (req, res) => ok(res, await svc.postReceipt({ id: req.params.id, actor: req.user }))));
  r.post('/:id/cancel', requirePermission('accounts.approve'), json, asyncHandler(async (req, res) => ok(res, await svc.cancelReceipt({ id: req.params.id, reason: req.body?.reason, actor: req.user }))));
  app.use('/api/sales/receipts', r);
}
export default installCustomerReceipts;
