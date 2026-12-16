import { Router } from 'express';
import multer from 'multer';
import { previewCivil, createCivilOrder, createCivilProducts, requireNationalPlant } from '../../../services/civilBoq.js';
import { requirePermission } from '../../../middleware/auth.js';
import mongoose from 'mongoose';
import { Handoff } from '../../../models/salesCrm.js';
import os from '../../../services/orderService.js';
import dd from '../../../services/dispatchDecision.js';
import { raiseHandoff } from '../../../services/handoffService.js';
import { toCsv } from '../../../services/salesExport.js';
import { audit } from '../../../services/salesAudit.js';
import { submitForApproval, decide } from '../../../services/salesApprovals.js';
import orderPolicy from '../../../services/orderPolicy.js';
import {
  can, load, asyncRoute, buildQuery, paginate, softDelete, inTransaction,
  ok, created, badRequest, conflict, notFound
} from './guards.js';

const router = Router();
const SalesOrder = () => mongoose.model('SalesOrder');

/* --------------------------------- Orders -------------------------------- */

router.get('/', can('sales.order.view'), asyncRoute(async (req, res) => {
  const spec = buildQuery(req, {
    searchable: ['number', 'customerPoNumber'],
    allowed: ['customer', 'lead', 'status', 'origin', 'owner', 'handoffStatus', 'invoiceStatus', 'dispatchStatus', 'priority'],
    scopeField: 'owner',
    defaultSort: '-date',
    dateField: 'date'
  });
  if (req.query.awaitingHandoff === 'true') {
    spec.query.status = 'CONFIRMED';
    spec.query.handoffStatus = { $in: ['PENDING', 'FAILED'] };
  }
  /* ?documents=pending — saved, not confirmed, and no customer PO / LOI on file yet. */
  if (req.query.documents === 'pending') Object.assign(spec.query, await orderPolicy.pendingDocumentsFilter());

  const result = await paginate(SalesOrder(), spec, [
    { path: 'customer', select: 'name code' },
    { path: 'lead', select: 'number companyName' },
    { path: 'owner', select: 'name' }
  ], '-lines -terms -statusHistory');
  /* Each unconfirmed order says whether it is still waiting for the customer's documents. */
  const open = result.data.filter((o) => !o.confirmedAt && o.status !== 'CANCELLED').map((o) => o._id);
  const pending = await orderPolicy.withoutCommitment(open);
  const rows = result.data.map((o) => ({ ...(o.toObject ? o.toObject() : o), pendingDocuments: pending.has(String(o._id)) }));
  ok(res, rows, result.meta);
}));

router.get('/:id/product-serials', can('sales.order.view'), load('SalesOrder'), asyncRoute(async (req,res)=>ok(res,await (await import('../../../services/productSerials.js')).orderSerials(req.doc))));

router.get('/warranty/register', can('sales.order.view'), asyncRoute(async (req,res)=>ok(res,await (await import('../../../services/warrantyRegister.js')).warrantyRegister({actor:req.user,after:req.query.after,search:req.query.search,limit:req.query.limit}))));

/* What stands between the order and confirmation: documents, approval — plain reasons. */
router.get('/:id/confirmation-check', can('sales.order.view'), load('SalesOrder'), asyncRoute(async (req, res) => {
  ok(res, await orderPolicy.confirmationCheck(req.doc));
}));

router.get('/export', can('sales.order.export'), asyncRoute(async (req, res) => {
  const spec = buildQuery(req, {
    searchable: ['number', 'customerPoNumber'],
    allowed: ['customer', 'lead', 'status', 'origin', 'owner', 'handoffStatus', 'invoiceStatus', 'dispatchStatus'],
    scopeField: 'owner', defaultSort: '-date', dateField: 'date'
  });
  const rows = await SalesOrder().find(spec.query).sort(spec.sort).limit(5000)
    .populate('customer', 'name').populate('lead', 'number').populate('owner', 'name').lean();

  const csv = toCsv(rows, [
    ['number', 'Number'], ['date', 'Date'], ['customer.name', 'Customer'],
    ['customerPoNumber', 'Customer PO'], ['lead.number', 'Lead'],
    ['status', 'Status'], ['handoffStatus', 'Handoff'], ['dispatchStatus', 'Dispatch'],
    ['invoiceStatus', 'Invoicing'], ['grandTotal', 'Total'],
    ['deliveryDate', 'Delivery'], ['owner.name', 'Owner']
  ]);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="sales-orders-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(csv);
}));

