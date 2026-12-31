import { raiseRequisition } from '../../services/mrpRequest.js';
import { Router } from 'express';
import { pipeline } from 'node:stream/promises';
import { contentDisposition } from '../../services/documents/fileInspection.js';
import mongoose from 'mongoose';
import XLSX from 'xlsx';
import { crudRouter } from '../crudFactory.js';
import {
  Bom, WorkOrder, MaterialIssue, ProductionEntry, JobCard, Machine, Shift,
  DowntimeReason, Item, Uom, StockBalance, DesignPackage, DesignRevision,
  SalesOrder, MaterialRequest
} from '../../models/index.js';
import { authenticate, requirePermission, requireAnyRole } from '../../middleware/auth.js';
import { idempotent } from '../../middleware/idempotency.js';
import { upload } from '../../middleware/upload.js';
import { asyncHandler, ok, created } from '../../utils/http.js';
import { badRequest, conflict, notFound } from '../../utils/errors.js';
import { round2 } from '../../utils/totals.js';
import { nextNumber, numberFromSalesOrder } from '../../services/numberSeries.js';
import { withTransaction } from '../../config/db.js';
import { canReleaseWorkOrderStatus, retireWorkOrderApproval } from '../../services/woApproval.js';
import { postMovementLine, postOutbound, consumeReservation, availableQty, availableQtyMany, reserveStock, releaseReservation } from '../../services/stockService.js';
import fg from '../../services/finishedGoods.js';
import fgAuto from '../../services/fgAutoRelease.js';
import wod from '../../services/workOrderDesign.js';
import woh from '../../services/workOrderHandoff.js';
import pf from '../../services/plantFlow.js';
import { store as storeFile } from '../../services/salesFiles.js';
import rev from '../../services/bomRevision.js';
import costing from '../../services/costing.js';
import { announceAsync } from '../../services/notificationCentre.js';
import { submitDocument, decideDocument, assertReadyToPost } from '../../services/documentFlow.js';
import { recordAudit } from '../../services/audit.js';
import { syncJobFromWorkOrders, createQcForCompletedWorkOrder } from '../../services/salesJobWorkflow.js';
import { explodeBom, componentRows, problemText, quantityProblem, q6 } from '../../services/bomRequirement.js';
import { linePlan, planText, bomUsable, reconcileWorkOrder } from '../../services/woMaterialPlan.js';
import { componentFigures, syncConsumed, loadHoldings, chargedRate, drawDown } from '../../services/woMaterialCost.js';
import { allocateAvailability } from '../../services/woAvailability.js';
import { runRateFor, outputValue, absorbedSoFar, scrapStoreFor } from '../../services/woOutputCost.js';

const router = Router();

router.use('/machines', crudRouter({
  model: Machine, module: 'production', entityType: 'Machine',
  searchable: ['code', 'name', 'serialNo'], filters: ['status', 'workCenter'],
  populate: [{ path: 'workCenter', select: 'code name' }]
}));
router.use('/shifts', crudRouter({ model: Shift, module: 'production', entityType: 'Shift', searchable: ['code', 'name'] }));
router.use('/downtime-reasons', crudRouter({ model: DowntimeReason, module: 'production', entityType: 'DowntimeReason', searchable: ['code', 'label'] }));

/* ------------------------------------- BOM ------------------------------------- */

function estimateBomCost(bom, itemCostMap) {
  let material = 0;
  for (const c of bom.components || []) {
    const cost = itemCostMap.get(String(c.item)) || 0;
    material = round2(material + cost * (c.quantity || 0) * (1 + (c.scrapPct || 0) / 100));
  }
  let operation = 0;
  for (const op of bom.operations || []) {
    const minutes = (op.setupMinutes || 0) + (op.runMinutesPerUnit || 0) * (bom.quantity || 1);
    operation = round2(operation + (minutes / 60) * (op.costPerHour || 0));
  }
  return { material, operation };
}

