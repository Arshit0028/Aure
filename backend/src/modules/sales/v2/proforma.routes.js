import { Router } from 'express';
import mongoose from 'mongoose';
import { ProformaInvoice } from '../../../models/salesCrm.js';
import pi from '../../../services/proformaService.js';
import { toCsv } from '../../../services/salesExport.js';
import { punchFromProforma } from '../../../services/orderService.js';
import { emailHistory } from '../../../services/salesEmail.js';
import { audit } from '../../../services/salesAudit.js';
import fileService from '../../../services/salesFiles.js';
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
    { path: 'customer', select: 'name code gstin email phone billingAddress shippingAddress' },
    { path: 'quotation', select: 'number revisionNo grandTotal' },
    { path: 'lead', select: 'number companyName' },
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
  ok(res, { proforma: req.doc, emails, approval });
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
  const buffer = result.buffer || await fileService.readBuffer(result.fileId);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${String(req.doc.number).replace(/[/\\]/g, '-')}.pdf"`);
  res.send(buffer);
}));

router.post('/:id/send', can('sales.proforma.send'), load('ProformaInvoice'), asyncRoute(async (req, res) => {
  const result = await pi.sendProforma({
    proforma: req.doc, to: req.body?.to, cc: req.body?.cc,
    subject: req.body?.subject, body: req.body?.body,
    actor: req.user, fileService
  });
  ok(res, result.proforma, { emailLog: result.emailLog._id, sentTo: result.emailLog.to });
}));

/*
 * Money is no longer noted on the proforma (that note never reached the books). Finance
 * records the receipt against the accepted quotation the proforma was raised from; the
 * proforma shows what is posted against it (advanceBooked).
 */
router.post('/:id/payment', can('sales.proforma.edit', 'sales.invoice.create'), load('ProformaInvoice'), asyncRoute(async (req, res) => {
  const q = req.doc.quotation ? await mongoose.model('Quotation').findById(req.doc.quotation).select('number').lean() : null;
  throw Object.assign(new Error(q
    ? `Receipts and advances are recorded by Finance against the accepted quotation ${q.number} (Quotation › Payments), so they reach the books. ${req.doc.number} shows what is posted there.`
    : `${req.doc.number} was not raised from a quotation: record the receipt in Finance › Receipts against the customer.`), {
    status: 409, statusCode: 409, expose: true, code: 'RECEIPT_ON_QUOTATION', details: { quotation: req.doc.quotation || null },
  });
}));

router.post('/:id/punch-order', can('sales.order.create'), load('ProformaInvoice'), asyncRoute(async (req, res) => {
  const result = await inTransaction((session) => punchFromProforma({
    proforma: req.doc, payload: req.body || {}, actor: req.user, session
  }));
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
