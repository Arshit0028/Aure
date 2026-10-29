import { Router } from 'express';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, ok, created } from '../../utils/http.js';
import si from '../../services/salesInvoicing.js';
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

router.get('/:id', authenticate, requirePermission(...READ), asyncHandler(async (req, res) =>
  ok(res, await si.invoiceView(req.params.id))));

/* PDF with the invoice number as the file name. ?copies=1..3, ?download=1. */
router.get('/:id/pdf', authenticate, requirePermission(...READ), asyncHandler(async (req, res) => {
  const view = await si.invoiceView(req.params.id);
  const lh = await loadLetterhead({ plant: view.plant, documentLabel: view.number });
  const { protectPdf } = await import('../../services/pdf/protect.js');
  const buf = await protectPdf(await renderTaxInvoice(lh, view, { copies: Number(req.query.copies) || 1 }), { kind: 'SALES_INVOICE', number: view.number, plant: view.plant, actor: req.user });
  const name = `${String(view.number || 'invoice').replace(/[^A-Za-z0-9_-]+/g, '-')}.pdf`;
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Length', buf.length);
  res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${name}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.end(buf);
}));

export default router;