router.get('/:id', can('sales.order.view'), load('SalesOrder', {
  populate: [
    { path: 'customer', select: 'name code gstin email phone contactPerson billingAddress shippingAddress city state stateCode pincode country creditHold' },
    { path: 'lead', select: 'number companyName stage billingAddress shippingAddress' },
    /* Only what the ordered / balance position reads — not a panel quotation's cost sheets (round 117). */
    { path: 'quotation', select: 'number revisionNo grandTotal status freightCharges packingCharges otherCharges orderBalanceClosed lines._id lines.quantity lines.item lines.productName lines.productCode lines.description lines.uom lines.rate lines.taxRate lines.discountPercent lines.discountPct lines.discountAmount' },
    { path: 'proformaInvoice', select: 'number status advanceReceived grandTotal' },
    { path: 'lines.item', select: 'sku name hsnCode' },
    { path: 'lines.uom', select: 'code' },
    { path: 'owner', select: 'name email' },
    { path: 'productionHandoff', select: 'number status target lines' },
    { path: 'storeHandoff', select: 'number status target lines' }
  ]
}), asyncRoute(async (req, res) => {
  const approvalRequestId = req.doc.approval?.requestId || req.doc.approval?.request;
  const approval = approvalRequestId
    ? await mongoose.models.ApprovalRequest?.findById(approvalRequestId).populate('history.by', 'name').lean()
    : null;
  /* Where it is going: the order's own delivery address, else (orders punched before it was
     recorded) the lead's, else the customer master's — and which part of its quotation it is. */
  const o = req.doc;
  const { default: qo } = await import('../../../services/quotationOrders.js');
  const d = qo.resolveDelivery({ own: o.shippingAddress, lead: o.lead, customer: o.customer });
  const delivery = d ? { ...d, source: o.shippingAddress ? 'ORDER' : d.source } : null;
  let fromQuotation = null;
  if (o.quotation?._id) {
    const position = await qo.loadPosition(o.quotation.toObject ? o.quotation.toObject() : o.quotation).catch(() => null);
    if (position) {
      const idx = position.orders.findIndex((x) => String(x._id) === String(o._id));
      fromQuotation = {
        _id: o.quotation._id, number: o.quotation.number, status: o.quotation.status, state: position.state,
        partNo: idx >= 0 ? idx + 1 : null, orders: position.orders.map((x) => ({ _id: x._id, number: x.number, status: x.status, grandTotal: x.grandTotal })),
        balanceUnits: position.balanceUnits, quotedUnits: position.quotedUnits, orderedUnits: position.orderedUnits,
        lines: position.lines.map((l) => ({ _id: l._id, name: l.name, quoted: l.quoted, ordered: l.ordered, balance: l.balance, onThisOrder: (o.lines || []).filter((x) => String(x.quotationLine || '') === String(l._id)).reduce((t, x) => t + Number(x.quantity || 0), 0) })),
      };
    }
  }
  const billing = o.billingAddress ? { address:o.billingAddress,source:"ORDER" } : o.lead?.billingAddress ? {address:o.lead.billingAddress,source:"LEAD"} : {address:qo.resolveBilling({customer:o.customer}),source:"CUSTOMER"};
  ok(res, { order: o, approval, delivery, billing, fromQuotation });
}));

/*
 * Round 122 — mail the order: `customer` (order acknowledgement, with the PDF) or `shopfloor`
 * (its products and quantities, no prices, to the people on the floors that build it). From the
 * sender's own Gmail (services/mail/documentMail.js). GET drafts the mail; POST sends it.
 */