router.use('/boms', crudRouter({
  model: Bom, module: 'production', entityType: 'Bom',
  searchable: ['code', 'number', 'customerName', 'customerCode', 'salesOrderNumber'], filters: ['item', 'status', 'kind', 'isDefault', 'customer'],
  populate: [{ path: 'item', select: 'sku name' }],
  detailPopulate: [
    { path: 'components.item', select: 'sku name type' },
    { path: 'components.alternatives', select: 'sku name' },
    { path: 'operations.workCenter', select: 'code name' },
    { path: 'operations.machine', select: 'code name' }
  ],
  /* The same rules as Production › Bills of material › New BOM (services/bomEngineering.js):
     an active, non-retired product, no BOM already in progress, never a copy of an existing one. */
  beforeCreate: async (payload) => {
    const product = mongoose.isValidObjectId(String(payload.item || ''))
      ? await Item.findById(payload.item).select('sku isProduct isManufactured productStatus isActive').lean()
      : null;
    if (!product) throw badRequest('Choose the product this BOM makes.');
    const be = await import('../../services/bomEngineering.js');
    await be.assertCanStartBom(product);
    const { fingerprint, findIdenticalBom } = await import('../../services/bomNumbering.js');
    const same = await findIdenticalBom({ item: product._id, components: payload.components || [] });
    if (same) throw conflict(`These components are identical to ${same.number || same.code} v${same.version}. Nothing new to save.`, { bomId: same._id });
    payload.fingerprint = fingerprint(payload.components || []);
    /* A new BOM is a draft until it is approved, whatever the request says. */
    payload.status = 'DRAFT';
    payload.isDefault = false;
    const latest = await Bom.findOne({ item: payload.item }).sort({ version: -1 }).lean();
    payload.version = (latest?.version || 0) + 1;
    if (!payload.code) payload.code = latest?.code || `BOM-${product.sku}`;
  },
  afterCreate: async (doc, req) => {
    const product = await Item.findById(doc.item).select('sku isProduct isManufactured').lean();
    await (await import('../../services/bomEngineering.js')).markBuilt(product, req.user);
  },
  /*
   * The rule the whole revision scheme rests on: an approved BOM is never
   * edited. `assertEditable` also catches PENDING (an approver reading one
   * thing while it changes under them) and OBSOLETE, and its refusals say what
   * to do instead rather than just that the door is shut.
   */
  beforeUpdate: async (doc) => { rev.assertEditable(doc); },
  extend: (r) => {
    r.post('/:id/submit', requirePermission('production.create'), asyncHandler(async (req, res) => {
      const doc = await Bom.findById(req.params.id);
      if (!doc) throw notFound('BOM not found');
      const items = await Item.find({ _id: { $in: doc.components.map((c) => c.item) } }).select('movingAverageCost standardCost').lean();
      const costMap = new Map(items.map((i) => [String(i._id), i.movingAverageCost || i.standardCost || 0]));
      const est = estimateBomCost(doc, costMap);
      doc.estimatedMaterialCost = est.material;
      doc.estimatedOperationCost = est.operation;
      await doc.save();
      const out = await submitDocument({ doc, module: 'production', entityType: 'Bom', amountField: 'estimatedMaterialCost', user: req.user });
      announceAsync('Bom.submitted', out.doc, { actor: req.user });
      ok(res, out.doc, { approvalRequired: out.required });
    }));

    r.post('/:id/decision', requirePermission('production.approve', 'approvals.approve'), asyncHandler(async (req, res) => {
      const doc = await Bom.findById(req.params.id);
      if (!doc) throw notFound('BOM not found');
      const out = await decideDocument({ doc, module: 'production', entityType: 'Bom', action: req.body.action, comment: req.body.comment, user: req.user });
      /* Approved: attach it to the work orders it was uploaded for. */
      const attachedTo = out.doc.status === 'APPROVED'
        ? await (await import('../../services/engineeringApproval.js')).afterApproval({ entityType: 'Bom', entityId: out.doc._id, actor: req.user })
        : [];
      ok(res, out.doc, { approvalStatus: out.request.status, attachedTo });
    }));

    /* ---------------------------- Revisions ---------------------------- *
     * Changing an approved BOM means creating the next revision, not editing
     * this one. Work orders raised against v3 are still measured by v3, so
     * editing it in place would silently restate material already issued.
     * ------------------------------------------------------------------- */

    r.post('/:id/revise', requirePermission('production.create'), asyncHandler(async (req, res) => {
      const revision = await rev.createRevision({
        bom: req.params.id,
        changeReason: req.body.changeReason,
        actor: req.user
      });
      created(res, revision);
    }));

    /** What an approver is being asked to agree to: the computed diff, not a description of it. */
    r.get('/:id/revision-summary', requirePermission('production.read'), asyncHandler(async (req, res) =>
      ok(res, await rev.revisionSummary(req.params.id))));

    /** Only a management-approved revision may become the active standard BOM. */
    r.post('/:id/activate', requirePermission('production.approve'), asyncHandler(async (req, res) => {
      const out = await rev.activateRevision({
        bom: req.params.id,
        effectiveFrom: req.body.effectiveFrom,
        actor: req.user
      });
      announceAsync('Bom.activated', out.bom, { actor: req.user });
      ok(res, out);
    }));

    r.get('/history/:itemId', requirePermission('production.read'), asyncHandler(async (req, res) =>
      ok(res, await rev.revisionHistory(req.params.itemId))));

    /* ------------------------ Download approval ------------------------- *
     * A BOM is the complete recipe for a product — every component, every
     * quantity, every supplier's part. It is the most valuable document the
     * plant holds and it leaves the building on a USB stick as easily as
     * anything else.
     *
     * So downloading one is a request, not a link. The request is recorded with
     * who asked and why; management releases it. That does not stop anyone
     * determined, and it is not meant to: it means an export is a deliberate
     * act with a name attached rather than an unremarkable click, which is the
     * difference between an incident that can be investigated and one nobody
     * notices.
     * ------------------------------------------------------------------- */

    r.post('/:id/download-request', requirePermission('production.read'), asyncHandler(async (req, res) => {
      const doc = await Bom.findById(req.params.id).populate('item', 'sku name');
      if (!doc) throw notFound('BOM not found');
      if (!req.body.reason?.trim()) {
        throw badRequest('A download request needs a reason. It is what management is approving.');
      }

      const request = await submitDocument({
        doc,
        module: 'production',
        entityType: 'BomDownload',
        user: req.user,
        meta: { bom: doc._id, reason: req.body.reason.trim(), format: req.body.format || 'xlsx' }
      });

      await recordAudit({
        action: 'SUBMIT', module: 'production', entityType: 'BomDownload',
        entityId: doc._id, entityNumber: doc.code, actor: req.user, ip: req.ip,
        message: `Download requested for ${doc.item?.sku || doc.code} v${doc.version} — ${req.body.reason.trim()}`
      });

      announceAsync('Bom.downloadRequested', doc, { actor: req.user, reason: req.body.reason });
      created(res, { requested: true, approvalRequired: request.required });
    }));

    /**
     * The release. Only reachable once the request is approved, and the export
     * itself is audited separately from the request — approval and collection
     * are different events and an auditor wants both.
     */
    /*
     * `production.approve` alone. The first version of this guard read
     * `('production.export', 'production.approve')` — and the permission doctor
     * refused it, correctly: these guards are any-of, `export` is granted
     * broadly for reports, and listing it here would have meant anyone who can
     * export a report can pull a complete BOM. The gate would have been
     * decorative from the day it shipped.
     */
    r.get('/:id/download', requirePermission('production.approve'), asyncHandler(async (req, res) => {
      const doc = await Bom.findById(req.params.id)
        .populate('item', 'sku name')
        .populate('components.item', 'sku name')
        .populate('components.uom', 'code')
        .lean();
      if (!doc) throw notFound('BOM not found');

      await recordAudit({
        action: 'EXPORT', module: 'production', entityType: 'Bom',
        entityId: doc._id, entityNumber: doc.code, actor: req.user, ip: req.ip,
        message: `BOM exported — ${doc.item?.sku} v${doc.version}, ${doc.components?.length || 0} components`
      });

      ok(res, {
        code: doc.code,
        version: doc.version,
        item: doc.item,
        components: (doc.components || []).map((c) => ({
          sku: c.item?.sku, name: c.item?.name,
          quantity: c.quantity, uom: c.uom?.code, scrapPct: c.scrapPct
        }))
      });
    }));

    /* ----------------------------- Costing ----------------------------- *
     * Derived on demand, never stored until somebody approves it. A stored
     * cost is wrong the day a copper rate moves.
     * ------------------------------------------------------------------- */

    r.post('/:id/cost-sheet', requirePermission('production.read'), asyncHandler(async (req, res) =>
      ok(res, await costing.buildCostSheet({
        bom: req.params.id,
        quantity: Number(req.body.quantity) || 1,
        additional: req.body.additional || [],
        marginPct: req.body.marginPct
      }))));

    /*
     * The one write in costing, and the moment cost becomes a price. Needs
     * `production.approve`: setting what a product sells for is a management
     * decision, not a calculation somebody can save.
     */
    r.post('/:id/cost-sheet/apply', requirePermission('production.approve'), asyncHandler(async (req, res) => {
      const sheet = await costing.buildCostSheet({
        bom: req.params.id,
        quantity: Number(req.body.quantity) || 1,
        additional: req.body.additional || [],
        marginPct: req.body.marginPct
      });
      ok(res, await costing.applyCostSheet({ sheet, actor: req.user, reason: req.body.reason }));
    }));

    /**
     * Imports components from CSV or XLSX.
     * Expected headers: sku, quantity, uom, scrapPct, alternatives (pipe separated), operationSeq
     * Unknown SKUs are reported back rather than silently skipped.
     */
    r.post('/:id/import', requirePermission('production.import', 'production.update'), upload.single('file'), asyncHandler(async (req, res) => {
      const bom = await Bom.findById(req.params.id);
      if (!bom) throw notFound('BOM not found');
      if (bom.status === 'APPROVED') throw conflict('An approved BOM is locked. Create a new version before importing.');
      if (!req.file) throw badRequest('Attach a .csv or .xlsx file');

      const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
      const sheet = wb.Sheets[wb.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });
      if (!rows.length) throw badRequest('The file has no data rows');

      const skus = rows.map((r) => String(r.sku || r.SKU || r.Sku || '').trim().toUpperCase()).filter(Boolean);
      const items = await Item.find({ sku: { $in: skus } }).lean();
      const bySku = new Map(items.map((i) => [i.sku, i]));
      const uoms = await Uom.find().lean();
      const byUom = new Map(uoms.map((u) => [u.code, u._id]));

      const components = [];
      const errors = [];
      rows.forEach((row, idx) => {
        const sku = String(row.sku || row.SKU || row.Sku || '').trim().toUpperCase();
        if (!sku) return;
        const item = bySku.get(sku);
        if (!item) { errors.push({ row: idx + 2, sku, message: 'SKU not found in the item master' }); return; }
        const quantity = Number(row.quantity ?? row.qty ?? row.Quantity ?? 0);
        if (!(quantity > 0)) { errors.push({ row: idx + 2, sku, message: 'Quantity must be greater than zero' }); return; }
        const altSkus = String(row.alternatives || '').split('|').map((s) => s.trim().toUpperCase()).filter(Boolean);
        components.push({
          item: item._id,
          quantity,
          uom: byUom.get(String(row.uom || '').trim().toUpperCase()) || item.uom,
          scrapPct: Number(row.scrapPct ?? row.scrap ?? 0),
          alternatives: altSkus.map((s) => bySku.get(s)?._id).filter(Boolean),
          operationSeq: row.operationSeq ? Number(row.operationSeq) : undefined,
          remarks: row.remarks || undefined
        });
      });

      if (req.query.mode === 'replace') bom.components = components;
      else bom.components.push(...components);
      bom.importSource = req.file.originalname;
      bom.updatedBy = req.user._id;
      await bom.save();

      await recordAudit({
        action: 'IMPORT', module: 'production', entityType: 'Bom', entityId: bom._id, entityNumber: bom.code,
        actor: req.user, message: `Imported ${components.length} component(s) from ${req.file.originalname}; ${errors.length} row(s) rejected`
      });

      ok(res, { imported: components.length, rejected: errors, bom }, { fileName: req.file.originalname, totalRows: rows.length });
    }));

    /* The BOM page's cost: each line at the BOM's own rate (else the item's), routing, and the
       other charges Design / costing set on it — per unit made (services/costing.js). It used to
       send { material, total, breakdown } to a page that reads materialCost / unitCost / lineCost,
       so it always showed ₹0.00. */
    r.get('/:id/cost', requirePermission('production.read'), asyncHandler(async (req, res) =>
      ok(res, await costing.bomRolledUp(req.params.id))));

    /* Design / costing: the other charges on this BOM — labour, overhead, transport, packing, testing… */
    r.put('/:id/cost-heads', requirePermission('design.update', 'costing.update'), asyncHandler(async (req, res) =>
      ok(res, await costing.setBomCostHeads({ bomId: req.params.id, heads: req.body?.heads, actor: req.user }))));
  }
}));

/* --------------------------------- Work orders --------------------------------- */

