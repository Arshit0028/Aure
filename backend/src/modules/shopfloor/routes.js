import { Router } from 'express';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, ok, created } from '../../utils/http.js';
import booking from '../../services/productionBooking.js';

/**
 * /api/shopfloor — booking production against a work order from the work
 * order itself. Posting stays on the existing /production/entries/:id/post.
 */
const router = Router();

router.get(
  '/work-orders/:id/booking',
  authenticate,
  requirePermission('production.read'),
  asyncHandler(async (req, res) => ok(res, await booking.bookingSummary(req.params.id))),
);

router.post(
  '/work-orders/:id/entries',
  authenticate,
  requirePermission('production.create', 'production.update'),
  asyncHandler(async (req, res) => created(res, await booking.createEntry(req.params.id, req.body || {}, req.user))),
);

router.delete(
  '/entries/:id',
  authenticate,
  requirePermission('production.update'),
  asyncHandler(async (req, res) => ok(res, await booking.deleteDraft(req.params.id, req.user))),
);

export default router;
