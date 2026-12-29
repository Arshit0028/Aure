import { billEvidence, paise, storedPaise } from '../../services/procurement/paymentAmounts.js';
import { thresholdStock } from '../../services/thresholdStock.js';
import { withPartySearch } from '../../services/orderSearch.js';
import { Router } from 'express';
import { crudRouter } from '../crudFactory.js';
import {
  MaterialRequest, Rfq, SupplierQuotation, PurchaseOrder, Grn, VendorBill,
  FileAsset, SupplierPayment, PurchaseReturn, Supplier, Account, Item, StockBalance, StockLedgerEntry
} from '../../models/index.js';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { idempotent } from '../../middleware/idempotency.js';
import { asyncHandler, ok, created } from '../../utils/http.js';
import { badRequest, conflict, notFound } from '../../utils/errors.js';
import { computeTotals, round2 } from '../../utils/totals.js';
import { nextNumber } from '../../services/numberSeries.js';
import { withTransaction } from '../../config/db.js';
import { postMovementLine } from '../../services/stockService.js';
import fifo from '../../services/fifo.js';
import { postJournal } from '../../services/ledgerService.js';
import { submitDocument, decideDocument, assertReadyToPost } from '../../services/documentFlow.js';
import { recordAudit } from '../../services/audit.js';
import { refreshMaterialAvailability } from '../../services/salesJobWorkflow.js';
import { refreshMaterialAfterReceipt } from '../../services/orderWorkflow.js';
import { createPurchaseOrder, releaseRequisitionQty, assertItemMasterLines } from '../../services/procurementWorkflow.js';
import { guard } from '../../middleware/authz.js';
import { tolerancePct, lineRate } from '../../services/procurement/poPosition.js';

const router = Router();

/*
 * Edits through the generic PATCH are for drafts. Once a document is approved,
 * posted or cancelled its figures belong to the ledger and the approval trail;
 * changes go through the document's own actions (revise, cancel, return).
 * Before this, an approved requisition's quantities, a posted GRN's lines and a
 * posted vendor bill's totals and outstanding could be edited directly.
 */
const EDITABLE = ['DRAFT', 'REJECTED'];
const draftsOnly = (label) => async (doc) => {
  if (doc.status && !EDITABLE.includes(doc.status)) {
    throw conflict(`${doc.number || label} is ${String(doc.status).toLowerCase().replace(/_/g, ' ')} — only drafts can be edited here.`);
  }
};
/* A requisition carries no price (round 65): a rate sent with its lines is dropped. */
// The BOQ route derives every project key and allocation from a locked plan.
const guardBoqRequest = (body, doc) => {
  if (doc?.nationalProject || body?.source === 'PROJECT_BOQ' ||
      Object.entries(body || {}).some(([k,v]) =>
        /^(nationalProject|projectNumber|projectRevision|boqFingerprint|boqRequestKey)([.]|$)/.test(k) ||
        (k.startsWith('lines.') && (k.includes('.projectPoint') || v?.projectPoint != null || v?.projectPointCode != null))) ||
      (Array.isArray(body?.lines) && body.lines.some(l => l?.projectPoint != null || l?.projectPointCode != null))) {
    throw conflict('Use the National project to request materials. Cancel a linked requisition to release its quantities.');
  }
};
const mrValue = (payload) => {
  if (Array.isArray(payload.lines)) for (const l of payload.lines) if (l && typeof l === 'object') delete l.estimatedRate;
  delete payload.estimatedValue;
};

/*
 * Purchase requisitions are raised, edited, submitted and cancelled by the store
 * only — for a work order or by hand. Purchase reads them and works on them
 * (approval, RFQ, PO) but cannot write one; the generic CRUD here is gated the
 * same way as the workflow routes.
 */
const storeOnly = requirePermission('inventory.create', 'inventory.update');
router.use('/material-requests', (req, res, next) => (req.method === 'GET' ? next()
  : authenticate(req, res, (err) => (err ? next(err) : storeOnly(req, res, next)))));
router.use('/material-requests', crudRouter({
  model: MaterialRequest, module: 'purchase', entityType: 'MaterialRequest',
  searchable: ['number'], filters: ['status', 'source', 'workOrder'], numberField: 'number',
  beforeCreate: async (payload) => { guardBoqRequest(payload); await assertItemMasterLines(payload.lines); mrValue(payload); },
  beforeDelete: async doc => guardBoqRequest(null, doc),
  beforeUpdate: async (doc, body) => { guardBoqRequest(body, doc); await draftsOnly('Requisition')(doc); if (body.lines) await assertItemMasterLines(body.lines); mrValue(body); },
  extend: (r) => {
    r.post('/:id/submit', requirePermission('inventory.create', 'inventory.update'), asyncHandler(async (req, res) => {
      /* The same path as the workflow screen: the purchase desk reviews it — no approval chain. */
      const { submitRequisition } = await import('../../services/procurementWorkflow.js');
      const out = await submitRequisition({ id: req.params.id, assignTo: req.body?.assignTo, note: req.body?.note, actor: req.user });
      ok(res, out.requisition, { approvalRequired: false });
    }));
  }
}));

router.use('/rfqs', crudRouter({
  model: Rfq, module: 'purchase', entityType: 'Rfq',
  searchable: ['number'], filters: ['status'], numberField: 'number',
  populate: [{ path: 'suppliers', select: 'code name' }],
  beforeCreate: async body=>{await (await import('../../services/supplierRegistration.js')).assertRegistered(body.suppliers);},
  beforeUpdate: async (doc,body)=>{if(body.suppliers){const added=body.suppliers.filter(s=>!doc.suppliers.map(String).includes(String(s)));if(added.length)await (await import('../../services/supplierRegistration.js')).assertRegistered(added);}}
}));

