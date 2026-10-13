import express, { Router } from 'express';
import * as defaultReceiving from '../../services/procurement/receiving.js';
import * as defaultMatching from '../../services/procurement/invoiceMatch.js';
import * as defaultPosition from '../../services/procurement/poPosition.js';

/**
 * Procure-to-pay control — /api/procurement
 *
 *   GET  /purchase-orders/open                     POs with something still receivable (gate form)
 *   GET  /purchase-orders/:id/position             ordered · at gate · in QC · accepted · rejected · short-closed · pending · invoiced · GRNI
 *   POST /purchase-orders/:id/short-close          { lines?: [lineId], reason, supplierReference }
 *   POST /purchase-orders/:id/reopen               { line, qty?, reason }
 *   POST /gate-entries/:id/receive                 { warehouse, lines: [{ gateEntryLine, countedQty, batchNo, remarks }] }
 *   GET  /inspections/queue                        incoming QC waiting, rejections to return
 *   POST /inspections/grn/:grnId/decide            { lines: [{ grnLine, acceptedQty, rejectedQty, rejectionReason }], remarks }
 *   POST /inspections/:id/returned                 { reference }
 *   POST /invoice-matches/preview                  three-way match, nothing saved
 *   POST /invoice-matches                          record the supplier invoice match
 *   GET  /invoice-matches                          ?status=ON_HOLD&purchaseOrder=
 *   GET  /invoice-matches/:id
 *   POST /invoice-matches/:id/approve              { reason }       (maker–checker)
 *   POST /invoice-matches/:id/cancel               { reason }
 *   POST /invoice-matches/:id/link-bill            { vendorBillId }
 *   GET  /reports/grir                             GR/IR — received vs invoiced, per PO
 */

const P = {
  read: ['purchase.read', 'inventory.read', 'accounts.read', 'quality.read'],
  gateRead: ['inventory.read', 'purchase.read'],
  receive: ['inventory.create', 'inventory.post', 'purchase.create'],
  close: ['purchase.approve', 'admin.update'],
  qcRead: ['quality.read', 'inventory.read'],
  qcDecide: ['quality.approve', 'quality.update'],
  returned: ['inventory.update', 'inventory.create', 'quality.update'],
  matchRead: ['accounts.read', 'purchase.read'],
  matchWrite: ['accounts.create', 'accounts.update', 'purchase.create'],
  matchApprove: ['accounts.approve', 'purchase.approve', 'admin.update'],
  matchCancel: ['accounts.update', 'accounts.approve', 'admin.update'],
  matchBook: ['accounts.create', 'accounts.update'],
};

export const envelope = (data, meta = null) => ({ data, meta, error: null });

export function errorHandler(tag) {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, next) => {
    const status = Number(err.status || err.statusCode) || (/^(CastError|BSONError)$/.test(err.name) ? 400 : 500);
    const known = status < 500 || err.expose;
    if (!known) console.error(`[${tag}]`, req.method, req.originalUrl, err);
    if (res.headersSent) return res.destroy(err);
    return res.status(status).json({
      data: null, meta: null,
      error: { message: known ? err.message : 'Something went wrong. It has been logged.', code: err.code || (known ? 'ERROR' : 'INTERNAL'), ...(known && err.details ? { details: err.details } : {}) },
    });
  };
}

