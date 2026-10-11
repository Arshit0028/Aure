import { Router } from 'express';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, ok, created } from '../../utils/http.js';
import billing from '../../services/workOrderBilling.js';
import { loadLetterhead } from '../../services/companySettings.js';
import { renderTaxInvoice } from '../../services/pdf/taxInvoicePdf.js';

/**
 * /api/billing — the accounts end of a work order.
 *
 * Every write here re-checks its gate in the service. The panel disables a
 * button when a step is not available; that is courtesy, not control.
 */
const router = Router();

const pdfName = (number) => `${String(number || 'invoice').replace(/[^A-Za-z0-9_-]+/g, '-')}.pdf`;

/* Finance › WO billing — everything past quality, bucketed by what accounts must do. */
router.get(
  '/queue',
  authenticate,
  requirePermission('accounts.read', 'production.read'),
  asyncHandler(async (req, res) =>
    ok(res, await billing.billingQueue({
      bucket: req.query.bucket ? String(req.query.bucket).toUpperCase() : undefined,
      search: req.query.q ? String(req.query.q).slice(0, 60) : undefined,
      plant: req.query.plant || undefined,
    }))),
);

/* One read the WO panel renders from: stage, FG status, invoice, defaults, blockers. */
router.get(
  '/work-orders/:id/workbench',
  authenticate,
  requirePermission('accounts.read', 'production.read', 'inventory.read'),
  asyncHandler(async (req, res) => ok(res, await billing.workbench(req.params.id))),
);

/* The release that had no route. Store desk. */
router.post(
  '/work-orders/:id/release-fg',
  authenticate,
  requirePermission('inventory.post'),
  asyncHandler(async (req, res) =>
    ok(res, await billing.releaseFinishedGoods(req.params.id, {
      quantity: req.body?.quantity,
      batchNo: req.body?.batchNo,
      remarks: req.body?.remarks,
    }, req.user))),
);

/* Raise + post + link. Accounts desk. */
router.post(
  '/work-orders/:id/invoice',
  authenticate,
  requirePermission('accounts.post'),
  asyncHandler(async (req, res) => created(res, await billing.raiseInvoice(req.params.id, req.body || {}, req.user))),
);

/* Tax invoice PDF for any sales invoice. ?copies=1..3, ?download=1 for attachment. */
router.get(
  '/invoices/:id/pdf',
  authenticate,
  requirePermission('accounts.read', 'sales.read'),
  asyncHandler(async (req, res) => {
    /* The invoice names its plant; only that plant's header can print on it. */
    const view = await billing.invoiceView(req.params.id);
    const lh = await loadLetterhead({ plant: view.plant, documentLabel: view.number });
    const buf = await renderTaxInvoice(lh, view, { copies: Number(req.query.copies) || 1 });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', buf.length);
    res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${pdfName(view.number)}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.end(buf);
  }),
);

export default router;