router.use('/supplier-quotations', crudRouter({
  model: SupplierQuotation, module: 'purchase', entityType: 'SupplierQuotation',
  searchable: ['number'], filters: ['supplier', 'rfq', 'status'], numberField: 'number',
  populate: [{ path: 'supplier', select: 'code name rating onTimeDeliveryPct qualityRejectPct' }],
  beforeCreate: async (payload) => computeTotals(payload),
  extend: (r) => {
    r.post('/:id/select', requirePermission('purchase.update'), asyncHandler(async (req, res) => {
      const quote = await SupplierQuotation.findById(req.params.id);
      if (!quote) throw notFound('Supplier quotation not found');
      if (quote.rfq) await SupplierQuotation.updateMany({ rfq: quote.rfq, _id: { $ne: quote._id } }, { $set: { selected: false } });
      quote.selected = true;
      await quote.save();
      await recordAudit({ action: 'UPDATE', module: 'purchase', entityType: 'SupplierQuotation', entityId: quote._id, entityNumber: quote.number, actor: req.user, message: 'Selected as winning quote' });
      ok(res, quote);
    }));
  }
}));

/* ------------------------------- Purchase orders ------------------------------- */

/*
 * A PO against a requisition goes through the requisition-aware path
 * (procurementWorkflow.createPurchaseOrder): the requisition must be approved,
 * quantities are capped at what is still outstanding, and the ordered
 * quantity is rolled onto the requisition in the same transaction. This
 * generic create used to accept a DRAFT requisition, order its full shortage
 * again and leave the requisition untouched — so the same requirement could
 * be ordered twice. A manual PO (no requisition) still uses the generic create.
 */
router.post('/orders', authenticate, guard('purchase.create', { label: 'PO against requisition' }), asyncHandler(async (req, res) => {
  /* No requisition: a manual PO, through the same service (Item Master tax, reason required). */
  if (!req.body?.materialRequest) {
    const { createPurchaseOrder: createPo } = await import('../../services/purchaseOrders.js');
    return created(res, await createPo({ ...req.body, lines: (req.body?.lines || []).map((l) => ({ ...l, item: l.item?._id || l.item })), actor: req.user }));
  }
  if(req.body.nationalProject||req.body.projectPoint)throw badRequest('Use the project-linked purchase order form for National project purchases.');
  const po = await createPurchaseOrder({
    requisitionId: req.body.materialRequest,
    paymentTerms: req.body.paymentTerms, paymentTermDays: req.body.paymentTermDays,
    termsTemplate: req.body.termsTemplate, termsVersion: req.body.termsVersion,
    supplierQuotationId: req.body.supplierQuotation,
    supplierId: req.body.supplier,
    lines: Array.isArray(req.body.lines) && req.body.lines.length
      ? req.body.lines.map((l) => ({ requisitionLine: l.materialRequestLine, item: l.item?._id || l.item, quantity: l.quantity, rate: l.rate, discountPct: l.discountPct, taxOverride: l.taxOverride }))
      : undefined,
    expectedDate: req.body.expectedDate,
    remarks: req.body.remarks,
    actor: req.user,
  });
  created(res, po);
}));

router.post('/orders/:id/terms', authenticate, guard('purchase.create', 'purchase.update'), asyncHandler(async (req, res) => {
  const { changePoTerms } = await import('../../services/poTermsChange.js');
  ok(res, await changePoTerms(req.params.id, req.body || {}, req.user));
}));

// A separate contractual amendment; the original approved order remains in force until decision.
router.get('/orders/:id/terms-revision', authenticate, guard('purchase.read'), asyncHandler(async (req,res)=>{
  const { reviewTermsRevision }=await import('../../services/poTermsRevision.js');
  ok(res,await reviewTermsRevision(req.params.id,req.user));
}));
router.post('/orders/:id/terms-revision', authenticate, guard('purchase.create','purchase.update'), asyncHandler(async (req,res)=>{
  const { proposeTermsRevision }=await import('../../services/poTermsRevision.js');
  ok(res,await proposeTermsRevision(req.params.id,req.body||{},req.user));
}));
router.post('/orders/:id/terms-revision/decision', authenticate, guard('purchase.approve'), asyncHandler(async (req,res)=>{
  const { decideTermsRevision }=await import('../../services/poTermsRevision.js');
  ok(res,await decideTermsRevision(req.params.id,req.body||{},req.user));
}));