/* Where a BOM version or drawing revision has been used (services/whereUsed.js). */
router.get('/where-used', authenticate, requirePermission('production.read', 'design.read'), asyncHandler(async (req, res) =>
  ok(res, await (await import('../../services/whereUsed.js')).whereUsed(req.query))));

router.post('/work-orders/from-bom', authenticate, requirePermission('production.create'), asyncHandler(async (req, res) => {
  const { quantity, plannedStart, plannedEnd, salesOrder, salesOrderLine, priority, warehouseSource, warehouseTarget, designApprovalRequired } = req.body;
  /* The BOM page has always sent `bom`; `bomId` is the documented name. Either works. */
  const bomId = req.body.bomId || req.body.bom;
  if (!mongoose.isValidObjectId(String(bomId || ''))) throw badRequest('Choose the BOM the work order is made from.');
  const bom = await Bom.findById(bomId).lean();
  if (!bom) throw badRequest('BOM not found');
  if (bom.status !== 'APPROVED') throw conflict('Only an approved BOM can drive a work order');
  const qty = Number(quantity);
  if (!(qty > 0)) throw badRequest('Work order quantity must be greater than zero');
  const product = await Item.findById(bom.item).select('uom').populate('uom', 'code decimals').lean();
  const qtyProblem = quantityProblem(quantity, product?.uom);
  if (qtyProblem) throw badRequest(`Work order quantity ${qtyProblem}.`);

  /* Scaled exactly, with unit conversion (services/bomRequirement.js) — the same explosion as every other path. */
  const exploded = await explodeBom(bom, qty);
  if (!exploded.ok) throw conflict(problemText(exploded, `BOM ${bom.code} v${bom.version} cannot be scaled to ${qty}`), { problems: exploded.problems });
  /* Share the sales order's running number when the work order has one (WO/2026/00031 for
     SO/2026/00031); a work order raised without an order keeps the ordinary running number. */
  const fromBomSoNumber = salesOrder
    ? (await mongoose.model('SalesOrder').findById(salesOrder).select('number').lean())?.number
    : null;
  const wo = await (await import('../../services/productSerials.js')).saveWorkOrderWithSerials({
    number: await numberFromSalesOrder('WorkOrder', fromBomSoNumber),
    item: bom.item,
    bom: bom._id,
    bomVersion: bom.version,
    salesOrder: salesOrder || undefined,
    salesOrderLine: salesOrderLine || undefined,
    quantity: qty,
    priority: priority || 'NORMAL',
    plannedStart, plannedEnd,
    warehouseSource, warehouseTarget,
    designApprovalRequired: designApprovalRequired !== false,
    components: componentRows(exploded),
    operations: bom.operations.map((op) => ({
      seq: op.seq, name: op.name, workCenter: op.workCenter, machine: op.machine,
      plannedMinutes: round2((op.setupMinutes || 0) + (op.runMinutesPerUnit || 0) * qty),
      inspectionRequired: op.inspectionRequired,
      status: 'PENDING'
    })),
    createdBy: req.user._id
  },req.user);

  await recordAudit({ action: 'CREATE', module: 'production', entityType: 'WorkOrder', entityId: wo._id, entityNumber: wo.number, actor: req.user, message: `Created from BOM ${bom.code} v${bom.version}` });
  /* Raised for an order: into that order line's package (the line is the one of this product). */
  if (wo.salesOrder) {
    const op = await (await import('../../services/orderPackages.js')).linkWorkOrderSafe(wo, { actor: req.user });
    if (op) { wo.orderPackage = op._id; wo.packageRef = op.ref; }
  }
  created(res, wo);
}));

