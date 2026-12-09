import { Router } from 'express';
import mongoose from 'mongoose';
import { ProformaInvoice } from '../../../models/salesCrm.js';
import pi from '../../../services/proformaService.js';
import { toCsv } from '../../../services/salesExport.js';
import { punchFromProforma } from '../../../services/orderService.js';
import { emailHistory } from '../../../services/salesEmail.js';
import { audit } from '../../../services/salesAudit.js';
import fileService from '../../../services/salesFiles.js';
import qo from '../../../services/quotationOrders.js';
import { idempotent } from '../../../middleware/idempotency.js';
import {
  can, load, asyncRoute, buildQuery, paginate, softDelete, inTransaction,
  ok, created, badRequest, conflict
} from './guards.js';

const router = Router();

router.get('/', can('sales.proforma.view'), asyncRoute(async (req, res) => {
  const spec = buildQuery(req, {
    searchable: ['number', 'notes'],
    allowed: ['customer', 'lead', 'status', 'quotation', 'origin', 'owner'],
    scopeField: 'owner',
    defaultSort: '-date',
    dateField: 'date'
  });
  if (req.query.unpaid === 'true') spec.query.status = { $in: ['SENT', 'PARTIALLY_PAID'] };

  const result = await paginate(ProformaInvoice, spec, [
    { path: 'customer', select: 'name code' },
    { path: 'quotation', select: 'number revisionNo' },
    { path: 'owner', select: 'name' }
  ], '-lines -terms -statusHistory');
  ok(res, result.data, result.meta);
}));

router.get('/:id', can('sales.proforma.view'), load('ProformaInvoice', {
  populate: [
    { path: 'customer', select: 'name code gstin email phone contactPerson billingAddress shippingAddress city state stateCode pincode country' },
    { path: 'quotation', select: 'number revisionNo grandTotal status customerDecision isLocked updatedAt' },
    { path: 'lead', select: 'number companyName billingAddress shippingAddress' },
    { path: 'lines.item', select: 'sku name hsnCode' },
    { path: 'lines.uom', select: 'code' },
    { path: 'owner', select: 'name email' },
    { path: 'salesOrder', select: 'number status' }
  ]
}), asyncRoute(async (req, res) => {
  const [emails, approval] = await Promise.all([
    emailHistory('ProformaInvoice', req.doc._id),
    req.doc.approval?.request
      ? mongoose.models.ApprovalRequest?.findById(req.doc.approval.request).populate('history.by', 'name').lean()
      : null
  ]);
  /* Where the goods go (the PI's own address, else the lead's, else the customer's), and how
     far the quotation behind it has been ordered — the PI page places orders through it. */
  const p = req.doc;
  const delivery = qo.resolveDelivery({ own: p.shippingAddress, lead: p.lead, customer: p.customer });
  const ordering = p.quotation?._id ? await qo.loadPosition(p.quotation._id).catch(() => null) : null;
  ok(res, { proforma: p, emails, approval, delivery: delivery ? { ...delivery, source: p.shippingAddress ? 'PROFORMA' : delivery.source, from: p.shippingAddress ? (p.shippingAddressFrom || null) : delivery.source } : null, ordering });
}));

/** Where the goods go — changed on the PI; the order placed from its quotation takes it. */
router.put('/:id/delivery-address', can('sales.proforma.edit'), load('ProformaInvoice'), asyncRoute(async (req, res) => {
  const doc = await inTransaction((session) => pi.setDeliveryAddress({ proforma: req.doc, address: req.body?.address, actor: req.user, session }));
  ok(res, doc);
}));

router.post('/', can('sales.proforma.create'), asyncRoute(async (req, res) => {
  const doc = await inTransaction((session) => pi.createManual({ payload: req.body, actor: req.user, session }));
  created(res, doc);
}));

router.patch('/:id', can('sales.proforma.edit'), load('ProformaInvoice'), asyncRoute(async (req, res) => {
  const doc = await inTransaction((session) => pi.updateProforma({ proforma: req.doc, payload: req.body, actor: req.user, session }));
  ok(res, doc);
}));