router.use('/orders', crudRouter({
  model: PurchaseOrder, module: 'purchase', entityType: 'PurchaseOrder',
  listFilter: filter => withPartySearch(filter, 'supplier', Supplier),
  searchable: ['number'], filters: ['supplier', 'status', 'receiptStatus', 'billingStatus', 'poType', 'nationalProject'],
  populate: [{ path: 'supplier', select: 'code name' }, { path: 'salesOrder', select: 'number' }, { path: 'workOrder', select: 'number' }],
  /* The enquiry comes with the reason this supplier won it: shown on the order in the ERP, never printed. */
  detailPopulate: [{ path: 'lines.item', select: 'sku name uom' }, { path: 'rfq', select: 'number selectionReason awardReason' }],
  numberField: 'number',
  beforeCreate: async (payload) => {
    if (Object.keys(payload).some(key=>/^termsRevision/.test(key))) throw conflict('Use the T&C revision workflow.');
    if (payload.materialRequest) {
      const mr = await MaterialRequest.findById(payload.materialRequest).lean();
      if (!mr) throw badRequest('Material request not found');
      if (!['APPROVED', 'PARTIAL', 'DRAFT'].includes(mr.status)) throw conflict(`Material request is ${mr.status.toLowerCase()} and cannot drive a purchase order.`);
      if (mr.job) { payload.job = mr.job; payload.salesOrder = mr.salesOrder; }
      if (!payload.lines?.length) payload.lines = mr.lines.map(l => ({ item:l.item, quantity:l.shortageQty || l.quantity, requiredBy:l.requiredBy }));
    }
    computeTotals(payload);
  },
  /*
   * Lines of a PO are set when it is created (allocations, Item Master tax,
   * GST split). The generic edit may change header fields of a draft only —
   * editing lines here would bypass the requisition claim and the tax engine.
   */
  beforeUpdate: async (doc, body) => {
    if (!['DRAFT', 'REJECTED'].includes(doc.status)) throw conflict(`A ${doc.status.toLowerCase()} purchase order cannot be edited`);
    if (Object.keys(body).some(key => /^(terms|termsTitle|termsTemplate|termsVersion|termsChangedAt|termsRevision[^.]*)(\.|$)/.test(key)))
      throw conflict('Use Change T&C template on the purchase order.');
    for (const f of ['lines', 'subTotal', 'taxTotal', 'grandTotal', 'roundOff', 'cgstTotal', 'sgstTotal', 'igstTotal', 'supplyType', 'materialRequest', 'materialRequests', 'supplier', 'nationalProject', 'projectPoint', 'projectNumber', 'projectPointCode']) {
      if (Object.hasOwn(body, f)) throw conflict(`${f} is set when the PO is created. Cancel this draft and raise a new PO to change lines, supplier or tax.`);
    }
  },
  extend: (r) => {
    r.post('/:id/submit', requirePermission('purchase.create'), asyncHandler(async (req, res) => {
      const doc = await PurchaseOrder.findById(req.params.id);
      if (!doc) throw notFound('Purchase order not found');
      const out = await submitDocument({ doc, module: 'purchase', entityType: 'PurchaseOrder', user: req.user });
      ok(res, out.doc, { approvalRequired: out.required });
    }));

    /*
     * `approvals.approve` was accepted here as an alternative. These guards are
     * any-of, so it let every cross-desk approver — a sales manager, a plant head
     * acting outside their lane — sign off a purchase order. Module approvals
     * belong to the module, and the plant head already holds `purchase.approve`
     * in their own right.
     */
    r.post('/:id/decision', requirePermission('purchase.approve'), asyncHandler(async (req, res) => {
      const doc = await PurchaseOrder.findById(req.params.id);
      if (!doc) throw notFound('Purchase order not found');
      const out = await decideDocument({ doc, module: 'purchase', entityType: 'PurchaseOrder', requestId: req.body.requestId, action: req.body.action, comment: req.body.comment, user: req.user });
      if (out.doc.status === 'APPROVED') await PurchaseOrder.updateOne({ _id: doc._id, taxSnapshotAt: { $exists: false } }, { $set: { taxSnapshotAt: new Date() } });
      ok(res, out.doc, { approvalStatus: out.request.status });
    }));

    r.post('/:id/cancel', requirePermission('purchase.cancel'), asyncHandler(async (req, res) => {
      /*
       * One transaction: cancel the PO and give its unreceived quantity back to
       * the requisition (it stayed "ordered" before, so re-ordering was refused).
       * A second click finds it already cancelled and changes nothing.
       */
      const doc = await withTransaction(async (session) => {
        const po = await PurchaseOrder.findById(req.params.id).session(session);
        if (!po) throw notFound('Purchase order not found');
        if (po.status === 'CANCELLED') throw conflict(`${po.number} is already cancelled.`);
        if (po.receiptStatus && po.receiptStatus !== 'NOT_RECEIVED') throw conflict('Material already received — raise a purchase return instead');
        po.status = 'CANCELLED';
        await po.save({ session });
        await releaseRequisitionQty(po, session);
        await recordAudit({ action: 'CANCEL', module: 'purchase', entityType: 'PurchaseOrder', entityId: po._id, entityNumber: po.number, actor: req.user, message: req.body.reason }, session);
        return po;
      });
      ok(res, doc);
    }));
  }
}));

/* ------------------------------------ GRN -------------------------------------- */

/*
 * Goods receipts are the store's (round 66): the store creates the GRN from the gate entry, counts,
 * and posts it to the stock ledger. Purchase, Accounts and Quality read them.
 */
