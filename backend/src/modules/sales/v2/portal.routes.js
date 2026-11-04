import { Router } from 'express';
import mongoose from 'mongoose';
import { EmailLog } from '../../../models/salesCrm.js';
import { readToken, recordOpen, recordClick } from '../../../services/salesEmail.js';
import { asyncRoute, ok, notFound, forbidden } from './guards.js';

/**
 * Public, unauthenticated endpoints reached from the customer's inbox.
 *
 * Authorisation here is the signed token in the emailed link: it names exactly one document,
 * expires, and cannot be edited without invalidating the signature. That is deliberately
 * weaker than a login — the alternative is asking a customer to create an account to say
 * "yes", which is how quotations go unanswered. Nothing destructive is reachable this way:
 * a token can record a decision on its own quotation and read that quotation's summary,
 * and nothing else.
 *
 * Mount this router BEFORE the authentication middleware.
 */

const router = Router();

/* -------------------------------- Tracking -------------------------------- */

router.get('/track/:token/open.gif', asyncRoute(async (req, res) => {
  const pixel = await recordOpen(req.params.token, {
    ip: req.ip, userAgent: req.headers['user-agent']
  });
  res.setHeader('Content-Type', 'image/gif');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.send(pixel);
}));

router.get('/track/:token/click', asyncRoute(async (req, res) => {
  const target = String(req.query.url || '');
  await recordClick(req.params.token, target, { ip: req.ip, userAgent: req.headers['user-agent'] });

  // Only ever redirect somewhere we control — an open redirect here would be a phishing gift.
  const base = (process.env.PUBLIC_BASE_URL || 'http://localhost:5000').replace(/\/$/, '');
  /* Compared by origin, not by string prefix: "https://erp.example.com.evil.net"
     starts with "https://erp.example.com" and used to be redirected to. */
  const originOf = (u) => { try { return new URL(u).origin; } catch { return null; } };
  const trusted = new Set([originOf(base), originOf(process.env.APP_BASE_URL || base)].filter(Boolean));
  const allowed = Boolean(originOf(target)) && trusted.has(originOf(target)) && /^https?:$/.test(new URL(target).protocol);
  res.redirect(allowed ? target : base);
}));

/* ---------------------------- Customer decision ---------------------------- */

/** Read-only summary rendered on the decision page before the customer commits. */
router.get('/portal/quotation/:token', asyncRoute(async (req, res) => {
  const payload = readToken(req.params.token);
  if (!payload || payload.t !== 'Quotation') throw notFound('This link is no longer valid. Please ask your contact to resend the quotation.');

  const quote = await mongoose.model('Quotation').findById(payload.e)
    .select('number revisionNo date validUntil currency lines subTotal discountTotal taxableValue taxTotal grandTotal amountInWords paymentTerms deliveryTerms terms status customerDecision isLatestRevision')
    .populate('customer', 'name')
    .populate('lines.item', 'name sku')
    .lean();
  if (!quote) throw notFound('This quotation is no longer available.');

  ok(res, {
    ...quote,
    canRespond: quote.customerDecision === 'PENDING'
      && quote.isLatestRevision
      && !['CANCELLED', 'PARTIALLY_ORDERED', 'CONVERTED'].includes(quote.status)
      && (!quote.validUntil || new Date(quote.validUntil) >= new Date()),
    expired: quote.validUntil ? new Date(quote.validUntil) < new Date() : false
  });
}));

router.post('/portal/quotation/:token/respond', asyncRoute(async () => {
  // Customer-facing quotation links are intentionally read-only. Acceptance, rejection,
  // and revision decisions must be recorded by an authenticated Sales user or Admin so
  // commercial responsibility stays inside the ERP and is captured in the normal audit trail.
  throw forbidden('Quotation decisions must be recorded by the Sales team or an administrator.');
}));

export default router;