// Approved order-level references visible only through a scoped WO. Engineering approval
// and the existing drawings-to-work-order revision action remain separate.
async function orderOfWorkOrder(id) {
  if (!mongoose.isValidObjectId(id)) throw notFound('Work order not found.');
  const wo = await WorkOrder.findById(id).select('salesOrder plant').lean();
  if (!wo) throw notFound('Work order not found.');
  if (!wo.salesOrder) return null;
  const so = await mongoose.model('SalesOrder').findById(wo.salesOrder).select('plant status').lean();
  if (!so || String(so.plant || '') !== String(wo.plant || '') || so.status === 'CANCELLED') throw notFound('Linked sales order not available.');
  return so._id;
}
router.get('/work-orders/:id/approved-order-documents', authenticate, requirePermission('production.read'), asyncHandler(async (req, res) => {
  const order = await orderOfWorkOrder(req.params.id);
  if (!order) return ok(res, []);
  const { approvedOrderDocuments } = await import('../../services/documents/businessDocuments.js');
  const docs = await approvedOrderDocuments(order);
  ok(res, docs.map(d => ({ _id: d._id, title: d.title, docType: d.docType, version: d.version, sourceVersion: d.carriedFrom?.version || null, sourceNumber: d.carriedFrom?.entityNumber || null, approvedAt: d.approval?.at, file: { name: d.file.name }, url: '/production/work-orders/' + req.params.id + '/approved-order-documents/' + d._id + '/file' })));
}));
router.get('/work-orders/:id/approved-order-documents/:docId/file', authenticate, requirePermission('production.read'), asyncHandler(async (req, res) => {
  const order = await orderOfWorkOrder(req.params.id);
  if (!order) throw notFound('Linked sales order not available.');
  const { openDocumentFile } = await import('../../services/documents/businessDocuments.js');
  const f = await openDocumentFile({ entityType: 'SalesOrder', entityId: order, docId: req.params.docId, actor: req.user, approvedOnly: true });
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Content-Type', f.mimeType);
  res.setHeader('Content-Length', f.size);
  res.setHeader('Content-Disposition', contentDisposition(f.name, { inline: false }));
  await pipeline(f.stream(), res);
}));
router.get('/work-orders/:id/product-serials', authenticate, requirePermission('production.read'), asyncHandler(async (req,res)=>ok(res,await (await import('../../services/productSerials.js')).workOrderSerials(req.params.id))));
router.post('/work-orders/:id/product-serials', authenticate, requirePermission('production.update'), asyncHandler(async (req,res)=>ok(res,await (await import('../../services/productSerials.js')).assignWorkOrderSerials({id:req.params.id,serialIds:req.body?.serialIds,actor:req.user}))));
router.use('/work-orders', crudRouter({
  model: WorkOrder, module: 'production', entityType: 'WorkOrder',
  beforeRead: async doc => {
    const { isWaiting } = await import('../../middleware/designHandover.js');
    doc.withDesign = await isWaiting(doc);
  },
  createDocument:async(payload,req)=>(await import('../../services/productSerials.js')).saveWorkOrderWithSerials(payload,req.user),
  searchable: ['number'], filters: ['status', 'priority', 'item', 'salesOrder'],
  populate: [{ path: 'item', select: 'sku name' }],
  detailPopulate: [
    { path: 'components.item', select: 'sku name uom' },
    { path: 'operations.workCenter', select: 'code name' },
    { path: 'operations.machine', select: 'code name status' },
    { path: 'bom', select: 'code version status' },
    { path: 'designPackage' }
  ],
  numberField: 'number',
  beforeUpdate: async (doc, body = {}) => {
    if (['RELEASED', 'COMPLETED', 'CLOSED'].includes(doc.status)) throw conflict(`A ${doc.status.toLowerCase()} work order cannot be edited`);
    /*
     * The BOM, its approval and the release / dispatch stamps have their own
     * endpoints (attach, revise-and-approve, approve, release, dispatch). A
     * generic edit changing them would put unapproved components under an
     * approved BOM. A form that saves the record back unchanged is fine.
     */
    const compsKey = (list) => JSON.stringify((list || []).map((c) => [String(c.item?._id ?? c.item ?? ''), Number(c.requiredQty || 0)]));
    const guarded = ['bom', 'bomVersion', 'bomApprovedAt', 'bomApprovedBy', 'designRevision', 'designApprovedAt', 'designApprovedRevisionNo',
      'releasedToProductionAt', 'productionStage', 'shipment', 'dispatchedAt', 'qcApprovedAt', 'invoice'];
    for (const f of guarded) {
      if (!Object.hasOwn(body, f)) continue;
      const cur = doc[f];
      const same = cur instanceof Date || body[f] instanceof Date || /At$/.test(f)
        ? String(cur ? new Date(cur).getTime() : '') === String(body[f] ? new Date(body[f]).getTime() : '')
        : String(cur?._id ?? cur ?? '') === String(body[f]?._id ?? body[f] ?? '');
      if (!same) throw conflict(`${f} is set by its own step (attach / approve / release / dispatch), not by editing the work order.`);
      delete body[f];
    }
    /*
     * Cost and the running counts are written by the postings that cause them (issue, return, wastage, output,
     * release, dispatch). An edit used to be able to set them: {"materialCost":1,"producedQty":0} on a running
     * work order was saved, and the next output posting valued finished goods from it.
     */
    const counted = ['materialCost', 'operationCost', 'totalCost', 'fgValueAbsorbed', 'producedQty', 'scrapQty', 'reworkQty',
      'releasedToFgQty', 'dispatchedQty', 'wastage', 'engineeringHistory', 'designUpdateAvailable'];
    for (const f of counted) {
      if (!Object.hasOwn(body, f)) continue;
      const same = JSON.stringify(body[f] ?? null) === JSON.stringify(doc.toObject()[f] ?? null) || Number(body[f]) === Number(doc[f]);
      if (!same) throw conflict(`${f} is kept by the postings (issue, return, wastage, output, dispatch) — it cannot be edited.`);
      delete body[f];
    }
    if (Object.hasOwn(body, 'components')) {
      if (compsKey(body.components) !== compsKey(doc.components)) {
        throw conflict('The BOM lines change through a BOM revision that is approved, not by editing the work order.');
      }
      delete body.components;
    }
    /*
     * Quantity drives every component's requirement. Changed by an edit, the
     * components kept the old figures and the work order silently asked for the
     * wrong amount of everything. With a BOM exploded on it, the quantity stays;
     * a different quantity is a split (another work order on the line) or a new one.
     */
    const serials=await mongoose.model('ProductSerial').exists({workOrder:doc._id,state:{$ne:'VOID'}});
    if(serials&&['quantity','item','salesOrder','salesOrderLine','plant'].some(k=>Object.hasOwn(body,k)&&String(body[k]?._id??body[k]??'')!==String(doc[k]?._id??doc[k]??'')))throw conflict('This Work Order already has product serials. Use an approved split or reconciliation; do not edit its identity or quantity.');
    if (Object.hasOwn(body, 'quantity') && Number(body.quantity) !== Number(doc.quantity)) {
      if ((doc.components || []).length) {
        throw conflict(`${doc.number}'s material is worked out for ${doc.quantity}. To make a different quantity, open another work order on the order line (split) or cancel this one and raise a new one — editing the number would leave every component at the old figure.`);
      }
      const p = await Item.findById(doc.item).select('uom').populate('uom', 'code decimals').lean();
      const problem = quantityProblem(body.quantity, p?.uom);
      if (problem) throw badRequest(`Work order quantity ${problem}.`);
      if (doc.salesOrder && doc.salesOrderLine) {
        const so = await mongoose.model('SalesOrder').findById(doc.salesOrder).select('lines._id lines.quantity').lean();
        const line = so?.lines?.find((l) => String(l._id) === String(doc.salesOrderLine));
        if (line) {
          const plan = await linePlan(so._id, line);
          const others = q6(plan.planned - Number(doc.quantity || 0));
          if (Number(body.quantity) + others > Number(line.quantity) + 1e-9) {
            throw conflict(`The order line is for ${line.quantity}; the other work orders on it already take ${others} (${planText(plan)}).`);
          }
        }
      }
    }
  },
  extend: (r) => {
    r.get('/:id/material-availability', requirePermission('production.read'), asyncHandler(async (req, res) => {
      const wo = await WorkOrder.findById(req.params.id).populate('components.item', 'sku name').lean();
      if (!wo) throw notFound('Work order not found');
      const rows = [];
      /* One stock read for every component (it was two queries per component, one after another —
         98 for a 48-item panel; round 117). The same figures as availableQty. */
      const stock = await availableQtyMany(wo.components.map((c) => c.item?._id || c.item), wo.warehouseSource);
      rows.push(...allocateAvailability(wo.components, stock));
      ok(res, rows, { shortages: rows.filter((x) => x.shortage > 0).length });
    }));

    // Compatibility for old clients: no separate approval is created.
    r.post('/:id/submit', requirePermission('production.create'), asyncHandler(async (req, res) => {
      const doc = await WorkOrder.findById(req.params.id);
      if (!doc) throw notFound('Work order not found');
      if (!canReleaseWorkOrderStatus(doc.status)) throw conflict('This work order cannot be released in its current state');
      ok(res, doc, { approvalRequired: false });
    }));

    r.post('/:id/decision', requirePermission('production.approve', 'approvals.approve'), asyncHandler(async (req, res) => {
      throw conflict('Separate work order approvals are retired. Use Release to production.');
    }));

    /**
     * Release gate. All prerequisites are checked server-side:
     * BOM approval and design approval when required; no separate WO approval.
     */
    /* Releasing is planning (production.create / approve), not floor work (round 99). */
    r.post('/:id/release', requirePermission('production.approve', 'production.create'), asyncHandler(async (req, res) => {
      const wo = await WorkOrder.findById(req.params.id);
      if (!wo) throw notFound('Work order not found');
      if (wo.status === 'RELEASED') throw conflict('This work order is already released');
      if (!canReleaseWorkOrderStatus(wo.status)) throw conflict(`Work order is ${wo.status.toLowerCase()} — it cannot be released in this state`);
      /* Order-to-cash: costing approved, engineering frozen, handed over and planned (O2C-304..401). */
      const gates = await import('../../services/o2c/gates.js');
      await gates.assertReleasable(wo);
      const parallelDesign = await gates.parallelDesignForOrder(wo.salesOrder);

      const blockers = [];

      const bom = await Bom.findById(wo.bom).lean();
      const usable = bomUsable(bom, wo);
      if (!usable.ok) blockers.push(usable.reason || 'The BOM is not approved');
      /* Same reconciliation as the workflow's move to production: the requirement must match the locked revision. */
      if (usable.ok) {
        const recon = await reconcileWorkOrder(wo._id, { actor: req.user, persist: false });
        blockers.push(...recon.blockers);
      }

      if (wo.designApprovalRequired) {
        if (!wo.designPackage) {
          blockers.push('No design package is attached to this work order');
        } else {
          const pkg = await DesignPackage.findById(wo.designPackage).lean();
          const rev = pkg?.currentRevision ? await DesignRevision.findById(pkg.currentRevision).lean() : null;
          if (!rev) blockers.push('The design package has no current revision');
          else if (rev.status !== 'APPROVED') blockers.push(`Design revision ${rev.revisionNo} is ${rev.status.toLowerCase().replace(/_/g, ' ')}`);
        }
      }

      if (req.body.checkMaterial !== false) {
        for (const c of wo.components) {
          const avail = await availableQty(c.item, wo.warehouseSource);
          const owed = q6(c.requiredQty - (c.issuedQty || 0) + (c.returnedQty || 0));
          if (avail.free < owed) {
            const item = await Item.findById(c.item).select('sku').lean();
            blockers.push(`Short on ${item?.sku || c.item}: need ${owed}, free ${avail.free}`);
          }
        }
      }

      if (blockers.length) {
        throw conflict('This work order cannot be released yet', { blockers });
      }

      const released = await withTransaction(async (session) => {
      const fresh = await WorkOrder.findById(wo._id).session(session);
      if (!fresh || !canReleaseWorkOrderStatus(fresh.status)) throw conflict('Work order status changed; refresh before release');
      if (fresh.updatedAt?.getTime() !== wo.updatedAt?.getTime()) throw conflict('Work order changed during release; refresh and retry');
      for (const c of fresh.components) {
        const owed = q6(c.requiredQty - (c.issuedQty || 0) + (c.returnedQty || 0));
        if (!(owed > 0)) continue;
        await reserveStock({
          item: c.item, warehouse: fresh.warehouseSource, quantity: owed,
          referenceType: 'WorkOrder', referenceId: fresh._id, referenceNumber: fresh.number
        }, session);
      }

      await retireWorkOrderApproval(fresh, req.user, session);
      fresh.status = 'RELEASED';
      fresh.releasedAt = new Date();
      fresh.releasedBy = req.user._id;
      await fresh.save({ session });
      await recordAudit({ action: 'RELEASE', module: 'production', entityType: 'WorkOrder', entityId: fresh._id, entityNumber: fresh.number, actor: req.user, message: 'Released to the shop floor' + (parallelDesign ? ' (temporary parallel Design mode; BOM and drawing requirements checked)' : '') }, session);
      return fresh;
      });
      ok(res, released);
    }));

    /*
     * This route answers POST /work-orders/:id/close (the CRUD router is mounted before the
     * guarded close further down, which therefore never ran). It closed any work order — mid-build,
     * unshipped — with no check. The guarded close's readiness rule now applies here too.
     */
    r.post('/:id/close', requirePermission('production.post'), asyncHandler(async (req, res) => {
      const wo = await WorkOrder.findById(req.params.id);
      if (!wo) throw notFound('Work order not found');
      if (wo.status !== 'CANCELLED') {
        const readiness = await woh.dispatchReadiness(wo._id);
        if (!readiness.canDispatch) throw conflict(`${wo.number} cannot be closed yet:\n  · ${readiness.blockers.join('\n  · ')}`, { blockers: readiness.blockers });
      }
      await releaseReservation('WorkOrder', wo._id);
      wo.status = 'CLOSED';
      wo.actualEnd = wo.actualEnd || new Date();
      wo.totalCost = round2(wo.materialCost + wo.operationCost);
      await wo.save();
      await recordAudit({ action: 'UPDATE', module: 'production', entityType: 'WorkOrder', entityId: wo._id, entityNumber: wo.number, actor: req.user, message: 'Work order closed' });
      ok(res, wo);
    }));
  }
}));