router.use('/grns', crudRouter({
  model: Grn, module: 'purchase', entityType: 'Grn',
  access: {
    read: ['inventory.read', 'purchase.read', 'accounts.read', 'quality.read'],
    create: ['inventory.create', 'inventory.update'],
    update: ['inventory.update'],
    delete: ['inventory.update', 'inventory.cancel'],
  },
  searchable: ['number', 'supplierDcNumber'], filters: ['supplier', 'purchaseOrder', 'status', 'qcStatus'],
  populate: [{ path: 'supplier', select: 'code name' }, { path: 'warehouse', select: 'code name' }],
  detailPopulate: [{ path: 'purchaseOrder', select: 'number status receiptStatus' }, { path: 'lines.item', select: 'sku name isBatchTracked isSerialTracked' }],
  numberField: 'number',
  /* A posted GRN is on the stock ledger; correct it with a return or adjustment, not an edit. */
  beforeUpdate: async (doc) => {
    if (['POSTED', 'CANCELLED', 'CLOSED', 'COMPLETED'].includes(doc.status)) throw conflict(`${doc.number} is ${String(doc.status).toLowerCase()} — it can no longer be edited.`);
  },
  beforeCreate: async (payload) => {
    if (payload.purchaseOrder) {
      const po = await PurchaseOrder.findById(payload.purchaseOrder).lean();
      if (!po) throw badRequest('Purchase order not found');
      if (!['APPROVED', 'RELEASED', 'PARTIAL'].includes(po.status)) throw conflict('Receive only against an approved purchase order');
      if (po.poType === 'SERVICE') throw conflict(`${po.number} is a service PO — record the service completion on the PO instead of a goods receipt.`);
      payload.supplier = po.supplier;
      payload.job = po.job;
      payload.salesOrder = po.salesOrder;
      payload.materialRequest = po.materialRequest;
      // Default accepted = received so a GRN without QC still posts cleanly.
      payload.lines = (payload.lines || []).map((l) => ({ ...l, acceptedQty: l.acceptedQty ?? l.receivedQty }));
    }
  },
  extend: (r) => {
    /** The GRN post is the single point where purchased stock enters the ledger. */
    r.post('/:id/post', requirePermission('inventory.post'), idempotent, asyncHandler(async (req, res) => {
      const out = await withTransaction(async (session) => {
        const grn = await Grn.findById(req.params.id).session(session);
        if (!grn) throw notFound('GRN not found');
        assertReadyToPost(grn, 'GRN');
        if (grn.kind === 'SERVICE') throw conflict(`${grn.number} is a service completion — it never moves stock.`);
        if (grn.qcStatus === 'PENDING') throw conflict('Inspection is still pending on this GRN');

        // Preserve stock identity and the actual agreed net price before any posting.
        // Existing posted receipts are immutable. New receipt lots must not blend with another receipt.
        const po=grn.purchaseOrder?await PurchaseOrder.findById(grn.purchaseOrder).session(session):null;
        if(grn.purchaseOrder&&!po)throw conflict('Linked purchase order is missing or outside this plant.');
        const sid=v=>String(v?._id||v||'');
        if(po&&(sid(po.supplier)!==sid(grn.supplier)||!po.plant||sid(po.plant)!==sid(grn.plant)))throw conflict('Receipt supplier or plant does not match the purchase order.');
        const keys=new Set(),accepted=[];
        for(const l of grn.lines){
          const q=Number(l.acceptedQty??l.receivedQty);
          if(!Number.isFinite(q)||q<0||q>Number(l.receivedQty))throw badRequest('Invalid accepted quantity.');
          if(!(q>0))continue;
          if(!l.batchNo)l.batchNo=grn.number+'-'+sid(l._id);
          const key=sid(l.item)+'|'+l.batchNo;
          if(keys.has(key))throw conflict('Repeated receipt batch '+l.batchNo+' for the same item. Use a distinct receipt lot for each line.');
          keys.add(key);accepted.push(l);
          if(po){
            const matches=po.lines.filter(x=>sid(x.item)===sid(l.item));
            const pl=l.purchaseOrderLine?po.lines.id(l.purchaseOrderLine):(matches.length===1?matches[0]:null);
            if(!pl||sid(pl.item)!==sid(l.item))throw conflict('Receipt line must match its exact purchase order line.');
            const actual=Number(l.rate),expected=lineRate(pl);
            if(!Number.isFinite(actual)||actual<0||Math.abs(actual-expected)>0.0001)throw conflict('Receipt rate differs from the agreed PO net rate. Correct the draft receipt or use an authorized PO amendment before posting.');
            l.purchaseOrderLine=pl._id;
          }
        }
        if(accepted.length){
          const old=await StockLedgerEntry.find({warehouse:grn.warehouse,direction:'IN',$or:accepted.map(l=>({item:l.item,batchNo:l.batchNo}))}).select('item batchNo').session(session).lean();
          if(old.length)throw conflict('Receipt lot '+old[0].batchNo+' already has inbound history. Use a new internal lot (for example '+grn.number+') and retain the supplier batch in remarks. Existing stock is unchanged.');
        }
        const entries = [];
        for (const line of grn.lines) {
          const acceptedQty = line.acceptedQty ?? line.receivedQty;
          if (!(acceptedQty > 0)) continue;
          /*
           * Receiving is the moment the item learns what it now costs to buy.
           * The moving average already moved here; this records the actual
           * price paid and who supplied it, which is the figure a quotation
           * should be priced from.
           */
          await fifo.recordPurchaseRate({
            item: line.item,
            rate: line.rate,
            supplier: grn.supplier,
            reference: grn.number,
            session
          });
          /* The supplier–item mapping learns the real price and date of this purchase. */
          await (await import('../../services/supplierItems.js')).recordPurchase({ item: line.item, supplier: grn.supplier, rate: line.rate, date: new Date() }, session);

          entries.push(await postMovementLine({
            item: line.item, warehouse: grn.warehouse, bin: line.bin, batchNo: line.batchNo,
            direction: 'IN', quantity: acceptedQty, unitCost: line.rate,
            movementType: 'RECEIPT',
            referenceType: 'Grn', referenceId: grn._id, referenceNumber: grn.number,
            user: req.user, remarks: line.remarks
          }, session));
        }

        if (grn.purchaseOrder) {
          if (po) {
            for (const line of grn.lines) {
              const poLine = po.lines.id(line.purchaseOrderLine) || po.lines.find((l) => String(l.item) === String(line.item));
              if (poLine) {
                poLine.receivedQty = round2((poLine.receivedQty || 0) + (line.acceptedQty ?? line.receivedQty));
                /*
                 * Re-checked inside the transaction. The pre-post check runs before it, so
                 * two GRNs on one PO posted together could each pass it; here the second
                 * one sees the first's receipt (or conflicts and is retried) and is refused.
                 */
                /* Quantity cancelled on the line (supplier refused) is no longer receivable. */
                const ceiling = round2(Math.max(0, Number(poLine.quantity || 0) - Number(poLine.cancelledQty || 0)) * (1 + tolerancePct() / 100));
                if (poLine.receivedQty > ceiling + 0.0005) {
                  throw conflict(`${grn.number}: posting would receive ${poLine.receivedQty} against ${poLine.quantity} ordered on ${po.number} (tolerance ${tolerancePct()}%).`);
                }
              }
            }
            const complete = po.lines.every((l) => (l.receivedQty || 0) >= Number(l.quantity || 0) - Number(l.cancelledQty || 0) - 0.0005);
            po.receiptStatus = complete ? 'RECEIVED' : 'PARTIAL';
            if (complete) po.status = 'COMPLETED';
            await po.save({ session });
          }
        }

        grn.status = 'POSTED';
        grn.postedAt = new Date();
        grn.postedBy = req.user._id;
        await grn.save({ session });

        await recordAudit({
          action: 'POST', module: 'purchase', entityType: 'Grn', entityId: grn._id, entityNumber: grn.number,
          actor: req.user, message: `Received ${entries.length} line(s) into stock`
        }, session);

        return { grn, ledgerEntries: entries.length };
      });
      if (out.grn.job) await refreshMaterialAvailability(out.grn.job);
      /* The work orders that were short of this material read their shortage again. */
      out.refreshedWorkOrders = (await refreshMaterialAfterReceipt({ grn: out.grn, actor: req.user })).length;
      ok(res, out);
    }));
  }
}));

