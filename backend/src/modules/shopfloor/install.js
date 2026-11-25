import shopfloorRouter from './routes.js';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { asyncHandler } from '../../utils/http.js';
import mongoose from 'mongoose';
import booking, { assertInProduction } from '../../services/productionBooking.js';

/**
 * Shop-floor booking, plus the completion rule in front of the existing
 * "Mark complete" route.
 *
 * The completion rule is middleware, not a second handler: it runs before
 * POST /api/production/work-orders/:id/complete, refuses when the quantity is
 * short (unless a production manager short-closes with a reason), and
 * otherwise calls next() so the existing handler does the completion exactly
 * as before. Nothing about how completion works changes — only when it is
 * allowed.
 *
 * In app.js, after installDocumentCentre(app) and BEFORE apiRouter:
 *
 *   import { installShopfloor } from './modules/shopfloor/install.js';
 *   installShopfloor(app);
 */

const refuse = (res, message, extra = {}) =>
  res.status(409).json({ data: null, meta: extra, error: { code: 'QUANTITY_SHORT', message } });

/*
 * Each pre-check carries the same permission as the route it stands in front of (round 99). They ran
 * before it, so someone with no production permission reached the completion rule and was answered
 * with the work order's number and its operations — refused only by the business rule.
 */
const completionGuard = [
  authenticate,
  requirePermission('production.update'),
  /* Short-close needs production.approve; a normal completion does not. */
  (req, res, next) =>
    (req.body?.shortClose ? requirePermission('production.approve')(req, res, next) : next()),
  asyncHandler(async (req, res, next) => {
    const verdict = await booking.completionCheck(
      req.params.id,
      { shortClose: Boolean(req.body?.shortClose), reason: req.body?.reason },
      req.user,
    );
    if (!verdict.allowed) return refuse(res, verdict.message, { shortfall: verdict.shortfall ?? null });
    return next();
  }),
];

/*
 * "Start before you book", applied to the routes that existed before this
 * module: creating an entry on the Production entries screen and posting one.
 * Middleware in front of them, not replacements — when the work order is in
 * production they run exactly as before.
 */
const woOfEntry = async (entryId) => {
  const PE = mongoose.models.ProductionEntry;
  if (!PE || !mongoose.isValidObjectId(entryId)) return null;
  const pe = await PE.findById(entryId).select('workOrder status').lean();
  return pe?.workOrder || null;
};
const loadWo = (id) => (id && mongoose.isValidObjectId(String(id))
  ? mongoose.model('WorkOrder').findById(id).select('number productionStage').lean()
  : null);

const startedGuard = (resolveWorkOrderId, ...permissions) => [
  authenticate,
  requirePermission(...permissions),
  asyncHandler(async (req, res, next) => {
    const woId = await resolveWorkOrderId(req);
    if (!woId) return next(); // nothing to check; the existing handler validates
    const wo = await loadWo(woId);
    if (wo) {
      try { assertInProduction(wo); } catch (err) {
        return res.status(409).json({ data: null, meta: null, error: { code: 'NOT_STARTED', message: err.message } });
      }
    }
    return next();
  }),
];

export function installShopfloor(app) {
  app.post('/api/production/entries/:id/post', ...startedGuard((req) => woOfEntry(req.params.id), 'production.post'));
  app.post('/api/production/entries', ...startedGuard((req) => req.body?.workOrder, 'production.create', 'production.update'));
  app.post('/api/production/work-orders/:id/complete', ...completionGuard);
  app.use('/api/shopfloor', shopfloorRouter);
  return app;
}

export default installShopfloor;