/* ------------------------- Material issue and return --------------------------- */

router.use('/material-issues', crudRouter({
  model: MaterialIssue, module: 'production', entityType: 'MaterialIssue',
  /* Material issue is strictly a Store operation — Production can view issued records on a WO, never issue or return stock. */
  access: {
    read: ['production.read', 'inventory.read'],
    create: ['inventory.create', 'inventory.post'],
    update: ['inventory.update', 'inventory.post'],
    delete: ['inventory.delete', 'inventory.cancel'],
  },
  searchable: ['number'], filters: ['workOrder', 'direction', 'status'], numberField: 'number',
  detailPopulate: [{ path: 'lines.item', select: 'sku name' }, { path: 'workOrder', select: 'number status' }],
  beforeCreate: async (payload) => {
    const wo = await WorkOrder.findById(payload.workOrder).lean();
    if (!wo) throw badRequest('Work order not found');
    if (payload.direction !== 'RETURN' && !['RELEASED', 'PARTIAL', 'IN_PROGRESS'].includes(wo.status)) {
      throw conflict(`Material can only be issued to a released work order (this one is ${wo.status.toLowerCase()})`);
    }
    if (!payload.warehouse) payload.warehouse = wo.warehouseSource;
    /* Cost is what the ledger posts, never what the caller sends. */
    for (const l of payload.lines || []) { delete l.unitCost; delete l.batchesUsed; }
  },
  /* A posted issue is the record behind ledger entries: changing its lines afterwards makes the two disagree. */
  beforeUpdate: async (doc, body = {}) => {
    if (doc.status !== 'DRAFT') throw conflict(`${doc.number} is ${String(doc.status).toLowerCase()} — a posted issue is corrected with a return or a new issue, not edited.`);
    for (const l of body.lines || []) { delete l.unitCost; delete l.batchesUsed; }
  },
  extend: (r) => {
    r.post('/:id/post', requirePermission('inventory.post'), idempotent, asyncHandler(async (req, res) => {
      const out = await withTransaction(async (session) => {
        const mi = await MaterialIssue.findById(req.params.id).session(session);
        if (!mi) throw notFound('Material issue not found');
        assertReadyToPost(mi, 'material issue');
        const wo = await WorkOrder.findById(mi.workOrder).session(session);
        if (!wo) throw badRequest('Work order not found');

        const isReturn = mi.direction === 'RETURN';
        let materialCost = 0;
        /* Returns are credited at what the work order was charged for the material (services/woMaterialCost.js). */
        const holdings = isReturn ? await loadHoldings(wo, session) : null;

        for (const line of mi.lines) {
          /*
           * The frontend no longer posts here — both screens go through
           * /workflow/.../issue-material. This path stays for anything else that
           * calls it, and is fixed rather than left to rot: matching by item
           * alone found the first of two identical BOM lines every time, so an
           * issue meant for the second landed on the first. Prefer a line that
           * is still owed; fall back to the first only when all are full.
           */
          const twins = wo.components.filter((c) => String(c.item) === String(line.item));
          const comp =
            twins.find((c) => round2(c.requiredQty - (c.issuedQty || 0) + (c.returnedQty || 0)) > 0) ||
            twins[0];

          if (isReturn && (!comp || line.quantity > componentFigures(comp).returnable + 1e-9)) {
            throw conflict(comp
              ? `Only ${componentFigures(comp).returnable} of that component is with the work order to return.`
              : 'A return has to be against a component of the work order.');
          }
          if (!isReturn && comp) {
            const outstanding = round2(comp.requiredQty - (comp.issuedQty || 0) + (comp.returnedQty || 0));
            if (line.quantity > outstanding && !mi.overrideReason) {
              throw conflict(
                `Issuing ${line.quantity} exceeds the ${outstanding} still required for this component. Record an override reason to proceed.`,
                { itemId: String(line.item), requested: line.quantity, outstanding }
              );
            }
          }

          /* The caller's unitCost is not used: an issue goes out at the batch's cost, a return comes back at what the job was charged. */
          const held = isReturn ? holdings.get(String(comp._id)) : null;
          const rate = isReturn ? chargedRate(held, line.batchNo || '') : null;
          const ctx = {
            item: line.item, warehouse: mi.warehouse, batchNo: line.batchNo, quantity: line.quantity,
            movementType: isReturn ? 'RETURN_IN' : 'PRODUCTION_CONSUME',
            referenceType: 'MaterialIssue', referenceId: mi._id, referenceNumber: mi.number,
            user: req.user, remarks: mi.overrideReason || line.remarks
          };
          /* An issue draws FIFO across batches (or the named batch), like the workflow issue screens. */
          if (!isReturn) await consumeReservation({ referenceType: 'WorkOrder', referenceId: wo._id, item: line.item, warehouse: ctx.warehouse, quantity: line.quantity }, session);
          const outs = isReturn
            ? [await postMovementLine({ ...ctx, direction: 'IN', ...(rate != null ? { unitCost: rate } : {}) }, session)]
            : await postOutbound(ctx, session);
          const entry = { value: round2(outs.reduce((a, e) => a + (e.value || 0), 0)), unitCost: line.quantity ? round2(outs.reduce((a, e) => a + (e.value || 0), 0) / line.quantity) : 0 };
          if (isReturn) drawDown(held, line.batchNo || '', line.quantity, entry.value);

          line.unitCost = entry.unitCost;
          line.batchesUsed = outs.map((e) => ({ batchNo: e.batchNo || '', quantity: e.quantity, unitCost: e.unitCost }));
          if (comp && !line.component) line.component = comp._id;

          materialCost = round2(materialCost + entry.value * (isReturn ? -1 : 1));

          if (comp) {
            if (isReturn) comp.returnedQty = q6((comp.returnedQty || 0) + line.quantity);
            else comp.issuedQty = q6((comp.issuedQty || 0) + line.quantity);
            syncConsumed(comp);
          }
        }

        wo.materialCost = round2(wo.materialCost + materialCost);
        if (wo.status === 'RELEASED') wo.actualStart = wo.actualStart || new Date();
        await wo.save({ session });

        mi.status = 'POSTED';
        mi.postedAt = new Date();
        mi.postedBy = req.user._id;
        await mi.save({ session });

        await recordAudit({
          action: 'POST', module: 'production', entityType: 'MaterialIssue', entityId: mi._id, entityNumber: mi.number,
          actor: req.user, message: `${isReturn ? 'Returned' : 'Issued'} ${mi.lines.length} line(s)${mi.overrideReason ? ` (override: ${mi.overrideReason})` : ''}`
        }, session);

        return { materialIssue: mi, workOrder: wo };
      });
      ok(res, out);
    }));
  }
}));

/* ------------------------------ Production entries ----------------------------- */