export function createProcurementRouter({ authenticate, requirePermission, receiving = defaultReceiving, matching = defaultMatching, position = defaultPosition } = {}) {
  if (typeof authenticate !== 'function' || typeof requirePermission !== 'function') throw new Error('createProcurementRouter needs authenticate and requirePermission.');
  const r = Router();
  const json = express.json({ limit: '256kb' });
  const can = (k) => requirePermission(...P[k]);
  const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  r.use(authenticate);

  r.get('/purchase-orders/open', can('gateRead'), run(async (req, res) => res.json(envelope(await receiving.openOrdersForGate(req.query)))));
  r.get('/purchase-orders/:id/position', can('read'), run(async (req, res) => {
    const { po, facts, position: p } = await position.positionOf(req.params.id);
    res.json(envelope({ ...p, supplier: po.supplier, poStatus: po.status, closures: facts.closures, gateEntries: facts.gateEntries.map((g) => ({ _id: g._id, number: g.number, gateStatus: g.gateStatus, entryDate: g.entryDate, vehicleNumber: g.vehicleNumber, supplierInvoiceNo: g.supplierInvoiceNo })), grns: facts.grns.map((g) => ({ _id: g._id, number: g.number, status: g.status, qcStatus: g.qcStatus, date: g.date })), matches: facts.matches.map((m) => ({ _id: m._id, number: m.number, status: m.status, invoiceNo: m.invoiceNo, invoiceDate: m.invoiceDate, invoiceTotal: m.invoiceTotal })) }));
  }));
  r.post('/purchase-orders/:id/short-close', can('close'), json, run(async (req, res) => res.json(envelope(await receiving.shortClose({ poId: req.params.id, lineIds: req.body?.lines, reason: req.body?.reason, supplierReference: req.body?.supplierReference, actor: req.user })))));
  /* A GRN entered twice / for material that did not come: cancelled before it posts. */
  r.post('/grns/:id/cancel', requirePermission('purchase.approve', 'inventory.approve', 'admin.update'), json, run(async (req, res) => res.json(envelope(await receiving.cancelGrn({ grnId: req.params.id, reason: req.body?.reason, actor: req.user })))));
  /* Header totals that no longer equal the lines (only while nothing is invoiced). */
  r.post('/purchase-orders/:id/recalculate-totals', requirePermission('accounts.approve', 'purchase.approve', 'admin.update'), json, run(async (req, res) => res.json(envelope(await receiving.recalculateTotals({ poId: req.params.id, reason: req.body?.reason, actor: req.user })))));
  r.post('/purchase-orders/:id/reopen', can('close'), json, run(async (req, res) => res.json(envelope(await receiving.reopenLine({ poId: req.params.id, lineId: req.body?.line, qty: req.body?.qty, reason: req.body?.reason, actor: req.user })))));

  r.post('/gate-entries/:id/receive', can('receive'), json, run(async (req, res) => {
    const out = await receiving.receiveFromGateEntry({ id: req.params.id, warehouse: req.body?.warehouse, lines: req.body?.lines, actor: req.user });
    res.status(201).json(envelope(out.grn, { qcRequired: out.qcRequired, message: out.message, gateEntry: out.gateEntry }));
  }));

  r.get('/inspections/queue', can('qcRead'), run(async (req, res) => res.json(envelope(await receiving.inspectionQueue()))));
  r.post('/inspections/grn/:grnId/decide', can('qcDecide'), json, run(async (req, res) => {
    const out = await receiving.decideInspection({ grnId: req.params.grnId, lines: req.body?.lines, remarks: req.body?.remarks, actor: req.user });
    res.json(envelope(out.inspection, { result: out.result, message: out.message }));
  }));
  r.post('/inspections/:id/returned', can('returned'), json, run(async (req, res) => res.json(envelope(await receiving.markReturned({ inspectionId: req.params.id, reference: req.body?.reference, actor: req.user })))));

  r.post('/invoice-matches/preview', can('matchWrite'), json, run(async (req, res) => res.json(envelope(await matching.previewMatch(req.body || {})))));
  r.post('/invoice-matches', can('matchWrite'), json, run(async (req, res) => res.status(201).json(envelope(await matching.createMatch({ body: req.body || {}, actor: req.user })))));
  r.get('/invoice-matches', can('matchRead'), run(async (req, res) => res.json(envelope(await matching.listMatches(req.query)))));
  r.get('/invoice-matches/:id', can('matchRead'), run(async (req, res) => res.json(envelope(await matching.getMatch(req.params.id)))));
  r.post('/invoice-matches/:id/approve', can('matchApprove'), json, run(async (req, res) => res.json(envelope(await matching.approveMatch({ id: req.params.id, reason: req.body?.reason, actor: req.user })))));
  r.post('/invoice-matches/:id/cancel', can('matchCancel'), json, run(async (req, res) => res.json(envelope(await matching.cancelMatch({ id: req.params.id, reason: req.body?.reason, actor: req.user })))));
  r.post('/invoice-matches/:id/link-bill', can('matchBook'), json, run(async (req, res) => res.json(envelope(await matching.linkVendorBill({ id: req.params.id, vendorBillId: req.body?.vendorBillId, actor: req.user })))));

  r.get('/reports/grir', can('matchRead'), run(async (req, res) => res.json(envelope(await matching.grirReport({ supplier: req.query.supplier, onlyOpen: req.query.all !== '1' })))));

  r.use(errorHandler('procurement'));
  return r;
}

export default createProcurementRouter;
