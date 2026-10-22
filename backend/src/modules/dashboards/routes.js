import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { asyncHandler, ok } from '../../utils/http.js';
import dashboards from '../../services/dashboards/index.js';

/**
 * Department dashboards (services/dashboards).
 *
 *   GET /api/dashboards                     the dashboards this person may open
 *   GET /api/dashboards/:id                 one dashboard: KPIs, flow, trend, breakdowns, lists
 *   GET /api/dashboards/:id/drill/:key      the records behind a figure (paged); ?format=csv downloads them
 *
 * Read only. Each dashboard names the permissions that open it and each drill-down the
 * permissions that read its records; the service refuses anything else (403), so no route-level
 * guard is repeated here. Every query runs through the scoped models (plant, division, owner).
 */

const router = Router();
router.use(authenticate);

const noStore = (res) => res.set('Cache-Control', 'private, no-store');

router.get('/', asyncHandler(async (req, res) => {
  noStore(res);
  ok(res, dashboards.catalogue(req.user));
}));

router.get('/:id', asyncHandler(async (req, res) => {
  noStore(res);
  ok(res, await dashboards.payload(req.params.id, { user: req.user, query: req.query }));
}));

router.get('/:id/drill/:key', asyncHandler(async (req, res) => {
  noStore(res);
  const out = await dashboards.drillDown(req.params.id, req.params.key, { user: req.user, query: req.query });
  if (out.csv != null) {
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${out.filename}"`);
    return res.send(out.csv);
  }
  return ok(res, out);
}));

export default router;
