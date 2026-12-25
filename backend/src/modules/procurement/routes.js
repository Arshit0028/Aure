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
 *   GET  /service-terms                            the Service PO terms a new service PO takes (Setup › Terms templates)
 *   GET  /service-targets?q=                       open SOs / WOs a service PO can be raised for
 *   GET  /service-orders/:id/completions           work completed on a service PO
 *   POST /service-orders/:id/completions           { lines: [{ line, quantity }], completedOn, reference, remarks?, requestKey }
 *   POST /service-completions/:id/reverse          { reason } — only while no bill / match uses it
 *   GET  /po-amendment-authority/me                may the signed-in user amend POs?
 *   GET  /purchase-orders/:id/amendments           original, current, every amendment, linked GRNs / bills / payments / journals
 *   POST /purchase-orders/:id/amendments/preview   { changes: [{ line, quantity?, rate?, discountPct?, taxRate? }], expectedDate?, reason }
 *   POST /purchase-orders/:id/amendments           same + { baseRevision, requestKey }   (authorised management users only)
 *   GET  /po-amendments                            ?supplier=&from=&to=&q=   every amendment (Finance)
 */

const P = {
  read: ['purchase.read', 'inventory.read', 'accounts.read', 'quality.read'],
  gateRead: ['inventory.read', 'purchase.read'],
  /* The store records the gate entry, creates the GRN from it and posts it (round 66). */
  receive: ['inventory.create', 'inventory.update'],
  /* A service PO's completion is confirmed by Purchase (or the store), and moves no stock. */
  serviceComplete: ['purchase.create', 'purchase.update', 'inventory.create', 'inventory.update'],
  close: ['purchase.approve', 'admin.update'],
  qcRead: ['quality.read', 'inventory.read'],
  qcDecide: ['quality.approve', 'quality.update'],
  returned: ['inventory.update', 'inventory.create', 'quality.update'],
  matchRead: ['accounts.read', 'purchase.read'],
  matchWrite: ['accounts.create', 'accounts.update', 'purchase.create'],
  matchApprove: ['accounts.approve', 'purchase.approve', 'admin.update'],
  matchCancel: ['accounts.update', 'accounts.approve', 'admin.update'],
  matchBook: ['accounts.create', 'accounts.update'],
  poRead: ['purchase.read', 'accounts.read'],
  poCreate: ['purchase.create'],
  poDraftEdit: ['purchase.create', 'purchase.update'],
  cancelRequest: ['purchase.cancel', 'purchase.update', 'purchase.approve'],
  cancelDecide: ['purchase.approve', 'admin.update'],
  /* Purchase and Accounts raise vendor bills (from PO payment terms or receipts), record rate variance,
     and forward to Accounts for Finance review, payment, and evidence attachment. */
  billCreate: ['accounts.create', 'purchase.create'],
  billOverride: ['accounts.approve', 'admin.update'],
  supplierRead: ['purchase.read', 'accounts.read'],
  supplierMap: ['purchase.update', 'purchase.approve', 'inventory.update'],
  /* Reading a PO's amendments (Purchase, Finance, management). Amending is checked against the
     explicit authority list in Setup › Approval configuration, whatever permissions one holds. */
  amendRead: ['purchase.read', 'accounts.read', 'admin.read'],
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
  r.post('/gstin', requirePermission('sales.create','sales.update','purchase.create','purchase.update','admin.create','admin.update'), json,
    run(async(req,res)=>{
      const {lookupGstin}=await import('../../services/gstinLookup.js');
      res.set('Cache-Control','no-store').json(envelope(await lookupGstin(req.body?.gstin)));
    }));

  r.get('/purchase-orders/open', can('gateRead'), run(async (req, res) => res.json(envelope(await receiving.openOrdersForGate(req.query)))));
  r.get('/purchase-orders/:id/position', can('read'), run(async (req, res) => {
    const { po, facts, position: p } = await position.positionOf(req.params.id);
    const grnById = new Map((facts.grns || []).map((g) => [String(g._id), { _id: g._id, number: g.number, status: g.status, qcStatus: g.qcStatus, date: g.date }]));
    const round3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
    const gateEntries = (facts.gateEntries || []).map((g) => {
      const docQty = round3((g.lines || []).reduce((s, l) => s + Number(l.documentQty || 0), 0));
      const recQty = round3((g.lines || []).reduce((s, l) => s + Number(l.receivedQty || 0), 0));
      const discQty = round3((g.lines || []).reduce((s, l) => s + Number(l.discrepancyQty || 0), 0));
      const outQty = g.gateStatus === 'CLOSED'
        ? 0
        : round3((g.lines || []).reduce((s, l) => s + Math.max(0, Number(l.documentQty || 0) - Number(l.receivedQty || 0) - Number(l.discrepancyQty || 0)), 0));
      const reopenInfo = typeof receiving.computeGateReopenable === 'function' ? receiving.computeGateReopenable(g, p) : { reopenableQty: 0 };
      return {
        _id: g._id,
        number: g.number,
        gateStatus: g.gateStatus,
        entryDate: g.entryDate,
        vehicleNumber: g.vehicleNumber,
        supplierInvoiceNo: g.supplierInvoiceNo,
        documentQty: docQty,
        receivedQty: recQty,
        discrepancyQty: discQty,
        outstandingQty: outQty,
        reopenableQty: round3(reopenInfo.reopenableQty || 0),
        grns: (g.grns || []).map((gid) => grnById.get(String(gid))).filter(Boolean),
      };
    });
    res.json(envelope({ ...p, supplier: po.supplier, poStatus: po.status, closures: facts.closures, gateEntries, grns: facts.grns.map((g) => ({ _id: g._id, number: g.number, status: g.status, qcStatus: g.qcStatus, date: g.date })), matches: facts.matches.map((m) => ({ _id: m._id, number: m.number, status: m.status, invoiceNo: m.invoiceNo, invoiceDate: m.invoiceDate, invoiceTotal: m.invoiceTotal })) }));
  }));
  r.post('/purchase-orders/:id/short-close', can('close'), json, run(async (req, res) => res.json(envelope(await receiving.shortClose({ poId: req.params.id, lineIds: req.body?.lines, reason: req.body?.reason, supplierReference: req.body?.supplierReference, actor: req.user })))));
  /* A GRN entered twice / for material that did not come: cancelled before it posts. */
  r.post('/grns/:id/cancel', requirePermission('purchase.approve', 'inventory.approve', 'admin.update'), json, run(async (req, res) => res.json(envelope(await receiving.cancelGrn({ grnId: req.params.id, reason: req.body?.reason, actor: req.user })))));
  /* Header totals that no longer equal the lines (only while nothing is invoiced). */
  r.post('/purchase-orders/:id/recalculate-totals', requirePermission('accounts.approve', 'purchase.approve', 'admin.update'), json, run(async (req, res) => res.json(envelope(await receiving.recalculateTotals({ poId: req.params.id, reason: req.body?.reason, actor: req.user })))));
  r.post('/purchase-orders/:id/reopen', can('close'), json, run(async (req, res) => res.json(envelope(await receiving.reopenLine({ poId: req.params.id, lineId: req.body?.line, qty: req.body?.qty, reason: req.body?.reason, actor: req.user })))));

  r.post('/gate-entries/:id/receive', can('receive'), json, run(async (req, res) => {
    const out = await receiving.receiveFromGateEntry({ id: req.params.id, warehouse: req.body?.warehouse, lines: req.body?.lines, closeShort: req.body?.closeShort === true, actor: req.user });
    res.status(201).json(envelope(out.grn, { qcRequired: out.qcRequired, message: out.message, gateEntry: out.gateEntry }));
  }));
  r.post('/gate-entries/:id/close-short', can('receive'), json, run(async (req, res) => {
    res.json(envelope(await receiving.closeGateEntryShort({ id: req.params.id, reason: req.body?.reason, actor: req.user })));
  }));
  r.post('/gate-entries/:id/reopen', can('receive'), json, run(async (req, res) => {
    res.json(envelope(await receiving.reopenGateEntry({ id: req.params.id, reason: req.body?.reason, actor: req.user })));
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

  /* ---- Purchase orders: consolidated from accepted PRs, or manual; tax from the Item Master ---- */
  const po = () => import('../../services/purchaseOrders.js');
  const desk = () => import('../../services/procurementDesk.js');
  const items = () => import('../../services/supplierItems.js');
  r.get('/requisition-lines', can('poRead'), run(async (req, res) => res.json(envelope(await (await po()).openRequisitionLines({ item: req.query.item, q: req.query.q })))));
  r.post('/purchase-orders/tax-preview', can('poRead'), json, run(async (req, res) => {
    const { resolvePurchaseTax } = await import('../../services/purchaseTax.js');
    res.json(envelope(await resolvePurchaseTax({ lines: (req.body?.lines || []).map((l) => ({ ...l, quantity: Number(l.quantity) || 0, rate: Number(l.rate) || 0 })), supplier: req.body?.supplier, warehouse: req.body?.warehouse, actor: req.user, freight: req.body?.freight })));
  }));
  r.post('/purchase-orders', can('poCreate'), json, run(async (req, res) => res.status(201).json(envelope(await (await po()).createPurchaseOrder({ ...(req.body || {}), dryRun: false, actor: req.user })))));
  /* Append items to a PO while it is strictly in DRAFT state. */
  r.post('/purchase-orders/:id/lines', can('poDraftEdit'), json, run(async (req, res) => res.json(envelope(await (await po()).addDraftPurchaseOrderLines({ id: req.params.id, lines: req.body?.lines, manualReason: req.body?.manualReason, actor: req.user })))));
  /* Round 111: the order as it would be created — the Review & Confirm screen. Saves nothing, takes no number. */
  r.post('/purchase-orders/preview', can('poCreate'), json, run(async (req, res) => res.json(envelope(await (await po()).createPurchaseOrder({ ...(req.body || {}), requestKey: undefined, dryRun: true, actor: req.user })))));

  /* ---- Cancel undelivered quantity: request (buyer) / decide (approver); an approver may cancel directly ---- */
  r.post('/purchase-orders/:id/cancel-remaining', can('cancelRequest'), json, run(async (req, res) => res.json(envelope(await (await desk()).requestCancelRemaining({ poId: req.params.id, lines: req.body?.lines, reason: req.body?.reason, supplierReference: req.body?.supplierReference, actor: req.user })))));
  r.get('/cancel-requests', can('poRead'), run(async (req, res) => res.json(envelope(await (await desk()).cancelRequests({ ...(req.query.status ? { status: req.query.status } : {}), ...(req.query.purchaseOrder ? { purchaseOrder: req.query.purchaseOrder } : {}) })))));
  r.post('/cancel-requests/:id/decide', can('cancelDecide'), json, run(async (req, res) => res.json(envelope(await (await desk()).decideCancelRequest({ id: req.params.id, action: req.body?.action, comment: req.body?.comment, actor: req.user })))));

  /* ---- GRN by Purchase, from the gate entry number ---- */
  r.get('/gate-entries/lookup', can('gateRead'), run(async (req, res) => res.json(envelope(await (await desk()).gateEntryForGrn(req.query.number)))));
  r.post('/grns/from-gate-entry', can('receive'), json, run(async (req, res) => res.status(201).json(envelope(await (await desk()).grnFromGateEntry({ gateEntryNumber: req.body?.gateEntryNumber, warehouse: req.body?.warehouse, lines: req.body?.lines, closeShort: req.body?.closeShort === true, actor: req.user })))));

  /* ---- PO Payment Terms Tracker & PO-driven Vendor Billing ---- */
  const poTerms = () => import('../../services/procurement/poPaymentTerms.js');
  r.get('/po-payment-terms', can('poRead'), run(async (req, res) =>
    res.json(envelope(await (await poTerms()).listPoPaymentTerms({
      view: req.query.view || 'all',
      supplier: req.query.supplier,
      search: req.query.search || req.query.q,
      limit: req.query.limit,
    })))));
  r.get('/purchase-orders/:id/payment-terms', can('poRead'), run(async (req, res) =>
    res.json(envelope(await (await poTerms()).poPaymentSchedule(req.params.id)))));
  r.post('/purchase-orders/:id/payment-term-bill', can('billCreate'), json, run(async (req, res) =>
    res.status(201).json(envelope(await (await poTerms()).createBillFromPoTerm({
      poId: req.params.id,
      milestoneIndex: req.body?.milestoneIndex,
      percentage: req.body?.percentage,
      amount: req.body?.amount,
      supplierBillNo: req.body?.supplierBillNo,
      supplierBillDate: req.body?.supplierBillDate,
      dueDate: req.body?.dueDate,
      remarks: req.body?.remarks,
      sendToAccounts: req.body?.sendToAccounts !== false,
      actor: req.user,
    })))));

  /* ---- Vendor bills from posted GRNs, PO–GRN–invoice matched ---- */
  const handoff=()=>import('../../services/procurement/accountsHandoff.js');
  r.get('/vendor-bills/eligible-orders',can('matchRead'),run(async(req,res)=>
    res.json(envelope(await (await desk()).billableOrders(req.query.q)))));
  r.get('/vendor-bills/inbox',requirePermission('accounts.read'),run(async(req,res)=>
    res.json(envelope(await (await handoff()).accountsInbox()))));
  r.get('/vendor-bills/:id/accounts',can('billCreate'),run(async(req,res)=>
    res.json(envelope(await (await handoff()).handoffInfo(req.params.id)))));
  r.post('/vendor-bills/:id/accounts',can('billCreate'),json,run(async(req,res)=>
    res.json(envelope(await (await handoff()).handoffBill(req.params.id,req.user,{email:req.body?.email===true,autoEmail:req.body?.autoEmail===true,allowResend:req.body?.allowResend===true})))));

  r.get('/purchase-orders/:id/billable', can('matchRead'), run(async (req, res) => res.json(envelope(await (await desk()).billableReceipts(req.params.id)))));
  r.post('/vendor-bills/from-receipts', can('billCreate'), json, run(async (req, res) => res.status(201).json(envelope(await (await desk()).billFromReceipts({ ...(req.body || {}), actor: req.user })))));
  r.post('/vendor-bills/:id/rate-variance', can('billCreate'), json, run(async (req, res) => res.json(envelope(await (await desk()).updateBillRateVariance({ billId: req.params.id, ...(req.body || {}), actor: req.user })))));
  r.post('/vendor-bills/:id/match', can('matchRead'), run(async (req, res) => res.json(envelope(await (await desk()).matchBill(req.params.id)))));
  r.post('/vendor-bills/:id/override-match', can('billOverride'), json, run(async (req, res) => res.json(envelope(await (await desk()).overrideMatch({ billId: req.params.id, reason: req.body?.reason, accept: req.body?.accept, actor: req.user })))));

  r.post('/vendor-bills/:id/cancel', can('billCreate'), json, run(async (req, res) => res.json(envelope(await (await desk()).cancelBill({ billId: req.params.id, reason: req.body?.reason, actor: req.user })))));

  /* ---- Suppliers: 360, and the items each is approved for ---- */
  r.get('/suppliers/:id/360', can('supplierRead'), run(async (req, res) => {
    const data=await (await desk()).supplier360(req.params.id);
    const {registrationRequired,supplierOrderEligibility}=await import('../../services/supplierRegistrationPolicy.js');
    res.json(envelope({...data,registrationRequired:registrationRequired(),orderingEligibility:supplierOrderEligibility(data.supplier)}));
  }));
  /* What a PO to this supplier may order: only the items mapped to it (?q, ?materialGroup, ?page, ?limit). */
  r.get('/suppliers/:id/orderable-items', can('poRead'), run(async (req, res) => {
    const out = await (await items()).orderableItems(req.params.id, { q: req.query.q, materialGroup: req.query.materialGroup, type: req.query.type, page: req.query.page, limit: req.query.limit });
    res.json(envelope(out.data, out.meta));
  }));
  r.get('/suppliers/:id/items', can('supplierRead'), run(async (req, res) => res.json(envelope(await (await items()).supplierItemsOf(req.params.id)))));
  r.post('/suppliers/:id/items', can('supplierMap'), json, run(async (req, res) => res.json(envelope(await (await items()).mapSupplier({ ...(req.body || {}), supplier: req.params.id, actor: req.user })))));
  /* Round 111: several items at once (the requisition's "Add Selected Items to Supplier") — already-approved items kept as they are. */
  r.post('/suppliers/:id/items/bulk', can('supplierMap'), json, run(async (req, res) => res.json(envelope(await (await items()).assignItemsToSupplier({ supplier: req.params.id, items: req.body?.items, requisition: req.body?.requisition, actor: req.user })))));
  r.post('/suppliers/:id/items/:item/remove', can('supplierMap'), json, run(async (req, res) => res.json(envelope(await (await items()).unmapSupplier({ supplier: req.params.id, item: req.params.item, reason: req.body?.reason, actor: req.user })))));

  /* ---- Service POs: the Service PO terms they take, and completing the work (no gate, no stock) ---- */
  const svc = () => import('../../services/procurement/serviceCompletion.js');
  r.get('/service-terms', can('poRead'), run(async (req, res) => res.json(envelope(await (await po()).serviceTerms()))));
  r.get('/service-targets', can('poCreate'), run(async (req, res) => res.json(envelope(await (await po()).serviceTargets({ q: req.query.q })))));
  r.get('/service-orders/:id/completions', can('poRead'), run(async (req, res) => res.json(envelope(await (await svc()).serviceCompletions(req.params.id)))));
  r.post('/service-orders/:id/completions', can('serviceComplete'), json, run(async (req, res) => {
    const out = await (await svc()).recordServiceCompletion({ poId: req.params.id, lines: req.body?.lines, completedOn: req.body?.completedOn, reference: req.body?.reference, remarks: req.body?.remarks, requestKey: req.body?.requestKey, actor: req.user });
    res.status(out.duplicate ? 200 : 201).json(envelope(out.completion, { duplicate: out.duplicate }));
  }));
  r.post('/service-completions/:id/reverse', can('close'), json, run(async (req, res) => res.json(envelope(await (await svc()).reverseServiceCompletion({ grnId: req.params.id, reason: req.body?.reason, actor: req.user })))));

  /* ---- PO amendments: management-authorised, after receipt too; original kept; history for Finance ---- */
  const amend = () => import('../../services/procurement/poAmendment.js');
  r.get('/po-amendment-authority/me', run(async (req, res) => res.json(envelope(await (await import('../../services/approvalConfig.js')).amendmentAuthority(req.user)))));
  r.get('/po-amendments', can('amendRead'), run(async (req, res) => res.json(envelope(await (await amend()).listAmendments({ supplier: req.query.supplier, from: req.query.from, to: req.query.to, q: req.query.q, limit: req.query.limit })))));
  r.get('/purchase-orders/:id/amendments', can('amendRead'), run(async (req, res) => res.json(envelope(await (await amend()).amendmentHistory(req.params.id)))));
  r.post('/purchase-orders/:id/amendments/preview', can('amendRead'), json, run(async (req, res) => res.json(envelope(await (await amend()).previewAmendment({ id: req.params.id, changes: req.body?.changes, expectedDate: req.body?.expectedDate, reason: req.body?.reason, actor: req.user })))));
  r.post('/purchase-orders/:id/amendments', can('amendRead'), json, run(async (req, res) => {
    const out = await (await amend()).amendPurchaseOrder({ id: req.params.id, baseRevision: req.body?.baseRevision, changes: req.body?.changes, expectedDate: req.body?.expectedDate, reason: req.body?.reason, requestKey: req.body?.requestKey, actor: req.user });
    res.status(out.duplicate ? 200 : 201).json(envelope(out.amendment, { duplicate: out.duplicate }));
  }));

  r.use(errorHandler('procurement'));
  return r;
}

export default createProcurementRouter;