router.use('/entries', crudRouter({
  model: ProductionEntry, module: 'production', entityType: 'ProductionEntry',
  /* The operator on the floor books output (production.update + post); the entry screen was asking for
     production.create, which the operator role never had, so output could only be booked by a planner (round 68). */
  access: { create: ['production.create', 'production.update'] },
  searchable: ['number'], filters: ['workOrder', 'machine', 'operator', 'status', 'shift'], numberField: 'number',
  populate: [{ path: 'workOrder', select: 'number item' }, { path: 'machine', select: 'code name' }],
  /* Costs on an entry are set when it posts; a posted entry is the record behind stock and cost, so it is not edited. */
  beforeCreate: async (payload) => { for (const f of ['runRate', 'runRateSource', 'runCost', 'outputValue']) delete payload[f]; },
  beforeUpdate: async (doc, body = {}) => {
    if (doc.status !== 'DRAFT') throw conflict(`${doc.number} is ${String(doc.status).toLowerCase()} — posted output is corrected with a new entry, not edited.`);
    for (const f of ['runRate', 'runRateSource', 'runCost', 'outputValue']) delete body[f];
  },
  extend: (r) => {
    /** Records output; the final operation moves finished goods into stock. */
    r.post('/:id/post', requirePermission('production.post'), idempotent, asyncHandler(async (req, res) => {
      const out = await withTransaction(async (session) => {
        const pe = await ProductionEntry.findById(req.params.id).session(session);
        if (!pe) throw notFound('Production entry not found');
        assertReadyToPost(pe, 'production entry');
        const wo = await WorkOrder.findById(pe.workOrder).session(session);
        if (!wo) throw badRequest('Work order not found');
        /*
         * IN_PROGRESS belongs here.
         *
         * `status` now follows the production stage, so a work order the floor
         * has actually started reads IN_PROGRESS — and this list, written when
         * the only states were RELEASED and PARTIAL, refused output against
         * exactly the work orders most likely to be producing it. Booking a
         * unit failed with "output can only be booked against a released
         * order" on an order that was plainly running.
         */
        if (!['RELEASED', 'PARTIAL', 'IN_PROGRESS'].includes(wo.status)) {
          throw conflict(
            `Work order is ${wo.status.toLowerCase().replace(/_/g, ' ')} — output can only be booked against one that is released or running.`
          );
        }

        /* The hourly rate comes from the machine / work centre master, not from whoever posts. */
        if (req.body?.costPerHour != null && req.body.costPerHour !== '') {
          throw badRequest('The hourly rate comes from the machine or work centre master — it cannot be sent with a posting.');
        }

        const lastSeq = wo.operations.length ? Math.max(...wo.operations.map((o) => o.seq)) : null;
        const isFinal = pe.isFinalOperation || lastSeq == null || pe.operationSeq === lastSeq;
        const op = wo.operations.find((o) => o.seq === pe.operationSeq);

        /*
         * Only the final operation's good output is the work order's output.
         *
         * Every posting used to add to producedQty, so on a two-operation routing
         * booking operation 10 for the full quantity marked the work order
         * COMPLETED with nothing in finished goods, and operation 20 could then
         * not be booked at all ("would take output to 4 against 2"). An earlier
         * operation's output is counted on that operation; the order quantity
         * still caps it. An entry naming no operation counts as output, as before.
         */
        /* An operation that is not on the routing: the posting counted for nothing and said nothing (round 68). */
        if (pe.operationSeq != null && wo.operations.length && !op) {
          throw badRequest(`Operation ${pe.operationSeq} is not on ${wo.number}'s routing (${wo.operations.map((o) => o.seq).join(', ')}). Book the output on one of its operations, or leave the operation blank to book the work order's output.`);
        }
        const isOutput = isFinal || pe.operationSeq == null;
        const totalBooked = round2((isOutput ? wo.producedQty : (op?.completedQty || 0)) + pe.okQty);
        if (totalBooked > wo.quantity) {
          throw conflict(isOutput
            ? `Booking ${pe.okQty} would take output to ${totalBooked} against an order quantity of ${wo.quantity}.`
            : `Booking ${pe.okQty} would take operation ${pe.operationSeq} to ${totalBooked} against an order quantity of ${wo.quantity}.`);
        }

        /* Stage inspection: an earlier operation marked for inspection must have passed it (O2C-502). */
        if (pe.operationSeq != null) await (await import('../../services/o2c/quality.js')).assertStageCleared(wo, { beforeSeq: pe.operationSeq });
        if (op) {
          op.completedQty = round2((op.completedQty || 0) + pe.okQty);
          op.actualMinutes = round2((op.actualMinutes || 0) + (pe.runMinutes || 0));
          op.machine = pe.machine || op.machine;
          op.operator = pe.operator || op.operator;
          op.startedAt = op.startedAt || new Date();
          if (op.completedQty >= wo.quantity) { op.status = 'DONE'; op.completedAt = new Date(); }
          else op.status = 'IN_PROGRESS';
        }

        /* Run time first, so this booking's own time is in the cost its output is valued at. */
        const run = await runRateFor({ machine: pe.machine, operationSeq: pe.operationSeq, wo }, session);
        const runCost = round2(((pe.runMinutes || 0) / 60) * run.rate);
        wo.operationCost = round2((wo.operationCost || 0) + runCost);
        pe.runRate = run.rate;
        pe.runRateSource = run.source || undefined;
        pe.runCost = runCost;

        let fgEntry = null;
        if (isFinal && pe.okQty > 0) {
          /* The cost not yet in finished goods, shared over the units still to come (services/woOutputCost.js). */
          const absorbed = await absorbedSoFar(wo, session);
          const value = outputValue({ totalCost: (wo.materialCost || 0) + wo.operationCost, absorbed, ordered: wo.quantity, producedBefore: wo.producedQty, okQty: pe.okQty });
          const unitCost = value / pe.okQty;
          /*
           * Output lands in quarantine, not in the finished goods store.
           *
           * It used to post straight to `wo.warehouseTarget` the moment an
           * operator booked the last operation — which made untested output
           * indistinguishable from tested stock, visible to dispatch and
           * sellable. Final inspection is what moves it across now; until then
           * it is built, not trusted.
           *
           * A plant with no QUARANTINE warehouse keeps the old behaviour rather
           * than failing, and `outputWarehouseFor` says so in its reason.
           */
          const destination = await fg.outputWarehouseFor(wo, { plant: pe.plant });
          fgEntry = await postMovementLine({
            item: wo.item,
            warehouse: pe.targetWarehouse || destination.warehouse || wo.warehouseTarget,
            batchNo: pe.batchNo,
            direction: 'IN',
            quantity: pe.okQty,
            unitCost,
            movementType: 'PRODUCTION_OUTPUT',
            referenceType: 'ProductionEntry', referenceId: pe._id, referenceNumber: pe.number,
            user: req.user, remarks: `Output for ${wo.number}`
          }, session);
          pe.outputValue = fgEntry.value;
          wo.fgValueAbsorbed = round2(absorbed + fgEntry.value);
        }

        /* Scrapped units go to the scrap store at no value — never into quarantine, where they read as units
           to inspect and diluted the good units' cost. No scrap store: counted on the entry, no stock posted. */
        if (pe.scrapQty > 0) {
          const scrapStore = await scrapStoreFor(pe.plant || wo.plant, session);
          if (scrapStore) {
            await postMovementLine({
              item: wo.item,
              warehouse: scrapStore._id,
              direction: 'IN',
              quantity: pe.scrapQty,
              unitCost: 0,
              movementType: 'SCRAP',
              referenceType: 'ProductionEntry', referenceId: pe._id, referenceNumber: pe.number,
              user: req.user, remarks: `Scrap booked against ${wo.number}`
            }, session);
          }
        }

        wo.scrapQty = round2(wo.scrapQty + pe.scrapQty);
        wo.reworkQty = round2(wo.reworkQty + pe.reworkQty);
        if (isOutput) {
          wo.producedQty = round2(wo.producedQty + pe.okQty);
          wo.status = wo.producedQty >= wo.quantity ? 'COMPLETED' : 'PARTIAL';
          if (wo.status === 'COMPLETED') wo.actualEnd = new Date();
        }
        wo.totalCost = round2(wo.materialCost + wo.operationCost);
        await wo.save({ session });

        pe.status = 'POSTED';
        pe.postedAt = new Date();
        await pe.save({ session });

        await recordAudit({
          action: 'POST', module: 'production', entityType: 'ProductionEntry', entityId: pe._id, entityNumber: pe.number,
          actor: req.user, message: `OK ${pe.okQty}, scrap ${pe.scrapQty}, rework ${pe.reworkQty}${isFinal ? ' — finished goods received' : ''}`
        }, session);

        return { productionEntry: pe, workOrder: wo, finishedGoodsPosted: Boolean(fgEntry) };
      });
      if (out.workOrder.job) {
        if (out.workOrder.status === 'COMPLETED') await createQcForCompletedWorkOrder(out.workOrder, req.user);
        await syncJobFromWorkOrders(out.workOrder.job, req.user);
      }
      /* An operation marked for inspection now done: its stage inspection goes to quality (O2C-502). */
      try { out.stageInspections = await (await import('../../services/o2c/quality.js')).raiseDueStageInspections(out.workOrder._id, req.user); } catch (err) { console.error('[quality] stage inspection not raised:', err.message); }
      ok(res, out);
    }));
  }
}));

router.use('/job-cards', crudRouter({
  model: JobCard, module: 'production', entityType: 'JobCard',
  searchable: ['number'], filters: ['workOrder', 'operator', 'machine', 'status'], numberField: 'number',
  extend: (r) => {
    r.post('/:id/comment', requirePermission('production.update'), asyncHandler(async (req, res) => {
      const card = await JobCard.findById(req.params.id);
      if (!card) throw notFound('Job card not found');
      card.comments.push({ by: req.user._id, at: new Date(), text: req.body.text });
      await card.save();
      ok(res, card);
    }));
  }
}));

