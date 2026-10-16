import mongoose from 'mongoose';
import { conflict } from '../utils/errors.js';
import { ProformaInvoice, CompanyProfile } from '../models/salesCrm.js';
import { computeSalesTotals, copyCommercials } from './salesTotals.js';
import { nextNumber } from './numberSeries.js';
import { renderSalesPdf } from './pdf/documentPdf.js';
import { sendDocumentEmail, renderTemplate } from './salesEmail.js';
import { timeline } from './leadTimeline.js';
import { audit, snapshot, pushStatus } from './salesAudit.js';
import { notify } from './salesNotifications.js';

/**
 * Proforma invoices.
 *
 * The auto-create path fires the moment a quotation is accepted, because that is when
 * finance needs a document to collect the advance against. It is deliberately idempotent:
 * a second acceptance event (a retry, a double-clicked portal link) returns the existing
 * proforma rather than raising a duplicate the customer would have to reconcile.
 */

async function companyState() {
  const profile = await CompanyProfile.findOne({}).select('address gstin').lean();
  // The state code drives the CGST/SGST vs IGST split, so fall back to the GSTIN's own
  // first two digits when the address has not been filled in — they are the same number.
  return profile?.address?.stateCode || String(profile?.gstin || '').slice(0, 2);
}

export async function createFromQuotation({ quote, response, actor, advancePercent, session }) {
  const existing = await ProformaInvoice.findOne({
    quotation: quote._id, status: { $ne: 'CANCELLED' }, deletedAt: null
  });
  if (existing) return { proforma: existing, created: false };

  if (quote.customerDecision !== 'ACCEPTED') {
    throw conflict(`${quote.number} has not been accepted by the customer — a proforma cannot be raised against it.`);
  }

  const profile = await CompanyProfile.findOne({}).lean();
  const doc = new ProformaInvoice({
    ...copyCommercials(quote),
    number: await nextNumber('ProformaInvoice'),
    date: new Date(),
    validUntil: new Date(Date.now() + 1000 * 60 * 60 * 24 * 15),
    quotation: quote._id,
    rootQuotation: quote.rootQuotation,
    customerResponse: response?._id,
    origin: 'AUTO_FROM_QUOTATION',
    advancePercent: advancePercent ?? profile?.defaultAdvancePercent ?? 0,
    bankAccount: quote.bankAccount || profile?.bankAccounts?.find((b) => b.isDefault) || profile?.bankAccounts?.[0],
    owner: quote.owner,
    createdBy: actor?._id,
    status: 'DRAFT'
  });

  computeSalesTotals(doc, { companyStateCode: await companyState() });
  pushStatus(doc, 'DRAFT', { by: actor, reason: `Auto-created on acceptance of ${quote.number}` });
  await doc.save({ session });

  await mongoose.model('Quotation').updateOne({ _id: quote._id }, { $set: { proformaInvoice: doc._id } }, session ? { session } : {});
  if (quote.lead) {
    await mongoose.model('Lead').updateOne({ _id: quote.lead }, { $set: { 'summary.proformaInvoice': doc._id } }, session ? { session } : {});
  }

  await timeline.proforma({
    lead: doc.lead, customer: doc.customer, action: 'CREATED',
    title: `Proforma ${doc.number} raised automatically`,
    body: `From accepted quotation ${quote.number}${doc.advanceAmount ? ` · advance due ${doc.advanceAmount.toFixed(2)}` : ''}`,
    entityType: 'ProformaInvoice', entityId: doc._id, entityNumber: doc.number,
    badge: 'DRAFT', amount: doc.grandTotal, actor, isSystem: true, session
  });
  await notify({
    recipients: [doc.owner, quote.createdBy].filter(Boolean),
    type: 'PROFORMA_CREATED', severity: 'SUCCESS',
    title: `Proforma ${doc.number} ready`,
    body: `Auto-generated from ${quote.number}. Review and send for the advance.`,
    entityType: 'ProformaInvoice', entityId: doc._id, entityNumber: doc.number,
    link: `/sales/proforma/${doc._id}`, lead: doc.lead
  });
  await audit({
    action: 'CREATE', entityType: 'ProformaInvoice', entityId: doc._id, entityNumber: doc.number,
    actor, message: `Auto-created from ${quote.number}`, after: snapshot(doc)
  });

  return { proforma: doc, created: true };
}