router.get('/:id/pdf', can('sales.proforma.view'), load('ProformaInvoice'), asyncRoute(async (req, res) => {
  const result = await pi.generatePdf({ proforma: req.doc, actor: req.user, fileService });
  const { protectPdf } = await import('../../../services/pdf/protect.js');
  const buffer = await protectPdf(result.buffer || await fileService.readBuffer(result.fileId), { kind: 'PROFORMA_INVOICE', number: req.doc.number, plant: req.doc.plant, actor: req.user });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${String(req.doc.number).replace(/[/\\]/g, '-')}.pdf"`);
  res.send(buffer);
}));

router.post('/:id/send', can('sales.proforma.send'), load('ProformaInvoice'), asyncRoute(async (req, res) => {
  const result = await pi.sendProforma({
    proforma: req.doc, to: req.body?.to, cc: req.body?.cc, bcc: req.body?.bcc,
    subject: req.body?.subject, body: req.body?.body,
    actor: req.user, fileService
  });
  ok(res, result.proforma, { emailLog: result.emailLog._id, sentTo: result.emailLog.to });
}));

/*
 * A payment against the PI is a customer receipt: recorded against the quotation the PI was
 * raised from (or its customer, for a PI without one) and linked to the PI, so it follows the
 * order to the final invoice. Saved as a draft for Finance to post, or posted at once by
 * someone with accounts.post — the same rules as Finance › Receipts.
 */
router.post('/:id/payment', can('sales.proforma.edit', 'sales.invoice.create'), load('ProformaInvoice'), asyncRoute(async (req, res) => {
  const post = req.body?.post === true;
  if (post && !['accounts.post', '*'].some((k) => req.user?.permissionSet?.has?.(k))) {
    throw Object.assign(new Error('Posting a receipt needs accounts.post — save it as a draft for Finance to post.'), { status: 403, statusCode: 403, expose: true, code: 'FORBIDDEN' });
  }
  const { createReceipt } = await import('../../../services/customerReceipts.js');
  const b = req.body || {};
  const receipt = await createReceipt({
    body: {
      proformaInvoice: req.doc._id, amount: b.amount, date: b.date || b.paidAt, mode: b.mode, referenceNo: b.referenceNo ?? b.reference,
      bankAccount: b.bankAccount || undefined, remarks: b.remarks,
    },
    actor: req.user, post,
  });
  res.status(201).json({ success: true, data: receipt });
}));

router.post('/:id/punch-order', can('sales.order.create'), idempotent, load('ProformaInvoice'), asyncRoute(async (req, res) => {
  const result = await inTransaction((session) => punchFromProforma({
    proforma: req.doc, payload: req.body || {}, actor: req.user, session
  }));
  if (result.order?.inquiry && result.order?.quotation) await (await import('../../../services/orderInquiry.js')).ensureInquiryHandover({ order: result.order, actor: req.user });
  /* A customer PO / LOI already on the lead goes onto the new order (services/orderPolicy.js). */
  if (result.created) await (await import('../../../services/orderPolicy.js')).carryCommitmentFromLead(result.order, req.user).catch(() => 0);
  res.status(result.created ? 201 : 200).json({ success: true, data: result.order, meta: { created: result.created } });
}));

router.post('/:id/cancel', can('sales.proforma.cancel'), load('ProformaInvoice'), asyncRoute(async (req, res) => {
  if (!req.body?.reason) throw badRequest('A cancellation needs a reason.');
  const doc = await inTransaction((session) => pi.cancelProforma({ proforma: req.doc, reason: req.body.reason, actor: req.user, session }));
  ok(res, doc);
}));

router.delete('/:id', can('sales.proforma.delete'), load('ProformaInvoice'), asyncRoute(async (req, res) => {
  if (req.doc.status !== 'DRAFT') throw conflict('Only a draft proforma can be archived. Cancel it instead.');
  await softDelete(req.doc, req.user, req.body?.reason);
  await audit({ action: 'DELETE', entityType: 'ProformaInvoice', entityId: req.doc._id, entityNumber: req.doc.number, actor: req.user, req });
  ok(res, { archived: true });
}));

export default router;
