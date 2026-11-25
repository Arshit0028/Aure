import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { guard } from '../../middleware/authz.js';
import { asyncHandler, ok } from '../../utils/http.js';
import op from '../../services/orderPackages.js';

/**
 * Order packages (services/orderPackages.js): the BOM & Design package and the WO package of one
 * sales-order line, under one reference.
 *
 * Who does what — the same split the work-order screen already enforces:
 *   read          anyone who reads production or design (management and plant head read both)
 *   add a BOM     production: production decides what material the order is made from
 *   add a drawing design (or production, who attach drawings on the work order today)
 * Nothing here approves, releases or moves anything; that stays with the approval engine and the
 * work-order steps.
 */
const router = Router();
router.use(authenticate);

const reader = guard('production.read', 'design.read');
/* Production planning (planner / production manager: production.create) — not the floor operator, not
   management (who approve, and do not plan); drawings also design. */
const bomDesk = guard('production.create');
const drawingDesk = guard('design.update', 'production.create');

router.get('/', reader, asyncHandler(async (req, res) => {
  const out = await op.listPackages({
    q: req.query.q || req.query.search, salesOrder: req.query.salesOrder, customer: req.query.customer,
    item: req.query.item, limit: req.query.limit, page: req.query.page,
  });
  ok(res, out.data, out.meta);
}));

router.get('/by-order/:salesOrderId', reader, asyncHandler(async (req, res) => {
  ok(res, await op.packagesForOrder(req.params.salesOrderId));
}));

/* By id, or by reference: /order-packages/ref?ref=PKG/2026/00031-1 (a reference has slashes). */
router.get('/ref', reader, asyncHandler(async (req, res) => {
  ok(res, await op.packageView(String(req.query.ref || '')));
}));

router.get('/:id', reader, asyncHandler(async (req, res) => {
  ok(res, await op.packageView(req.params.id));
}));

router.post('/:id/boms', bomDesk, asyncHandler(async (req, res) => {
  ok(res, await op.addBom({ packageId: req.params.id, bomId: req.body?.bom || req.body?.bomId, role: req.body?.role, note: req.body?.note, actor: req.user }));
}));

router.post('/:id/boms/:bomId/primary', bomDesk, asyncHandler(async (req, res) => {
  ok(res, await op.setPrimaryBom({ packageId: req.params.id, bomId: req.params.bomId, actor: req.user }));
}));

router.post('/:id/designs', drawingDesk, asyncHandler(async (req, res) => {
  ok(res, await op.addDesign({ packageId: req.params.id, designPackageId: req.body?.design || req.body?.designPackage, note: req.body?.note, actor: req.user }));
}));

export default router;
