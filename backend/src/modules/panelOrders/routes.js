import { Router } from 'express';
import multer from 'multer';
import { authenticate } from '../../middleware/auth.js';
import { guard } from '../../middleware/authz.js';
import { asyncHandler, ok, created } from '../../utils/http.js';
import { can, inTransaction } from '../sales/v2/guards.js';
import po from '../../services/panelOrders.js';
import removal from '../../services/orderRemoval.js';
import { badRequest, forbidden } from '../../utils/errors.js';
import { Plant } from '../../models/admin.js';
import { currentPlantScope, homePlant } from '../../tenancy/plantScope.js';
import { NATIONAL_CODES } from '../../tenancy/plantCodes.js';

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
 *   read a price list, re-price the order     who edits / amends the sales order (round 118)
 *   raise the order's purchase requisitions   the store, as from the shortage list (round 118)
 */
const router = Router();
router.use(authenticate);

const limits = { fileSize: 20 * 1024 * 1024, files: 2, fields: 20, fieldSize: 2 * 1024 * 1024 };
const upload = multer({ storage: multer.memoryStorage(), limits: { ...limits, files: 1 } }).single('file');
/* The BOQ workbook, and the customer's price list beside it when it is a file of its own (round 118). */
const boqUpload = multer({ storage: multer.memoryStorage(), limits }).fields([{ name: 'file', maxCount: 1 }, { name: 'prices', maxCount: 1 }]);
const fileOf = (req, name) => req.files?.[name]?.[0] || null;
const XLS = /\.(xlsx|xlsm|xls)$/i;
const sheetsOnly = (f, label) => {
  if (f && !XLS.test(f.originalname || '')) throw badRequest(`${label} must be an Excel workbook (.xlsx, .xlsm or .xls).`);
};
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

const noFile = (res, message) => res.status(400).json({ data: null, meta: null, error: { code: 'BAD_REQUEST', message } });

// Protect direct/bookmarked/API imports too. Existing panel orders and all other
// panel operations are untouched; only new panel BOQ imports are disallowed in National.
async function assertPanelBoqPlant() {
  await currentPlantScope(); // rejects an invalid or unauthorized X-Plant
  const plant = await homePlant();
  if (plant && await Plant.exists({ _id: plant, code: { $in: NATIONAL_CODES } })) {
    throw forbidden('National Industries uses Civil work BOQ, not the panel BOQ importer.');
  }
}

router.post('/boq/preview', can('sales.order.punch'), boqUpload, asyncHandler(async (req, res) => {
  await assertPanelBoqPlant();
  const file = fileOf(req, 'file'); const prices = fileOf(req, 'prices');
  sheetsOnly(file, 'The BOQ'); sheetsOnly(prices, 'The price list');
  ok(res, await po.previewBoq({ buffer: file?.buffer, filename: file?.originalname, priceBuffer: prices?.buffer, priceFilename: prices?.originalname }));
}));

router.post('/boq/order', can('sales.order.punch'), boqUpload, asyncHandler(async (req, res) => {
  await assertPanelBoqPlant();
  const file = fileOf(req, 'file'); const prices = fileOf(req, 'prices');
  if (!file?.buffer?.length) return noFile(res, 'Choose the BOQ workbook (.xlsx).');
  sheetsOnly(file, 'The BOQ'); sheetsOnly(prices, 'The price list');
  const body = parseJson(req.body.data, {});
  const result = await inTransaction((session) => po.createOrderFromBoq({ buffer: file.buffer, filename: file.originalname, priceBuffer: prices?.buffer, priceFilename: prices?.originalname, body, actor: req.user, session }));
  const o = result.order;
  /* Panels already built to an approved BOM take it at once (round 120) — after the order is saved,
     and never at the cost of the order: a failure here leaves the lines for "Make BOMs". */
  const boms = await po.makePanelBoms({ soId: o._id, actor: req.user, onlyExisting: true }).then((r) => r.summary).catch(() => null);
  created(res, { _id: o._id, number: o.number, lines: o.lines?.length || 0, subTotal: o.subTotal, discountTotal: o.discountTotal, taxTotal: o.taxTotal, grandTotal: o.grandTotal, boms });
}));

/* An order's prices from the customer's price list (round 118): read and compared, then applied —
   a draft is edited, a confirmed order amended (with its reason). The same permission as editing
   or amending the order on the sales order screen. */
router.post('/orders/:soId/prices/preview', can('sales.order.edit'), upload, asyncHandler(async (req, res) => {
  if (!req.file?.buffer?.length) return noFile(res, 'Choose the price list (.xlsx).');
  sheetsOnly(req.file, 'The price list');
  ok(res, await po.previewOrderPrices({ soId: req.params.soId, buffer: req.file.buffer, filename: req.file.originalname }));
}));
router.post('/orders/:soId/prices', can('sales.order.edit'), upload, asyncHandler(async (req, res) => {
  sheetsOnly(req.file, 'The price list');
  const body = req.file ? parseJson(req.body.data, {}) : (req.body || {});
  ok(res, await po.applyOrderPrices({ soId: req.params.soId, lines: body.lines, discountPercent: body.discountPercent, updatedAt: body.updatedAt, reason: body.reason, customerReference: body.customerReference,
    priceBuffer: req.file?.buffer, priceFilename: req.file?.originalname, actor: req.user }));
}));

/* Deleting an order with its work orders (round 121): the preview — what it touches, what stops it —
   then the deletion, with the order number typed to confirm. Cancelling the order is Sales'
   (sales.order.cancel); cancelling its work orders is Production's (production.cancel): both. */
router.get('/orders/:soId/removal', can('sales.order.cancel'), guard('production.cancel', 'production.delete'), asyncHandler(async (req, res) => {
  ok(res, await removal.removalPlan(req.params.soId));
}));
router.post('/orders/:soId/remove', can('sales.order.cancel'), guard('production.cancel', 'production.delete'), asyncHandler(async (req, res) => {
  ok(res, await removal.removeOrder({ soId: req.params.soId, confirm: req.body?.confirm, reason: req.body?.reason, actor: req.user }));
}));

/* Every open work order's purchase requisition in one act (round 118) — who raises them from the
   shortage list today: the store. */
router.post('/orders/:soId/requisitions', guard('inventory.create', 'inventory.update'), asyncHandler(async (req, res) => {
  ok(res, await po.raiseOrderRequisitions({ soId: req.params.soId, lineIds: req.body?.lineIds, send: req.body?.send === true, assignTo: req.body?.assignTo, note: req.body?.note, actor: req.user }));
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

router.post('/orders/:soId/materials/suggest', matchDesk, asyncHandler(async (req, res) => {
  const result = await po.orderMaterials(req.params.soId, { ai: true });
  ok(res, result.materials.filter(r => !r.matched));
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

