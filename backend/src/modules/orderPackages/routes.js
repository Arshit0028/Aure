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

/*
 * New full package (round 102): the BOM and the drawing of an order line in one step. Production
 * and design only. Each half keeps its own rule — production adds the BOM (and attaches it to work
 * orders), design or production the drawing — so `may` is worked out here and the service refuses
 * the half this person may not add.
 */
const packageDesk = guard('production.create', 'design.update');
const mayOf = (user) => {
  const held = user?.permissionSet instanceof Set ? user.permissionSet : new Set(user?.permissions || []);
  const has = (k) => held.has('*') || held.has(k);
  return { bom: has('production.create'), drawing: has('production.create') || has('design.update') };
};
router.get('/new/lines', packageDesk, asyncHandler(async (req, res) => {
  ok(res, await op.fullPackageCandidates({ q: req.query.q, limit: req.query.limit }), { may: mayOf(req.user) });
}));
router.get('/new/options', packageDesk, asyncHandler(async (req, res) => {
  ok(res, await op.fullPackageOptions({ salesOrder: req.query.salesOrder, lineId: req.query.line }), { may: mayOf(req.user) });
}));
router.post('/new', packageDesk, asyncHandler(async (req, res) => {
  const b = req.body || {};
  ok(res, await op.createFullPackage({
    salesOrder: b.salesOrder, lineId: b.lineId, bomId: b.bomId, designPackageId: b.designPackageId, designRevisionId: b.designRevisionId,
    applyToWorkOrders: b.applyToWorkOrders === true, actor: req.user, may: mayOf(req.user),
  }));
}));

/*
 * The order folder (round 113): a sales order opened as a folder, a sub-folder per product with its
 * BOMs, drawings and work orders; per product its BOM against what the store issued; and a BOM
 * uploaded for one product (a draft for the normal BOM approval — production's call, as on the
 * work order).
 */
router.get('/orders', reader, asyncHandler(async (req, res) => {
  const { orderList } = await import('../../services/orderFolder.js');
  ok(res, await orderList({ q: req.query.q || req.query.search, limit: req.query.limit }));
}));
router.get('/order/:salesOrderId', reader, asyncHandler(async (req, res) => {
  const { orderFolder } = await import('../../services/orderFolder.js');
  ok(res, await orderFolder(req.params.salesOrderId), { may: mayOf(req.user) });
}));
router.get('/order/:salesOrderId/lines/:lineId/material', reader, asyncHandler(async (req, res) => {
  const { lineMaterial } = await import('../../services/orderFolder.js');
  ok(res, await lineMaterial(req.params.salesOrderId, req.params.lineId));
}));
router.post('/order/:salesOrderId/lines/:lineId/bom', bomDesk, asyncHandler(async (req, res) => {
  const { saveLineBom } = await import('../../services/orderFolder.js');
  ok(res, await saveLineBom({ salesOrderId: req.params.salesOrderId, lineId: req.params.lineId, components: req.body?.components, filename: req.body?.filename, actor: req.user }));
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