/* ------------------------------------ MRP -------------------------------------- */

/**
 * Netting run: open sales demand + released work-order component demand
 * against free stock. Produces suggestions only — nothing is created until
 * a planner converts them.
 */
router.get('/mrp/suggestions', authenticate, requirePermission('production.read'), asyncHandler(async (req, res) => {
  const demand = new Map();
  const add = (itemId, qty, source) => {
    const key = String(itemId);
    const row = demand.get(key) || { item: key, required: 0, sources: [] };
    row.required = round2(row.required + qty);
    row.sources.push(source);
    demand.set(key, row);
  };

  // Do not hydrate full order packages or aggregate unrelated warehouse stock
  // on the default planner. Retain the existing demand rules and source order.
  const [orders, wos] = await Promise.all([
    SalesOrder.find({ status: { $in: ['APPROVED', 'PARTIAL'] } })
      .select('number lines.item lines.quantity lines.deliveredQty').lean(),
    WorkOrder.find({ status: { $in: ['APPROVED', 'RELEASED', 'PARTIAL', 'IN_PROGRESS'] } })
      .select('number components.item components.requiredQty components.issuedQty').lean(),
  ]);
  for (const so of orders) {
    for (const line of so.lines) {
      const pending = round2(line.quantity - (line.deliveredQty || 0));
      if (pending > 0) add(line.item, pending, `${so.number} (sales)`);
    }
  }

  for (const wo of wos) {
    for (const c of wo.components) {
      const pending = round2(c.requiredQty - (c.issuedQty || 0));
      if (pending > 0) add(c.item, pending, `${wo.number} (work order)`);
    }
  }

  const itemIds = Array.from(demand.keys());
  // Unlike find(), the aggregation pipeline does not cast strings to ObjectIds.
  const stockIds = itemIds.flatMap(id => mongoose.isObjectIdOrHexString(id)
    ? [new mongoose.Types.ObjectId(id), id] : [id]);
  const [items, balances] = await Promise.all([
    Item.find({ _id: { $in: itemIds } }).select('sku name type leadTimeDays reorderQty preferredSupplier').populate('preferredSupplier', 'code name').lean(),
    StockBalance.aggregate([{ $match: { item: { $in: stockIds } } }, { $group: { _id: '$item', qty: { $sum: '$quantity' }, reserved: { $sum: '$reserved' } } }])
  ]);
  const balMap = new Map(balances.map((b) => [String(b._id), b]));

  const suggestions = items.map((i) => {
    const d = demand.get(String(i._id));
    const bal = balMap.get(String(i._id)) || { qty: 0, reserved: 0 };
    const free = round2(bal.qty - (bal.reserved || 0));
    const shortage = round2(Math.max(0, d.required - free));
    return {
      item: { id: i._id, sku: i.sku, name: i.name, type: i.type },
      required: d.required, onHand: bal.qty, free, shortage,
      action: shortage <= 0 ? 'NONE' : i.type === 'FG' || i.type === 'WIP' ? 'MAKE' : 'BUY',
      suggestedQty: shortage > 0 ? Math.max(shortage, i.reorderQty || 0) : 0,
      leadTimeDays: i.leadTimeDays,
      preferredSupplier: i.preferredSupplier || null,
      sources: d.sources
    };
  }).filter((s) => s.shortage > 0);

  ok(res, suggestions, { count: suggestions.length });
}));

/** Turns selected MRP shortages into a draft material request for purchasing. */
/* A purchase requisition is the store's to raise (see workflow/routes.js). */
router.post('/mrp/create-material-request', authenticate, requirePermission('inventory.create', 'inventory.update'), asyncHandler(async (req, res) => {
  created(res, await raiseRequisition(req.body, req.user, req.get('Idempotency-Key')));
}));

/* ========================================================================== *
 * Work order design control
 *
 * Engineering uploads a drawing to a work order. A DesignPackage is created or
 * found behind it and the upload is filed as a revision — the word "package"
 * never appears on the work order screen.
 *
 * The package is kept because it is the only thing that can answer the question
 * engineering actually asks before revising a drawing: not "which work order is
 * this attached to" but "which work orders am I about to invalidate". A design
 * attached loosely to each work order in turn cannot answer it.
 * ========================================================================== */

router.post(
  '/work-orders/:id/designs',
  authenticate,
  requirePermission('design.create', 'design.update', 'production.create'),
  upload.array('files', 10),
  asyncHandler(async (req, res) => {
    if (!req.files?.length) throw badRequest('Attach at least one file.');

    const stored = [];
    for (const f of req.files) {
      const asset = await storeFile({
        buffer: f.buffer,
        filename: f.originalname,
        mimeType: f.mimetype,
        size: f.size,
        uploadedBy: req.user._id,
        folder: 'design'
      });
      stored.push({ file: asset._id, name: f.originalname, mimeType: f.mimetype, size: f.size });
    }

    const out = await wod.attachDesign({
      workOrder: req.params.id,
      files: stored,
      changeReason: req.body.changeReason,
      actor: req.user
    });
    created(res, {
      revision: out.revision.revisionNo,
      status: out.revision.status,
      approved: Boolean(out.approved),
      files: stored.length,
      package: out.package.code,
      orderPackage: out.orderPackage || null,
      engineeringStatus: out.workOrder.engineeringStatus,
      productionStage: out.workOrder.productionStage,
    });
  })
);

/**
 * Designs this work order could adopt, so engineering never has to leave the
 * screen to find one.
 *
 * Ordered by usefulness rather than date: the design for this exact product
 * first, then approved designs for anything, then the rest. An engineer
 * reaching for a drawing almost always wants the one their own product already
 * has, and making them search for it is how a second package gets created for
 * a drawing that already exists.
 */
