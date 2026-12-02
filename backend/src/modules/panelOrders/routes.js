import { Router } from 'express';
import multer from 'multer';
import { authenticate } from '../../middleware/auth.js';
import { guard } from '../../middleware/authz.js';
import { asyncHandler, ok, created } from '../../utils/http.js';
import { can, inTransaction } from '../sales/v2/guards.js';
import po from '../../services/panelOrders.js';

/**
 * HT / LT panel orders (round 114, services/panelOrders.js).
 *
 * Who does what — nothing new:
 *   read a BOQ, punch the order from it   Sales (the same permission as punching any order)
 *   the panels board                      anyone who reads sales, production or design
 *   match materials                       production planning, design, or the store (Item Master)
 *   make the BOMs                         production planning or design (who make BOMs today)
 *   create Store Master items             only with the Item Master create permission (the store)
 *   open the work orders                  production planning (the same as one at a time)
 *   a product's BOMs by customer          anyone who reads production, design or sales
 *   a line's / work order's BOM, reconciled   who reads the order or the work order (round 115)
 */
const router = Router();
router.use(authenticate);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 1, fields: 20, fieldSize: 2 * 1024 * 1024 } }).single('file');
const reader = guard('sales.read', 'production.read', 'design.read');
const bomDesk = guard('production.create', 'design.create', 'design.update');
const planner = guard('production.create');
/* Matching materials: whoever makes BOMs, and the store (it keeps the Item Master); creating items
   additionally needs inventory.create — checked in the service. */
const matchDesk = guard('production.create', 'design.create', 'design.update', 'inventory.create');
const parseJson = (v, fallback) => {
  if (v == null || v === '') return fallback;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return fallback; }
};

router.post('/boq/preview', can('sales.order.punch'), upload, asyncHandler(async (req, res) => {
  ok(res, await po.previewBoq({ buffer: req.file?.buffer, filename: req.file?.originalname }));
}));

router.post('/boq/order', can('sales.order.punch'), upload, asyncHandler(async (req, res) => {
  if (!req.file?.buffer?.length) return res.status(400).json({ data: null, meta: null, error: { code: 'BAD_REQUEST', message: 'Choose the BOQ workbook (.xlsx).' } });
  const body = parseJson(req.body.data, {});
  const result = await inTransaction((session) => po.createOrderFromBoq({ buffer: req.file.buffer, filename: req.file.originalname, body, actor: req.user, session }));
  created(res, { _id: result.order._id, number: result.order.number, lines: result.order.lines?.length || 0 });
}));

router.get('/orders', reader, asyncHandler(async (req, res) => {
  ok(res, await po.panelOrderList({ q: req.query.q, limit: req.query.limit }));
}));

router.get('/orders/:soId', reader, asyncHandler(async (req, res) => {
  ok(res, await po.orderPanels(req.params.soId));
}));

/* BOQ = BOM = work orders, panel by panel and item by item (round 114). Read-only. */
router.get('/orders/:soId/reconcile', reader, asyncHandler(async (req, res) => {
  /* The panel shows the totals and the lines that differ; every item of every line (~1 MB on a
     64-panel order) only with ?rows=1 — the workbook below builds them itself (round 117). */
  const r = await po.reconcileOrder(req.params.soId);
  if (req.query.rows === '1') return ok(res, r);
  const { rows: _rows, totals: _totals, ...brief } = r;
  ok(res, { ...brief, rowsOmitted: true });
}));
router.get('/orders/:soId/reconcile.xlsx', reader, asyncHandler(async (req, res) => {
  const { buffer, filename } = await po.reconcileWorkbook(req.params.soId);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(buffer);
}));

/* One line's BOM, reconciled — the ▼ under a sales-order line, a row of the panels board (round 115). */
router.get('/orders/:soId/lines/:lineId/bom', reader, asyncHandler(async (req, res) => {
  ok(res, await po.lineBom({ soId: req.params.soId, lineId: req.params.lineId }));
}));
/* The work order's line BOM, reconciled, with the work order's own column (round 115). The store
   reads it too: it issues against these figures. */
router.get('/work-orders/:woId/bom', guard('production.read', 'design.read', 'sales.read', 'inventory.read'), asyncHandler(async (req, res) => {
  ok(res, await po.workOrderBom(req.params.woId));
}));

router.get('/orders/:soId/materials', reader, asyncHandler(async (req, res) => {
  const out = await po.orderMaterials(req.params.soId, { suggest: req.query.suggest !== '0' });
  const held = req.user.permissionSet;
  ok(res, { ...out, mayCreate: Boolean(held?.has('inventory.create')), mayMatch: Boolean(held?.has('production.create') || held?.has('design.create') || held?.has('design.update') || held?.has('inventory.create')), mayMakeBoms: Boolean(held?.has('production.create') || held?.has('design.create') || held?.has('design.update')), mayOpenWorkOrders: Boolean(held?.has('production.create')) });
}));

router.post('/orders/:soId/materials', matchDesk, asyncHandler(async (req, res) => {
  const held = req.user.permissionSet;
  ok(res, await po.saveMaterials({ soId: req.params.soId, entries: req.body?.entries, materialGroup: req.body?.materialGroup, actor: req.user, mayCreate: Boolean(held?.has('inventory.create')) }));
}));

router.post('/orders/:soId/boms', bomDesk, asyncHandler(async (req, res) => {
  ok(res, await po.makePanelBoms({ soId: req.params.soId, lineIds: req.body?.lineIds, actor: req.user }));
}));

router.post('/orders/:soId/work-orders', planner, asyncHandler(async (req, res) => {
  ok(res, await po.openPanelWorkOrders({ soId: req.params.soId, lineIds: req.body?.lineIds, priority: req.body?.priority, requiredBy: req.body?.requiredBy, actor: req.user }));
}));

router.get('/products/:itemId', guard('production.read', 'design.read', 'sales.read'), asyncHandler(async (req, res) => {
  ok(res, await po.productBomTracker(req.params.itemId));
}));

export default router;