export async function createManual({ payload, actor, session }) {
  const doc = new ProformaInvoice({
    ...payload,
    number: await nextNumber('ProformaInvoice'),
    origin: 'MANUAL',
    owner: payload.owner || actor._id,
    createdBy: actor._id,
    status: 'DRAFT'
  });
  computeSalesTotals(doc, { companyStateCode: await companyState() });
  pushStatus(doc, 'DRAFT', { by: actor, reason: 'Created manually' });
  await doc.save({ session });

  await timeline.proforma({
    lead: doc.lead, customer: doc.customer, action: 'CREATED',
    title: `Proforma ${doc.number} created`, entityType: 'ProformaInvoice',
    entityId: doc._id, entityNumber: doc.number, badge: 'DRAFT', amount: doc.grandTotal, actor, session
  });
  await audit({ action: 'CREATE', entityType: 'ProformaInvoice', entityId: doc._id, entityNumber: doc.number, actor, after: snapshot(doc) });
  return doc;
}

export async function updateProforma({ proforma, payload, actor, session }) {
  if (!['DRAFT', 'SENT'].includes(proforma.status)) {
    throw conflict(`${proforma.number} is ${proforma.status.toLowerCase()} and can no longer be edited.`);
  }
  const before = snapshot(proforma);
  for (const [key, value] of Object.entries(payload)) {
    if (['number', 'origin', 'createdBy', 'approval', 'salesOrder'].includes(key)) continue;
    proforma[key] = value;
  }
  proforma.updatedBy = actor._id;
  computeSalesTotals(proforma, { companyStateCode: await companyState() });
  await proforma.save({ session });
  await audit({ action: 'UPDATE', entityType: 'ProformaInvoice', entityId: proforma._id, entityNumber: proforma.number, actor, before, after: snapshot(proforma) });
  return proforma;
}

export async function generatePdf({ proforma, actor, fileService, force = false }) {
  /* An issued proforma prints the same every time: its archived copy is served when it can be read. */
  if (proforma.pdfFile && !force && ['SENT', 'PAID', 'PARTIALLY_PAID', 'CONVERTED'].includes(proforma.status)) {
    try {
      return { fileId: proforma.pdfFile, buffer: await fileService.readBuffer(proforma.pdfFile), regenerated: false };
    } catch (e) {
      console.warn(`[sales] ${proforma.number}: archived PDF could not be read (${e.message}) — rebuilding it`);
    }
  }
  const populated = await ProformaInvoice.findById(proforma._id)
    .populate('customer', 'name code gstin email phone billingAddress shippingAddress stateCode')
    .populate('lines.item', 'sku name hsnCode')
    .populate('lines.uom', 'code name')
    .populate('owner', 'name email phone designation')
    .lean();

  const buffer = await renderSalesPdf({
    kind: 'PROFORMA',
    doc: populated,
    watermark: proforma.status === 'DRAFT' ? 'DRAFT' : undefined
  });

  /* Viewing and sending never depend on file storage: a draft is not kept, an issued one is
     archived best-effort (retried next time if storage refuses). */
  const filename = `${String(proforma.number).replace(/[/\\]/g, '-')}.pdf`;
  let stored = null;
  if (proforma.status !== 'DRAFT') {
    try {
      stored = await fileService.store({
        buffer, filename, mimeType: 'application/pdf', category: 'proforma',
        entityType: 'ProformaInvoice', entityId: proforma._id, uploadedBy: actor?._id
      });
      await ProformaInvoice.updateOne({ _id: proforma._id }, { $set: { pdfFile: stored._id, pdfGeneratedAt: new Date() } });
    } catch (e) {
      console.warn(`[sales] ${proforma.number}: PDF not archived — ${e.message}`);
    }
  }
  return { fileId: stored?._id || null, buffer, filename: stored?.filename || filename, regenerated: true };
}