router.get(
  '/work-orders/:id/design/candidates',
  authenticate,
  requirePermission('design.read', 'production.read'),
  asyncHandler(async (req, res) => {
    const woDoc = await WorkOrder.findById(req.params.id).select('item orderPackage customer').lean();
    if (!woDoc) throw notFound('Work order not found');

    /*
     * Only designs that can serve this work order: drawn for its product, or pinned to this very
     * work order. Designs for any product used to be offered (sorted lower), so a drawing of a
     * different product could be linked by a mis-click.
     */
    const filter = { status: { $ne: 'SUPERSEDED' }, $and: [{ $or: [{ item: woDoc.item }, { workOrder: woDoc._id }] }] };
    /* Another customer's order drawing is that customer's — not offered here (services/orderPackages.js foreignOrder). */
    filter.$and.push(woDoc.customer
      ? { $or: [{ orderPackage: { $in: [null, undefined] } }, { customer: woDoc.customer }, ...(woDoc.orderPackage ? [{ orderPackage: woDoc.orderPackage }] : [])] }
      : { orderPackage: { $in: [null, undefined] } });
    if (req.query.search) {
      const rx = new RegExp(String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$and.push({ $or: [{ code: rx }, { title: rx }, { number: rx }, { customerName: rx }, { salesOrderNumber: rx }, { packageRef: rx }] });
    }

    const rows = await mongoose.model('DesignPackage').find(filter)
      .select('code number title status item currentRevision customerName customerCode salesOrderNumber orderPackage packageRef')
      .populate('item', 'sku name')
      .populate('currentRevision', 'revisionNo status')
      .sort({ updatedAt: -1 })
      .limit(50)
      .lean();

    const mine = String(woDoc.item || '');
    const ownOrder = String(woDoc.orderPackage || '');
    /* This order's own design first, then approved library designs, then the rest. */
    const rank = (p) =>
      (ownOrder && String(p.orderPackage || '') === ownOrder ? 0 : 2) + (p.status === 'APPROVED' ? 0 : 1);

    ok(res, rows.sort((a, b) => rank(a) - rank(b)).map((p) => ({
      ...p,
      forThisProduct: String(p.item?._id || p.item || '') === mine,
      forThisOrder: Boolean(ownOrder) && String(p.orderPackage || '') === ownOrder,
    })));
  })
);

/** Adopt an existing design, without going to the Design Packages screen. */
router.post(
  '/work-orders/:id/design/link',
  authenticate,
  requirePermission('design.create', 'design.update', 'production.create'),
  asyncHandler(async (req, res) => {
    if (!req.body.package) throw badRequest('Name the design to link.');
    ok(res, await wod.linkPackage({
      workOrder: req.params.id,
      packageId: req.body.package,
      actor: req.user
    }));
  })
);

/** Where this design is used — every work order on it, and which revision each is on. */
router.get(
  '/designs/:packageId/usage',
  authenticate,
  requirePermission('design.read', 'production.read'),
  asyncHandler(async (req, res) => ok(res, await wod.designUsage(req.params.packageId)))
);

/** The same question asked from the work order end, which is where people stand. */
router.get(
  '/work-orders/:id/design',
  authenticate,
  requirePermission('design.read', 'production.read'),
  asyncHandler(async (req, res) => {
    const woDoc = await WorkOrder.findById(req.params.id).select('designPackage').lean();
    if (!woDoc?.designPackage) return ok(res, { package: null, revisions: [], usedIn: [], stale: [] });
    ok(res, await wod.designUsage(woDoc.designPackage));
  })
);

/* A work order left on an older drawing moves to its design's newest approved revision. */
router.post(
  '/work-orders/:id/design/adopt-approved',
  authenticate,
  requirePermission('design.approve', 'design.update', 'production.approve'),
  asyncHandler(async (req, res) =>
    ok(res, await (await import('../../services/engineeringApproval.js')).adoptApprovedRevision({ workOrder: req.params.id, actor: req.user, reason: req.body?.reason })))
);

router.post(
  '/work-orders/:id/design/approve',
  authenticate,
  requirePermission('design.approve'),
  asyncHandler(async (req, res) =>
    ok(res, await wod.approveDesign({ workOrder: req.params.id, comments: req.body.comments, actor: req.user })))
);

router.post(
  '/work-orders/:id/bom/approve',
  authenticate,
  requirePermission('production.approve'),
  asyncHandler(async (req, res) =>
    ok(res, await wod.approveBom({ workOrder: req.params.id, comments: req.body.comments, actor: req.user })))
);

/** What stands between this work order and the floor, as sentences. */
router.get(
  '/work-orders/:id/release-readiness',
  authenticate,
  requirePermission('production.read'),
  asyncHandler(async (req, res) => ok(res, await wod.releaseReadiness(req.params.id)))
);

/*
 * One action, one gate. Everything the screen checked is re-checked here — a
 * button can be disabled, a POST cannot.
 */
router.post(
  '/work-orders/:id/release',
  authenticate,
  requirePermission('production.approve', 'production.create'),
  idempotent,
  asyncHandler(async (req, res) =>
    ok(res, await wod.releaseToProduction({ workOrder: req.params.id, notes: req.body.notes, actor: req.user })))
);

/* ========================================================================== *
 * Downstream: production → inspection → accounts → dispatch
 *
 * COMPLETED used to be terminal, which made a work order vanish from every
 * screen at the point four more departments still had something to do with it.
 * Each step below is a gate that refuses when its precondition is unmet and
 * says which one — the alternative is a stage dropdown anyone can set, which
 * is how a transformer gets invoiced before it has been tested.
 * ========================================================================== */

router.post(
  '/work-orders/:id/start',
  authenticate,
  requirePermission('production.update'),
  asyncHandler(async (req, res) =>
    ok(res, await woh.startProduction({
      workOrder: req.params.id,
      notes: req.body.notes,
      actor: req.user
    })))
);

router.post(
  '/work-orders/:id/complete',
  authenticate,
  requirePermission('production.update'),
  asyncHandler(async (req, res) =>
    ok(res, await woh.completeProduction({
      workOrder: req.params.id,
      producedQty: req.body.producedQty,
      notes: req.body.notes,
      actor: req.user
    })))
);

router.post(
  '/work-orders/:id/to-inspection',
  authenticate,
  requirePermission('production.update'),
  asyncHandler(async (req, res) =>
    ok(res, await woh.sendToInspection({ workOrder: req.params.id, notes: req.body.notes, actor: req.user })))
);

router.post(
  '/work-orders/:id/qc-approve',
  authenticate,
  requirePermission('quality.approve'),
  asyncHandler(async (req, res) =>
    ok(res, await woh.recordQcApproval({ workOrder: req.params.id, actor: req.user })))
);

/*
 * The finished-goods picture for one work order: built, accepted, released, still to receive, the
 * stores involved, the status in the chain the plant reads, and — when FG is not receiving — the
 * exact reason and whether a retry would help. This is the screen's answer to "quality approved,
 * so where are the goods?".
 */
router.get(
  '/work-orders/:id/fg-status',
  authenticate,
  requirePermission('production.read', 'inventory.read', 'quality.read'),
  asyncHandler(async (req, res) => ok(res, await fgAuto.fgReceiptStatus(req.params.id)))
);

/*
 * Retry the finished-goods receipt after the reason it came up short is fixed (an FG warehouse
 * created, production entries posted). Duplicate-safe: the release is capped at
 * min(accepted, built) − already-released, so pressing it twice can never post the same unit
 * into stock twice. Returns the same shape the approval does, so the screen updates the same way.
 */
router.post(
  '/work-orders/:id/fg-receipt/retry',
  authenticate,
  requirePermission('quality.approve', 'inventory.create'),
  asyncHandler(async (req, res) => {
    const r = await fgAuto.ensureReleased(req.params.id, { actor: req.user, reason: `Finished-goods receipt retried for ${req.params.id}` });
    const after = await fgAuto.fgReceiptStatus(req.params.id);
    ok(res, {
      received: Number(r?.released) || 0,
      short: Number(r?.short) || 0,
      ok: !(r?.short > 0) && !r?.error && (!r?.skipped || r.skipped === 'nothing-releasable'),
      reason: r?.reason || null,
      retryable: Boolean(r?.short > 0 || r?.error),
      status: after,
    });
  })
);

/*
 * Manual finished-goods receipt — Management and Admin only.
 *
 * The guaranteed way to get a work order's output into the store when the automatic release
 * cannot find it anywhere (output never posted to stock, a plant without the stores, data from
 * before these fixes). It receives whatever the ordinary release could not into the FG store as a
 * receipt against the work order, valued at the work order's own cost, capped at what quality
 * accepted, and duplicate-safe. Restricted by role because it can create finished-goods stock
 * that production movements did not — the person doing it is named in the stock ledger.
 */
router.post(
  '/work-orders/:id/fg-receipt/manual',
  authenticate,
  requireAnyRole(...String(process.env.FG_MANUAL_ROLES || 'ADMIN,MANAGEMENT').split(',').map((r) => r.trim()).filter(Boolean)),
  asyncHandler(async (req, res) => {
    const r = await fgAuto.manualFgReceipt(req.params.id, {
      quantity: req.body?.quantity,
      reason: req.body?.reason,
      actor: req.user,
    });
    const after = await fgAuto.fgReceiptStatus(req.params.id);
    ok(res, { ...r, status: after });
  })
);

router.post(
  '/work-orders/:id/to-accounts',
  authenticate,
  requirePermission('quality.approve', 'production.update'),
  asyncHandler(async (req, res) =>
    ok(res, await woh.sendToAccounts({ workOrder: req.params.id, actor: req.user })))
);

router.post(
  '/work-orders/:id/invoice',
  authenticate,
  requirePermission('accounts.create', 'accounts.update'),
  asyncHandler(async (req, res) =>
    ok(res, await woh.attachInvoice({
      workOrder: req.params.id,
      invoice: req.body.invoice,
      invoiceNumber: req.body.invoiceNumber,
      actor: req.user
    })))
);

/** All four gates at once — quality, stock, accounts and the sales release. */
router.get(
  '/work-orders/:id/dispatch-readiness',
  authenticate,
  requirePermission('production.read', 'inventory.read'),
  asyncHandler(async (req, res) => ok(res, await woh.dispatchReadiness(req.params.id)))
);

router.post(
  '/work-orders/:id/close',
  authenticate,
  requirePermission('production.approve'),
  asyncHandler(async (req, res) =>
    ok(res, await woh.closeWorkOrder({ workOrder: req.params.id, actor: req.user })))
);

/* ========================================================================== *
 * Plant flow
 *
 * The question a plant head walks in with: where is everything, and what is
 * stuck. Every other screen here answers a question about one document; this
 * one is the board.
 * ========================================================================== */

router.get(
  '/plant-flow',
  authenticate,
  requirePermission('production.read', 'admin.read'),
  asyncHandler(async (req, res) =>
    ok(res, await pf.plantFlow({ plant: req.query.plant, search: req.query.search || req.query.q, limit: req.query.limit })))
);

/** How one work order got where it is — the other half of the board. */
router.get(
  '/work-orders/:id/journey',
  authenticate,
  requirePermission('production.read'),
  asyncHandler(async (req, res) => {
    const journey = await pf.workOrderJourney(req.params.id);
    if (!journey) throw notFound('Work order not found');
    ok(res, journey);
  })
);

export default router;
