import express from 'express';
import mongoose from 'mongoose';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { createProcurementRouter, envelope, errorHandler } from './routes.js';
import * as receiving from '../../services/procurement/receiving.js';
import { reconcileLater, tolerancePct } from '../../services/procurement/poPosition.js';

/**
 * Procure-to-pay control: the /api/procurement API, and checks in front of the
 * existing store and purchase routes — without editing them.
 *
 *   POST /api/store/gate-entries                 over-receipt check against the PO position
 *   GET  /api/store/gate-entries/open-orders     answered here: lines carry what is still RECEIVABLE
 *   POST /api/store/gate-entries/:id/grn         answered here: count → GRN at PO rate → QC routing
 *   POST /api/purchase/grns                      PO receipts must come through the gate (policy)
 *   PATCH /api/purchase/grns/:id                 quantities / QC on a PO receipt cannot be edited by hand
 *   POST /api/purchase/grns/:id/post             QC done, PO rates filled, no over-receipt; PO reconciled after
 *
 * Call once in app.js, after installBusinessDocuments(app) (or installSalesLifecycle):
 *   installProcurementControl(app);
 */

export function installProcurementControl(app) {
  const json = express.json({ limit: '2mb' }); // no-op if the body is already parsed
  const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  const fail = errorHandler('procurement-gate');
  const after2xx = (fn) => (req, res, next) => {
    res.on('finish', () => { if (res.statusCode < 300) Promise.resolve(fn(req, res)).catch(() => {}); });
    next();
  };

  app.use('/api/procurement', createProcurementRouter({ authenticate, requirePermission }));

  /* Same guard as the store route this answers in place of — it never falls through to it. */
  app.get('/api/store/gate-entries/open-orders', authenticate, requirePermission('inventory.read', 'purchase.read'), run(async (req, res) => {
    res.json(envelope(await receiving.openOrdersForGate(req.query)));
  }), fail);

  /* Each check below carries its route's own permission, so nothing runs before the refusal (round 99). */
  app.post('/api/store/gate-entries', authenticate, requirePermission('inventory.create', 'inventory.update'), json, run(async (req, res, next) => {
    if (req.body?.sourceType && req.body.sourceType !== 'PURCHASE_ORDER') return next();
    await receiving.checkGateEntry({ purchaseOrder: req.body?.purchaseOrder, lines: req.body?.lines });
    return next();
  }), after2xx((req) => reconcileLater(req.body?.purchaseOrder)), fail);

  /* The store creates the GRN from its gate entry (round 66) — Purchase reads it. */
  app.post('/api/store/gate-entries/:id/grn', authenticate, requirePermission('inventory.create', 'inventory.update'), json, run(async (req, res) => {
    const out = await receiving.receiveFromGateEntry({ id: req.params.id, warehouse: req.body?.warehouse, lines: req.body?.lines, closeShort: req.body?.closeShort === true, actor: req.user });
    res.status(201).json(envelope(out.grn || { number: out.gateEntry.number }, { qcRequired: out.qcRequired, message: out.message, gateEntry: out.gateEntry }));
  }), fail);

  app.post('/api/purchase/grns', authenticate, requirePermission('inventory.create', 'inventory.update'), json, run(async (req, res, next) => {
    await receiving.prepareDirectGrn(req.body);
    next();
  }), fail);

  app.patch('/api/purchase/grns/:id', authenticate, requirePermission('inventory.update'), json, run(async (req, res, next) => {
    const touches = req.body && ['lines', 'qcStatus', 'purchaseOrder'].some((k) => Object.hasOwn(req.body, k));
    if (touches) {
      const grn = await mongoose.models.Grn?.findById(req.params.id).select('purchaseOrder').lean();
      if (grn?.purchaseOrder) {
        throw Object.assign(new Error('Quantities, rates and QC on a purchase-order receipt are not edited by hand. Cancel the GRN and count again at the gate, or record the decision in incoming QC.'), { status: 409, code: 'GRN_LOCKED', expose: true });
      }
    }
    next();
  }), fail);

  app.post('/api/purchase/grns/:id/post', authenticate, requirePermission('inventory.post'), run(async (req, res, next) => {
    const checked = await receiving.checkGrnBeforePost(req.params.id);
    res.locals.procurementPo = checked?.purchaseOrder;
    next();
  }), after2xx((req, res) => reconcileLater(res.locals.procurementPo)), fail);

  console.info(`[procurement] mounted /api/procurement · receipt via gate: ${receiving.receiptViaGatePolicy()} · over-receipt tolerance ${tolerancePct()}% · IQC items: ${process.env.IQC_ITEM_TYPES ?? 'RAW'}`);
}

export default installProcurementControl;