export async function sendProforma({ proforma, to, cc, subject, body, actor, fileService, session }) {
  if (proforma.status === 'CANCELLED') throw conflict(`${proforma.number} is cancelled.`);

  const pdf = await generatePdf({ proforma, actor, fileService });
  const buffer = pdf.buffer || await fileService.readBuffer(pdf.fileId);
  const customer = await mongoose.model('Customer').findById(proforma.customer).lean();

  const vars = {
    customerName: customer?.name,
    number: proforma.number,
    amount: new Intl.NumberFormat('en-IN', { style: 'currency', currency: proforma.currency || 'INR' }).format(proforma.grandTotal),
    advance: proforma.advanceAmount
      ? new Intl.NumberFormat('en-IN', { style: 'currency', currency: proforma.currency || 'INR' }).format(proforma.advanceAmount)
      : null
  };

  const log = await sendDocumentEmail({
    entityType: 'ProformaInvoice',
    entity: proforma,
    to: to || [customer?.email].filter(Boolean),
    cc,
    subject: subject || `Proforma invoice ${proforma.number}`,
    bodyHtml: body ? renderTemplate(body, vars) : `
      <p>Dear ${vars.customerName || 'Sir/Madam'},</p>
      <p>Thank you for the confirmation. Please find attached proforma invoice <strong>${proforma.number}</strong> for ${vars.amount}.</p>
      ${vars.advance ? `<p>An advance of <strong>${vars.advance}</strong> is due to release the order into production. Our bank details are on the invoice.</p>` : ''}
      <p>Do share the payment reference once done, and we will begin work.</p>`,
    attachments: [{
      filename: `${String(proforma.number).replace(/[/\\]/g, '-')}.pdf`,
      content: buffer, contentType: 'application/pdf', fileId: pdf.fileId, source: 'GENERATED_PDF'
    }],
    templateCode: 'PROFORMA_SEND',
    actor, session
  });

  proforma.sentAt = proforma.sentAt || new Date();
  proforma.lastEmail = log._id;
  proforma.emailCount = (proforma.emailCount || 0) + 1;
  if (proforma.status === 'DRAFT') pushStatus(proforma, 'SENT', { by: actor, reason: `Emailed to ${log.to.join(', ')}` });
  await proforma.save({ session });

  return { proforma, emailLog: log };
}

/** Advance receipt against the proforma. Moves it to PARTIALLY_PAID or PAID. */
export async function recordPayment({ proforma, amount, reference, paidAt, actor, session }) {
  const received = Number(proforma.advanceReceived || 0) + Number(amount || 0);
  proforma.advanceReceived = received;
  const target = received >= Number(proforma.grandTotal || 0) ? 'PAID'
    : received > 0 ? 'PARTIALLY_PAID' : proforma.status;
  if (target !== proforma.status) pushStatus(proforma, target, { by: actor, reason: `Received ${amount} — ref ${reference || 'n/a'}` });
  await proforma.save({ session });

  await timeline.payment({
    lead: proforma.lead, customer: proforma.customer, action: 'ADVANCE_RECEIVED',
    title: `Advance received against ${proforma.number}`,
    body: `Reference ${reference || 'not given'}`,
    entityType: 'ProformaInvoice', entityId: proforma._id, entityNumber: proforma.number,
    badge: target, amount, actor, occurredAt: paidAt, session
  });
  await audit({ action: 'PAYMENT', entityType: 'ProformaInvoice', entityId: proforma._id, entityNumber: proforma.number, actor, message: `${amount} — ${reference}` });
  return proforma;
}

export async function cancelProforma({ proforma, reason, actor, session }) {
  if (proforma.salesOrder) throw conflict(`${proforma.number} is already converted to an order.`);
  proforma.cancelledAt = new Date();
  proforma.cancelledBy = actor._id;
  proforma.cancelReason = reason;
  pushStatus(proforma, 'CANCELLED', { by: actor, reason });
  await proforma.save({ session });
  await cancelChain({ entityId: proforma._id, reason, actor, session });
  await timeline.proforma({
    lead: proforma.lead, customer: proforma.customer, action: 'CANCELLED',
    title: `${proforma.number} cancelled`, body: reason,
    entityType: 'ProformaInvoice', entityId: proforma._id, entityNumber: proforma.number, badge: 'CANCELLED', actor, session
  });
  await audit({ action: 'CANCEL', entityType: 'ProformaInvoice', entityId: proforma._id, entityNumber: proforma.number, actor, message: reason });
  return proforma;
}

export default {
  createFromQuotation, createManual, updateProforma,
  generatePdf, sendProforma, recordPayment, cancelProforma
};