/* --------------------------------- Vendor bills -------------------------------- */

function protectBillWorkflow(payload) {
  if (Object.keys(payload).some(k=>/^(sourceMatch|grnLinks|accountsSentAt|accountsSentBy|accountsMailedAt|accountsMailPending|match)(\.|$)/.test(k)))
    throw conflict('Use the bill workflow for matching and Accounts review.');
}
router.get('/bills/:id/payments', authenticate, requirePermission('accounts.read'), asyncHandler(async (req, res) => {
  const bill = await VendorBill.findById(req.params.id).select('supplier').lean();
  if (!bill) throw notFound('Vendor bill not found');
  const payments = await SupplierPayment.find({ supplier: bill.supplier, 'allocations.bill': bill._id, status: 'POSTED' })
    .select('number date mode referenceNo allocations attachments').sort({ date: -1, _id: -1 }).lean();
  ok(res, payments.map(({ allocations, ...pay }) => ({
    ...pay, amount: allocations.find(a => String(a.bill) === String(bill._id)).amount,
  })));
}));

router.use('/bills', crudRouter({
  access: { read: ['purchase.read', 'accounts.read'] },
  model: VendorBill, module: 'purchase', entityType: 'VendorBill',
  searchable: ['number', 'supplierBillNo'], filters: ['supplier', 'status', 'purchaseOrder'],
  populate: [{ path: 'supplier', select: 'code name gstin' }, { path: 'purchaseOrder', select: 'number' }],
  detailPopulate: [{ path: 'grns', select: 'number date' }, { path: 'lines.item', select: 'sku name' }],
  numberField: 'number',
  beforeCreate: async (payload) => {
    protectBillWorkflow(payload);
    /* The same supplier invoice booked twice is a double payment waiting to happen. */
    const billNo = String(payload.supplierBillNo || '').trim();
    if (billNo && payload.supplier) {
      const rx = new RegExp(`^\\s*${billNo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i');
      const dup = await VendorBill.findOne({ supplier: payload.supplier, supplierBillNo: rx, status: { $nin: ['CANCELLED', 'REJECTED'] } }).select('number').lean();
      if (dup) throw conflict(`Supplier invoice ${billNo} is already booked as ${dup.number}.`);
    }
    computeTotals(payload);
    payload.outstanding = payload.grandTotal;
  },
  beforeUpdate: async (doc,payload)=>{
    await draftsOnly('Vendor bill')(doc);
    protectBillWorkflow(payload);
    if(doc.sourceMatch || doc.accountsSentAt || doc.grns?.length) throw conflict('Cancel this receipt or forwarded bill and create a corrected draft.');
  },
  extend: (r) => {
    r.post('/:id/submit', requirePermission('purchase.create'), asyncHandler(async (req, res) => {
      const doc = await VendorBill.findById(req.params.id);
      if (!doc) throw notFound('Vendor bill not found');
      /* An approver approves a bill that agrees with the order and the receipts — or whose difference accounts has accepted. */
      if (doc.purchaseOrder) {
        const m = await (await import('../../services/procurementDesk.js')).matchBill(doc._id);
        if (m.status === 'EXCEPTION') throw conflict(`Clear the PO–GRN–invoice exceptions before approval — accounts accepts the difference with a reason, or the bill is cancelled and entered again: ${m.issues.map((i) => i.message).join(' ')}`, { code: 'MATCH_EXCEPTION', issues: m.issues });
      }
      const out = await submitDocument({ doc, module: 'purchase', entityType: 'VendorBill', user: req.user });
      ok(res, out.doc, { approvalRequired: out.required });
    }));

    r.post('/:id/post', requirePermission('accounts.post'), idempotent, asyncHandler(async (req, res) => {
      const out = await withTransaction(async (session) => {
        const bill = await VendorBill.findById(req.params.id).session(session);
        if (!bill) throw notFound('Vendor bill not found');
        assertReadyToPost(bill, 'vendor bill');
        if (bill.extraction?.source === 'AI' && !bill.extraction?.confirmedBy) {
          throw conflict('AI-extracted bills must be reviewed and confirmed by a person before posting');
        }
        /* PO–GRN–invoice match, re-checked here; billed quantity claimed on the GRN and PO lines. */
        await (await import('../../services/procurementDesk.js')).claimBilledQty(bill, session, req.user);

        const [ap, inventoryAcc, taxIn] = await Promise.all([
          Account.findOne({ code: '2000' }).session(session).lean(),
          Account.findOne({ code: '1300' }).session(session).lean(),
          Account.findOne({ code: '1400' }).session(session).lean()
        ]);
        if (!ap || !inventoryAcc) throw badRequest(`Chart of accounts is missing ${[!ap && 'Trade payables (2000)', !inventoryAcc && 'Inventory (1300)'].filter(Boolean).join(' and ')}. Add it with Finance › Chart of accounts › Standard accounts.`);
        /* A service PO's bill is an expense (job work, installation …), never inventory: 5250, else Factory overheads 5200. */
        const servicePo = bill.purchaseOrder ? (await PurchaseOrder.findById(bill.purchaseOrder).select('poType').session(session).lean())?.poType === 'SERVICE' : false;
        let costAcc = inventoryAcc;
        if (servicePo) {
          costAcc = (await Account.findOne({ code: '5250' }).session(session).lean()) || (await Account.findOne({ code: '5200' }).session(session).lean());
          if (!costAcc) throw badRequest('Chart of accounts is missing Job work and service charges (5250) — a service bill has nowhere to post. Add it with Finance › Chart of accounts › Standard accounts.');
        }

        const lines = [
          { account: costAcc._id, debit: round2(bill.subTotal), credit: 0, narration: `Bill ${bill.number}${servicePo ? ' — services' : ''}` },
          { account: ap._id, debit: 0, credit: bill.grandTotal, party: bill.supplier, partyType: 'Supplier', narration: 'Trade payable' }
        ];
        if (bill.taxTotal > 0) {
          if (!taxIn) throw badRequest('Chart of accounts is missing Input tax credit (1400) — the GST on this bill has nowhere to post. Add it with Finance › Chart of accounts › Standard accounts.');
          lines.push({ account: taxIn._id, debit: bill.taxTotal, credit: 0, narration: 'Input tax credit' });
        }
        /* Freight and other charges on the supplier's invoice are part of the landed cost (they were left
           out before, so a bill with freight posted out of balance and was refused). */
        const charges = round2(Number(bill.freight || 0) + Number(bill.otherCharges || 0));
        if (charges) lines.push({ account: costAcc._id, debit: Math.max(0,charges), credit: Math.max(0,-charges), narration: 'Freight / other charges (landed cost)' });
        /* The difference accounts accepted between the supplier's invoice total and the computed total. */
        const adj = round2(bill.match?.adjustment || 0);
        if (adj) lines.push({ account: costAcc._id, debit: adj > 0 ? adj : 0, credit: adj < 0 ? -adj : 0, narration: `Accepted invoice difference — ${bill.match?.overrideReason || 'accepted by accounts'}` });
        if (bill.roundOff) lines.push({ account: costAcc._id, debit: bill.roundOff > 0 ? bill.roundOff : 0, credit: bill.roundOff < 0 ? -bill.roundOff : 0, narration: 'Round off' });

        const je = await postJournal({
          date: bill.date, type: 'PURCHASE', lines,
          narration: `Vendor bill ${bill.number}`,
          referenceType: 'VendorBill', referenceId: bill._id, referenceNumber: bill.number,
          user: req.user, idempotencyKey: req.idempotencyKey
        }, session);

        bill.journalEntry = je._id;
        bill.status = 'POSTED';
        bill.outstanding = round2(bill.grandTotal - bill.amountPaid);
        await bill.save({ session });
        await Supplier.updateOne({ _id: bill.supplier }, { $inc: { outstanding: bill.outstanding } }, { session });
        return { bill, journalEntry: je };
      });
      ok(res, out);
    }));

    /** Human confirmation gate for AI-extracted bill data. */
    r.post('/:id/confirm-extraction', requirePermission('purchase.update'), asyncHandler(async (req, res) => {
      const bill = await VendorBill.findById(req.params.id);
      if (!bill) throw notFound('Vendor bill not found');
      Object.assign(bill, req.body.corrections || {});
      computeTotals(bill);
      bill.extraction = { ...(bill.extraction || {}), source: 'AI', confirmedBy: req.user._id, confirmedAt: new Date() };
      bill.outstanding = bill.grandTotal;
      await bill.save();
      await recordAudit({ action: 'UPDATE', module: 'purchase', entityType: 'VendorBill', entityId: bill._id, entityNumber: bill.number, actor: req.user, message: 'AI extraction reviewed and confirmed' });
      ok(res, bill);
    }));
  }
}));

router.use('/payments', crudRouter({
  model: SupplierPayment, module: 'accounts', entityType: 'SupplierPayment',
  searchable: ['number', 'referenceNo'], filters: ['supplier', 'status'], numberField: 'number',
  populate: [{ path: 'supplier', select: 'code name' }, { path: 'allocations.bill', select: 'number supplierBillNo' }],
  /* Allocations: same supplier, posted bills, within each bill's outstanding and the amount. A repeat reference is refused. */
  beforeCreate: async (payload, req) => {
    await checkPayment(payload);
    if (payload.evidenceIds !== undefined) {
      if (payload.allocations.length !== 1) throw badRequest('Attach evidence to one bill at a time.');
      payload.attachments = await billEvidence({ ids: payload.evidenceIds, billId: payload.allocations[0].bill, userId: req.user._id, FileAsset });
      delete payload.evidenceIds;
    } else delete payload.attachments;
  },
  beforeUpdate: async (doc, body) => {
    if (doc.status !== 'DRAFT') throw conflict(`${doc.number} is ${doc.status.toLowerCase()} — only a draft payment can change.`);
    delete body.attachments;
    delete body.supplier;
    const merged = { supplier: doc.supplier, mode: body.mode ?? doc.mode, referenceNo: body.referenceNo ?? doc.referenceNo, amount: body.amount ?? doc.amount, allocations: body.allocations ?? doc.allocations, bankAccount: body.bankAccount !== undefined ? body.bankAccount : doc.bankAccount };
    await checkPayment(merged, { exceptId: doc._id });
    if (doc.attachments?.length && (merged.allocations.length !== 1 || merged.allocations[0].bill !== String(doc.allocations[0]?.bill))) {
      throw badRequest('This draft has evidence on the original bill. Keep the same bill.');
    }
    body.amount = merged.amount; body.allocations = merged.allocations;
    if (body.referenceNo !== undefined) body.referenceNo = merged.referenceNo;
    if (body.bankAccount !== undefined) body.bankAccount = merged.bankAccount || undefined;
  },
  extend: (r) => {
    r.post('/:id/post', requirePermission('accounts.post'), idempotent, asyncHandler(async (req, res) => {
      const out = await withTransaction(async (session) => {
        const pay = await SupplierPayment.findById(req.params.id).session(session);
        if (!pay) throw notFound('Payment not found');
        return postPayment(pay, req.user, req.idempotencyKey, session);
      });
      ok(res, out);
    }));
    /* Finance's "Save and post": recorded and posted in one transaction — if the posting is refused, nothing is saved. */
    r.post('/record-and-post', requirePermission('accounts.post'), idempotent, asyncHandler(async (req, res) => {
      const b = req.body || {};
      const payload = { supplier: b.supplier, date: b.date, mode: b.mode, referenceNo: b.referenceNo, amount: b.amount, bankAccount: b.bankAccount || undefined, remarks: b.remarks, allocations: b.allocations };
      await checkPayment(payload, { forPosting: true });
      if (b.billId !== undefined) {
        const [line] = payload.allocations;
        if (payload.allocations.length !== 1 || line.bill !== b.billId || line.amount !== payload.amount || b.expectedOutstanding == null) {
          throw badRequest('The entire payment must be allocated to the selected bill. Refresh the balance.');
        }
      }
      const out = await withTransaction(async (session) => {
        if (b.evidenceIds !== undefined) {
          payload.attachments = await billEvidence({ ids: b.evidenceIds, billId: b.billId, userId: req.user._id, FileAsset, session });
        }
        const [pay] = await SupplierPayment.create([{ ...payload, number: await nextNumber('SupplierPayment'), status: 'DRAFT', createdBy: req.user._id }], { session });
        return postPayment(pay, req.user, req.idempotencyKey, session, b.billId ? b.expectedOutstanding : undefined);
      });
      await recordAudit({ action: 'CREATE', module: 'accounts', entityType: 'SupplierPayment', entityId: out.payment._id, entityNumber: out.payment.number, actor: req.user, message: `Paid and posted ₹${out.payment.amount} (${out.payment.mode}${out.payment.referenceNo ? ` ${out.payment.referenceNo}` : ''})` });
      created(res, out);
    }));
  }
}));

/**
 * Supplier payment checks, before anything is written: allocations against
 * the supplier's posted bills, the reference (one live payment per UTR /
 * cheque — refused, not warned), and the bank / cash account it went out of.
 */
async function checkPayment(payload, { forPosting = false, exceptId = null } = {}) {
  const desk = await import('../../services/procurementDesk.js');
  const v = await desk.validatePayment({ supplier: payload.supplier, amount: payload.amount, allocations: payload.allocations });
  payload.amount = v.amount; payload.allocations = v.allocations;
  const ref = String(payload.referenceNo || '').trim();
  payload.referenceNo = ref || undefined;
  if (payload.mode !== 'CASH' && !ref) throw badRequest('Enter the payment reference (UTR / cheque number).');
  await checkReference(payload.supplier, ref, exceptId);
  delete payload.confirmDuplicate;
  if (payload.bankAccount || forPosting) {
    const { resolveMoneyAccount } = await import('../../services/moneyAccounts.js');
    payload.bankAccount = (await resolveMoneyAccount(payload.bankAccount, { purpose: 'the payment was made from' }))._id;
  }
}

async function checkReference(supplier, ref, exceptId, session = null) {
  if (ref) {
    const rx = new RegExp(`^\\s*${ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i');
    const dup = await SupplierPayment.findOne({ supplier, referenceNo: rx, status: { $ne: 'CANCELLED' }, ...(exceptId ? { _id: { $ne: exceptId } } : {}) }).select('number status').session(session).lean();
    if (dup) {
      throw conflict(`${dup.number} (${String(dup.status).toLowerCase()}) already records reference ${ref} to this supplier. ${dup.status === 'DRAFT' ? `Open ${dup.number} and post it` : 'The same payment cannot be made twice'} — a second entry would pay the bills twice.`, { code: 'DUPLICATE_PAYMENT', payment: dup.number });
    }
  }
}

/** Dr payable · Cr bank / cash, bills settled, supplier balance — inside the caller's transaction. */
async function postPayment(pay, user, idempotencyKey, session, expected) {
  assertReadyToPost(pay, 'payment');
  await checkReference(pay.supplier, pay.referenceNo, pay._id, session);
  const { resolveMoneyAccount } = await import('../../services/moneyAccounts.js');
  const ap = await Account.findOne({ code: '2000' }).session(session).lean();
  if (!ap) throw badRequest('Chart of accounts is missing Trade payables (2000). Add it with Finance › Chart of accounts › Standard accounts.');
  const bank = await resolveMoneyAccount(pay.bankAccount, { session, purpose: 'the payment was made from' });

  /* Re-checked inside the transaction: each bill must still owe what is allocated to it. */
  const desk = await import('../../services/procurementDesk.js');
  const checked = await desk.validatePayment({ supplier: pay.supplier, amount: pay.amount, allocations: pay.allocations, session });
  if (pay.attachments?.length && pay.allocations.length === 1) {
    await billEvidence({ ids: pay.attachments.map(String), billId: pay.allocations[0].bill, userId: pay.createdBy, FileAsset, session });
  }
  await desk.applyPaymentAllocations(pay, session, checked, expected);

  const je = await postJournal({
    date: pay.date, type: 'PAYMENT',
    lines: [
      { account: ap._id, debit: pay.amount, credit: 0, party: pay.supplier, partyType: 'Supplier', narration: `Payment ${pay.number}` },
      { account: bank._id, debit: 0, credit: pay.amount, narration: `Paid from ${bank.code} ${bank.name}` }
    ],
    narration: `Supplier payment ${pay.number}`,
    referenceType: 'SupplierPayment', referenceId: pay._id, referenceNumber: pay.number,
    user, idempotencyKey: idempotencyKey || `supplier-payment:${pay._id}`
  }, session);

  if (je.referenceType !== 'SupplierPayment' || String(je.referenceId) !== String(pay._id)) {
    throw conflict('Payment request already posted. Check the payment history.');
  }
  pay.journalEntry = je._id;
  pay.bankAccount = bank._id;
  pay.status = 'POSTED';
  await pay.save({ session });
  // A supplier advance can make the ledger negative. Preserve the sign and settle in paise.
  const supplier = await Supplier.findById(pay.supplier).select('outstanding').session(session).lean();
  const before = supplier?.outstanding;
  if (!Number.isFinite(before)) throw conflict('Missing supplier balance. Nothing was posted.');
  const after = Math.sign(before) * storedPaise(Math.abs(before)) - paise(pay.amount);
  if (storedPaise(Math.abs(after) / 100) !== Math.abs(after)) throw conflict('Supplier balance out of range.');
  const result = await Supplier.updateOne({ _id: pay.supplier, outstanding: before },
    { $set: { outstanding: after / 100 } }, { session });
  if (result.matchedCount !== 1) throw conflict('Supplier balance could not be updated. Nothing was posted.');
  return { payment: pay, journalEntry: je };
}

router.use('/returns', crudRouter({
  model: PurchaseReturn, module: 'purchase', entityType: 'PurchaseReturn',
  searchable: ['number'], filters: ['supplier', 'status'], numberField: 'number',
  /* A posted return is on the stock ledger. */
  beforeUpdate: async (doc) => { if (doc.status && doc.status !== 'DRAFT') throw conflict(`${doc.number} is ${String(doc.status).toLowerCase()} — it can no longer be edited.`); },
  beforeDelete: async (doc) => { if (doc.status && doc.status !== 'DRAFT') throw conflict(`${doc.number} is ${String(doc.status).toLowerCase()} — it can no longer be removed.`); },
  extend: (r) => {
    r.post('/:id/post', requirePermission('inventory.post'), idempotent, asyncHandler(async (req, res) => {
      const out = await withTransaction(async (session) => {
        const doc = await PurchaseReturn.findById(req.params.id).session(session);
        if (!doc) throw notFound('Purchase return not found');
        assertReadyToPost(doc, 'purchase return');
        if (!doc.lines.length) throw badRequest('This return has no lines.');
        const grn = doc.grn ? await Grn.findById(doc.grn).session(session).lean() : null;
        if (doc.grn && !grn) throw badRequest('The goods receipt on this return was not found.');
        if (grn && grn.status !== 'POSTED') throw conflict(`${grn.number} is not posted — only received goods can be returned.`);
        for (const line of doc.lines) {
          if (!(Number(line.quantity) > 0)) throw badRequest('Every return line needs a quantity.');
          /* Against a GRN: never more than it received of the item, less what earlier returns took back. */
          let preferBatch = line.batchNo || '';
          if (grn) {
            const received = (grn.lines || []).filter((l) => String(l.item) === String(line.item));
            if (!received.length) throw conflict(`That item is not on ${grn.number}.`);
            const got = received.reduce((a, l) => a + Number(l.acceptedQty ?? l.receivedQty ?? 0), 0);
            const earlier = await PurchaseReturn.find({ grn: grn._id, status: 'POSTED', _id: { $ne: doc._id } }).session(session).lean();
            const back = earlier.reduce((a, r) => a + (r.lines || []).filter((l) => String(l.item) === String(line.item)).reduce((b, l) => b + Number(l.quantity || 0), 0), 0);
            const sameDoc = doc.lines.filter((l) => String(l.item) === String(line.item)).reduce((b, l) => b + Number(l.quantity || 0), 0);
            if (round2(back + sameDoc) > round2(got) + 0.0005) throw conflict(`${grn.number} received ${round2(got)} of this item and ${round2(back)} has already gone back — ${round2(sameDoc)} more cannot be returned.`);
            if (!preferBatch) preferBatch = received[0].batchNo || '';
          }
          /* Out of the receipt's own batch first (it is what came from this supplier), then FIFO. */
          const { issueFifo } = await import('../../services/stockService.js');
          await issueFifo({
            item: line.item, warehouse: doc.warehouse, batchNo: preferBatch || undefined, quantity: line.quantity,
            movementType: 'RETURN_OUT', referenceType: 'PurchaseReturn', referenceId: doc._id,
            referenceNumber: doc.number, user: req.user, remarks: line.reason
          }, session).catch(async (e) => {
            /* The receipt's batch has nothing left: take it FIFO from what is there. */
            if (preferBatch && !line.batchNo && /has no stock of this item/.test(e?.message || '')) {
              return issueFifo({ item: line.item, warehouse: doc.warehouse, quantity: line.quantity, movementType: 'RETURN_OUT', referenceType: 'PurchaseReturn', referenceId: doc._id, referenceNumber: doc.number, user: req.user, remarks: line.reason }, session);
            }
            throw e;
          });
        }
        doc.status = 'POSTED';
        await doc.save({ session });
        await recordAudit({ action: 'POST', module: 'purchase', entityType: 'PurchaseReturn', entityId: doc._id, entityNumber: doc.number, actor: req.user,
          message: `Returned ${doc.lines.length} line(s) to the supplier${grn ? ` against ${grn.number}` : ''}` }, session);
        return doc;
      });
      ok(res, out);
    }));
  }
}));

/** Reorder suggestions straight from balances vs item reorder levels. */
router.get('/reorder-suggestions', authenticate, requirePermission('purchase.read'), asyncHandler(async (req, res) => {
  const { rows, meta } = await thresholdStock(req.query, true);
  ok(res, rows, meta);
}));

export default router;