const ORDER_MAIL = { customer: ['composeOrderAck', 'sendOrderAck'], shopfloor: ['composeOrderShopfloor', 'sendOrderShopfloor'], dispatch: ['composeOrderDispatch', 'sendOrderDispatch'] };
const orderMail = (req) => {
  const fns = ORDER_MAIL[req.params.audience];
  if (!fns) throw notFound('There is no such mail for an order.');
  return fns;
};
router.get('/:id/mail/:audience', can('sales.order.send'), load('SalesOrder'), asyncRoute(async (req, res) => {
  const [compose] = orderMail(req);
  const { default: dm } = await import('../../../services/mail/documentMail.js');
  ok(res, await dm[compose](req.doc._id, req.user));
}));
router.post('/:id/mail/:audience', can('sales.order.send'), load('SalesOrder'), asyncRoute(async (req, res) => {
  const [, send] = orderMail(req);
  const { default: dm } = await import('../../../services/mail/documentMail.js');
  ok(res, await dm[send]({ id: req.doc._id, body: req.body || {}, actor: req.user }));
}));

/** Civil measured-work BOQ. Separate from panel import; preview never writes. */
const civilUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 1, fieldSize: 10000 } }).single('file');
router.get('/civil/availability', can('sales.order.punch'), asyncRoute(async (req,res) => {
  try { await requireNationalPlant(); ok(res,{enabled:true}); } catch(e) { if(e.code!=='CIVIL_PLANT_REQUIRED')throw e; ok(res,{enabled:false,reason:e.message}); }
}));
router.post('/civil/preview', can('sales.order.punch'), civilUpload, asyncRoute(async (req,res) => ok(res, await previewCivil(req.file))));
router.post('/civil/products', can('sales.order.punch'), requirePermission('sales.create'), civilUpload, asyncRoute(async (req,res) => {
  let body;try{body=JSON.parse(req.body?.data||'');}catch{throw badRequest('Invalid civil product review data.');}
  try{const result=await inTransaction(session=>createCivilProducts({file:req.file,body,actor:req.user,session}));created(res,result);}
  catch(e){if(e?.code===11000)throw conflict('A work product code was created concurrently or is unavailable. No batch was saved; review again.');throw e;}
}));
router.post('/civil/punch', can('sales.order.punch'), civilUpload, asyncRoute(async (req,res) => {
  let body; try { body = JSON.parse(req.body?.data || ''); } catch { throw badRequest('Invalid civil order review data.'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('Invalid civil order review data.');
  try {
    const result = await inTransaction(session => createCivilOrder({file:req.file, body, actor:req.user, session}));
    created(res, result.order);
  } catch(e) { if(e?.code === 11000 && (e.keyPattern?.civilImportKey || e.keyValue?.civilImportKey)) throw conflict('This customer, PO and schedule was already imported. No duplicate created.'); throw e; }
}));

/** Manual order punching — a customer PO with no preceding quotation. */
router.post('/', can('sales.order.punch'), asyncRoute(async (req, res) => {
  const result = await inTransaction((session) => os.punchManual({ payload: req.body, actor: req.user, session }));
  created(res, result.order);
}));

router.post('/:id/address-amendment', can('sales.order.edit'), load('SalesOrder'), asyncRoute(async (req,res)=>{
  const {changes,reason}=req.body||{};
  if(!changes || typeof changes!=='object' || Array.isArray(changes) || !Object.keys(changes).length || Object.keys(changes).some(k=>!['billingAddress','shippingAddress'].includes(k))) throw badRequest('Only Bill To and Ship To may be amended here.');
  const {amendOrder}=await import('../../../services/o2c/amend.js');
  ok(res,await amendOrder({soId:req.doc._id,changes,reason,actor:req.user}));
}));

router.patch('/:id', can('sales.order.edit'), load('SalesOrder'), asyncRoute(async (req, res) => {
  const doc = await inTransaction((session) => os.updateOrder({ order: req.doc, payload: req.body, actor: req.user, session }));
  ok(res, doc);
}));

/**
 * Confirmation releases the work. It is the one deliberate act between a punched order and
 * the shop floor, which is why it is a separate click rather than part of punching.
 */
router.post('/:id/submit', can('sales.order.edit'), load('SalesOrder'), asyncRoute(async (req, res) => {
  if (req.doc.confirmedAt) throw conflict('A confirmed sales order cannot be submitted again.');
  if (!['DRAFT', 'REJECTED', 'CHANGES_REQUESTED'].includes(req.doc.status)) throw conflict(`Sales order is ${req.doc.status.toLowerCase().replace(/_/g, ' ')}.`);
  const out = await submitForApproval({ doc: req.doc, documentType: 'SalesOrder', entityType: 'SalesOrder', actor: req.user });
  if (out.request?._id) req.doc.approval.requestId = out.request._id;
  await req.doc.save();
  ok(res, req.doc, { approvalRequired: out.required, approvalStatus: req.doc.approval?.status });
}));

router.post('/:id/decision', can('sales.order.edit', 'sales.approve'), load('SalesOrder'), asyncRoute(async (req, res) => {
  const requestId = req.doc.approval?.requestId || req.doc.approval?.request;
  if (!requestId) throw badRequest('This sales order has no open approval request.');
  const request = await mongoose.models.ApprovalRequest?.findById(requestId);
  if (!request) throw notFound('Approval request not found');
  const out = await decide({ request, doc: req.doc, action: req.body.action, actor: req.user, comment: req.body.comment, entityType: 'SalesOrder' });
  await req.doc.save();
  ok(res, req.doc, { approvalStatus: out.request.status });
}));

router.post('/:id/confirm', can('sales.order.convert'), load('SalesOrder'), asyncRoute(async (req, res) => {
  /*
   * Sales orders have no approval step (orderService.js): every order is created with
   * approval NOT_REQUIRED. This check used to accept only APPROVED, so it refused every order
   * — none can reach APPROVED without being sent for approval, and no screen does that. Only
   * an order actually sent for approval and not yet cleared is held here.
   */
  /* Approval (and, behind the PO gate, the customer's documents): one check for every path. */
  if (!req.doc.confirmedAt) {
    const check = await orderPolicy.confirmationCheck(req.doc);
    const held = check.blockers.find((b) => b.code.startsWith('APPROVAL') || b.code === 'CANCELLED');
    if (held) throw Object.assign(conflict(held.message), { code: held.code });
  }
  const wasConfirmed = Boolean(req.doc.confirmedAt);
  const doc = await inTransaction((session) => os.confirmOrder({
    order: req.doc, actor: req.user, reason: req.body?.reason,
    autoHandoff: req.body?.autoHandoff !== false, session
  }));
  /* Committed: Sales hands the order to Design (O2C-110). */
  if (!wasConfirmed && doc.confirmedAt) {
    const { onOrderConfirmed } = await import('../../../services/o2c/lifecycle.js');
    await onOrderConfirmed({ order: doc, actor: req.user });
  }
  ok(res, doc, { handoffStatus: doc.handoffStatus });
}));

router.post('/:id/cancel', can('sales.order.cancel'), load('SalesOrder'), asyncRoute(async (req, res) => {
  if (!req.body?.reason) throw badRequest('A cancellation needs a reason.');
  const doc = await inTransaction((session) => os.cancelOrder({ order: req.doc, reason: req.body.reason, actor: req.user, session }));
  ok(res, doc);
}));

router.delete('/:id', can('sales.order.delete'), load('SalesOrder'), asyncRoute(async (req, res) => {
  if (req.doc.status !== 'DRAFT') throw conflict('Only a draft order can be archived. Cancel it instead.');
  await softDelete(req.doc, req.user, req.body?.reason);
  await audit({ action: 'DELETE', entityType: 'SalesOrder', entityId: req.doc._id, entityNumber: req.doc.number, actor: req.user, req });
  ok(res, { archived: true });
}));

/* -------------------------------- Handoffs -------------------------------- */

router.get('/:id/handoffs', can('sales.production.view', 'sales.store.view'), load('SalesOrder'), asyncRoute(async (req, res) => {
  ok(res, await Handoff.find({ salesOrder: req.doc._id }).sort({ createdAt: 1 }).lean());
}));

/** "Punch to production" — one click, carrying quantities, dates, specs and drawings. */
router.post('/:id/punch-production', can('sales.production.handoff'), load('SalesOrder'), asyncRoute(async (req, res) => {
  const handoff = await inTransaction((session) => raiseHandoff({
    order: req.doc, target: 'PRODUCTION',
    lineIds: req.body?.lineIds, priority: req.body?.priority, notes: req.body?.notes,
    actor: req.user, session
  }));
  created(res, handoff);
}));

/** "Send material requirement to store" — the same act, aimed at the warehouse. */
router.post('/:id/send-to-store', can('sales.store.handoff'), load('SalesOrder'), asyncRoute(async (req, res) => {
  const handoff = await inTransaction((session) => raiseHandoff({
    order: req.doc, target: 'STORE',
    lineIds: req.body?.lineIds, priority: req.body?.priority, notes: req.body?.notes,
    actor: req.user, session
  }));
  created(res, handoff);
}));

/* ------------------------------ Invoice link ------------------------------ */

/**
 * Called by the invoicing module when an invoice is posted against this order. Exposed as a
 * route as well so an integration or a repair script can re-link without touching the DB.
 */
router.post('/:id/link-invoice', can('sales.invoice.create', 'sales.order.edit'), load('SalesOrder', { scopeField: null }), asyncRoute(async (req, res) => {
  const { invoiceId } = req.body;
  const SalesInvoice = mongoose.models.SalesInvoice;
  if (!SalesInvoice) throw conflict('The invoicing module is not installed.');

  const invoice = await SalesInvoice.findById(invoiceId).lean();
  if (!invoice) throw badRequest('No invoice with that id.');

  const order = await inTransaction((session) => os.linkInvoice({ order: req.doc, invoice, actor: req.user, session }));
  ok(res, order, { invoiceStatus: order.invoiceStatus, invoicedAmount: order.invoicedAmount });
}));

/**
 * Called by the dispatch module when a shipment is raised or its status changes.
 * Exposed as a route as well so an integration can link without importing the service.
 */
router.post('/:id/link-shipment', can('sales.dispatch.edit', 'sales.order.edit'), load('SalesOrder', { scopeField: null }), asyncRoute(async (req, res) => {
  const { shipmentId } = req.body;
  const Shipment = mongoose.models.Shipment;
  if (!Shipment) throw conflict('The dispatch module is not installed.');

  const shipment = await Shipment.findById(shipmentId).lean();
  if (!shipment) throw badRequest('No shipment with that id.');

  const order = await inTransaction((session) => os.linkShipment({ order: req.doc, shipment, actor: req.user, session }));
  ok(res, order, { dispatchStatus: order.dispatchStatus });
}));

router.post('/:id/refresh-invoices', can('sales.order.edit'), load('SalesOrder'), asyncRoute(async (req, res) => {
  ok(res, await os.refreshInvoiceStatus(req.doc._id));
}));

/* ========================================================================== *
 * Dispatch decision
 *
 * Production builds it, quality accepts it, the store releases it into finished
 * goods — and none of them knows whether it should actually go out. The
 * customer may be holding the site, the advance may be unpaid, three orders may
 * be waiting to ship together. Sales knows, because Sales is on the phone.
 *
 * So it is a decision with a name and a reason on it, not a status that becomes
 * true because stock arrived somewhere.
 * ========================================================================== */

/* Declared before '/:id/dispatch' — otherwise "queue" is read as an order id and this always fails. */
/** What the store should be shipping — Sales has cleared these and they have not gone yet. */
router.get('/queue/dispatch', can('sales.dispatch.view', 'sales.order.view'), asyncRoute(async (req, res) => {
  const rows = await dd.dispatchQueue({ decision: req.query.decision || 'YES', limit: req.query.limit });
  ok(res, rows, { count: rows.length });
}));

/** Can this go? The three gates, answered separately so the screen can say which is missing. */
router.get('/:id/dispatch', can('sales.dispatch.view', 'sales.order.view'), load('SalesOrder'), asyncRoute(async (req, res) =>
  ok(res, await dd.dispatchReadiness(req.params.id))));

router.post('/:id/dispatch-decision', can('sales.dispatch.edit', 'sales.order.edit'), load('SalesOrder'), asyncRoute(async (req, res) => {
  const order = await inTransaction((session) => dd.decideDispatch({
    order: req.doc,
    decision: req.body.decision,
    reason: req.body.reason,
    plannedFor: req.body.plannedFor,
    invoice: req.body.invoice,
    invoiceNumber: req.body.invoiceNumber,
    attachments: req.body.attachments,
    actor: req.user,
    session
  }));
  /* Round 110: released — Dispatch is told what can ship now (once committed, so it reads the release). */
  if (order?.dispatchDecision === 'YES') {
    const { dispatchReadinessSafe } = await import('../../../services/orderAutomation.js');
    await dispatchReadinessSafe(order._id, { cause: 'Sales released the order for dispatch', actor: req.user });
  }
  ok(res, order);
}));

export default router;


