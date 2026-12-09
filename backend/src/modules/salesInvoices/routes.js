import { Router } from 'express';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, ok, created } from '../../utils/http.js';
import si from '../../services/salesInvoicing.js';
import shi from '../../services/shipmentInvoice.js';
import { conflict } from '../../utils/errors.js';
import { loadLetterhead } from '../../services/companySettings.js';
import { renderTaxInvoice } from '../../services/pdf/taxInvoicePdf.js';

/**
 * /api/sales/invoices — tax invoices raised by Finance against a sales order's
 * dispatched shipment (POST needs accounts.post; Sales can read).
 *
 * Mounted in app.js BEFORE the sales v2 router: v2 owns /api/sales/* and had
 * no invoices route, which is why the Invoices screen showed "No route for
 * GET /api/sales/invoices".
 */
const router = Router();
const READ = ['sales.read', 'accounts.read'];

router.get('/', authenticate, requirePermission(...READ), asyncHandler(async (req, res) =>
  ok(res, await si.listInvoices({
    page: req.query.page, limit: req.query.limit,
    search: req.query.q || req.query.search, status: req.query.status, salesOrder: req.query.salesOrder,
  }))));

/* Orders with something left to bill — the "new invoice" picker. */
router.get('/orders', authenticate, requirePermission(...READ), asyncHandler(async (req, res) =>
  ok(res, await si.invoiceableOrders({ search: req.query.q }))));

router.get('/orders/:soId/draft', authenticate, requirePermission(...READ), asyncHandler(async (req, res) =>
  ok(res, await si.invoiceDraft(req.params.soId, { shipment: req.query.shipment }))));

router.post('/orders/:soId', authenticate, requirePermission('accounts.post'), asyncHandler(async (req, res) =>
  created(res, await si.raiseFromSalesOrder(req.params.soId, req.body || {}, req.user))));

/*
 * Invoices generated with a dispatch plan (rounds 107–108). Dispatch creates the shipment; Accounts
 * completes its invoice (PO, place of supply, vehicle, LR, e-way bill…) and posts it; Dispatch then
 * packs and clears the shipment, which issues the challan for the gate. Accounts writes; Sales reads.
 */
router.get('/to-complete', authenticate, requirePermission(...READ), asyncHandler(async (req, res) =>
  ok(res, await shi.toComplete({ q: req.query.q, limit: req.query.limit }))));

/* Transporters used before, with their GSTIN — so Accounts picks one instead of typing it again. */
router.get('/transporters', authenticate, requirePermission(...READ), asyncHandler(async (req, res) =>
  ok(res, await shi.transporterSuggestions({ q: req.query.q }))));

router.post('/shipments/:shipmentId/draft', authenticate, requirePermission('accounts.create', 'accounts.post'), asyncHandler(async (req, res) => {
  const inv = await shi.ensureDraft({ shipmentId: req.params.shipmentId, actor: req.user });
  created(res, await shi.draftView(inv._id));
}));

router.get('/:id/draft', authenticate, requirePermission(...READ), asyncHandler(async (req, res) =>
  ok(res, await shi.draftView(req.params.id))));

router.patch('/:id/draft', authenticate, requirePermission('accounts.update', 'accounts.post'), asyncHandler(async (req, res) =>
  ok(res, await shi.saveDraft({ id: req.params.id, body: req.body || {}, actor: req.user }))));

router.post('/:id/post', authenticate, requirePermission('accounts.post'), asyncHandler(async (req, res) =>
  created(res, await shi.postInvoice({ id: req.params.id, body: req.body || {}, actor: req.user }))));

router.get('/:id', authenticate, requirePermission(...READ), asyncHandler(async (req, res) =>
  ok(res, await si.invoiceView(req.params.id))));

/* Round 122 — mail a posted tax invoice to the customer (original copy attached), from the sender's
   own Gmail (services/mail/documentMail.js). GET drafts the mail; POST sends it. */
const MAILER = ['accounts.post', 'accounts.update', 'sales.update'];
router.get('/:id/mail', authenticate, requirePermission(...MAILER), asyncHandler(async (req, res) =>
  ok(res, await (await import('../../services/mail/documentMail.js')).default.composeInvoice(req.params.id, req.user))));
router.post('/:id/mail', authenticate, requirePermission(...MAILER), asyncHandler(async (req, res) =>
  ok(res, await (await import('../../services/mail/documentMail.js')).default.sendInvoice({ id: req.params.id, body: req.body || {}, actor: req.user }))));

/* PDF with the invoice number as the file name: every copy (original for recipient, duplicate for
   transporter, triplicate for supplier) unless ?copies=1 asks for the original only; ?download=1. */
router.get('/:id/pdf', authenticate, requirePermission(...READ), asyncHandler(async (req, res) => {
  const view = await si.invoiceView(req.params.id);
  if (view.status === 'DRAFT' && /^DRAFT-/.test(String(view.number || ''))) {
    throw Object.assign(conflict(`${view.number} is a draft — the tax invoice is printed once Accounts posts it.`), { code: 'INVOICE_DRAFT' });
  }
  const lh = await loadLetterhead({ plant: view.plant, documentLabel: view.number });
  const { protectPdf } = await import('../../services/pdf/protect.js');
  const buf = await protectPdf(await renderTaxInvoice(lh, view, { copies: req.query.copies ? Number(req.query.copies) : undefined }), { kind: 'SALES_INVOICE', number: view.number, plant: view.plant, actor: req.user });
  const name = `${String(view.number || 'invoice').replace(/[^A-Za-z0-9_-]+/g, '-')}.pdf`;
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Length', buf.length);
  res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${name}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.end(buf);
}));

export default router;
