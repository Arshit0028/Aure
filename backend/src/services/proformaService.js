import mongoose from 'mongoose';
import { badRequest, conflict } from '../utils/errors.js';
import { ProformaInvoice, CompanyProfile } from '../models/salesCrm.js';
import { computeSalesTotals, copyCommercials } from './salesTotals.js';
import { nextNumber } from './numberSeries.js';
import { renderSalesPdf } from './pdf/documentPdf.js';
import { sendDocumentEmail, renderTemplate, textToHtml } from './salesEmail.js';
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

  /*
   * A PI asks for the advance; it does not record the customer's acceptance and does not lock
   * the quotation — Sales can still change or revise it. Placing the order is what accepts and
   * locks it (quotations.routes.js punch-order).
   */
  if (['CANCELLED', 'REJECTED'].includes(quote.status) || quote.customerDecision === 'REJECTED') {
    throw conflict(`${quote.number} is ${String(quote.status).toLowerCase()} — a proforma cannot be raised against it.`);
  }
  if (['CONVERTED', 'PARTIALLY_ORDERED'].includes(quote.status)) {
    throw conflict(`${quote.number} already has orders against it — ask for the advance on the order instead.`);
  }
  const { assertCurrentRevision, ensureRooted } = await import('./quotationChain.js');
  await ensureRooted(quote, session);
  await assertCurrentRevision(quote, 'raise a proforma against');

  /* Billing and delivery address: the quotation's, else the lead's (its delivery address, else
     its address), else the customer master's. Sales can change the delivery address on the PI. */
  const { resolveDelivery, resolveBilling } = await import('./quotationOrders.js');
  const [lead, customer] = await Promise.all([
    quote.lead ? mongoose.model('Lead').findById(quote.lead._id || quote.lead).select('billingAddress shippingAddress').session(session || null).lean() : null,
    mongoose.model('Customer').findById(quote.customer._id || quote.customer).select('billingAddress shippingAddress city state stateCode pincode country').session(session || null).lean(),
  ]);
  const delivery = resolveDelivery({ quote, lead, customer });
  const billing = resolveBilling({ quote, lead, customer });

  const profile = await CompanyProfile.findOne({}).lean();
  const doc = new ProformaInvoice({
    ...copyCommercials(quote),
    ...(billing ? { billingAddress: billing } : {}),
    ...(delivery ? { shippingAddress: delivery.address, shippingAddressFrom: delivery.source } : {}),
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
  pushStatus(doc, 'DRAFT', { by: actor, reason: response ? `Auto-created on acceptance of ${quote.number}` : `Raised from ${quote.number}` });
  await doc.save({ session });

  await mongoose.model('Quotation').updateOne({ _id: quote._id }, { $set: { proformaInvoice: doc._id } }, session ? { session } : {});
  if (quote.lead) {
    await mongoose.model('Lead').updateOne({ _id: quote.lead }, { $set: { 'summary.proformaInvoice': doc._id } }, session ? { session } : {});
  }

  await timeline.proforma({
    lead: doc.lead, customer: doc.customer, action: 'CREATED',
    title: response ? `Proforma ${doc.number} raised automatically` : `Proforma ${doc.number} raised`,
    body: `From ${response || quote.customerDecision === 'ACCEPTED' ? 'accepted ' : ''}quotation ${quote.number}${doc.advanceAmount ? ` · advance due ${doc.advanceAmount.toFixed(2)}` : ''}`,
    entityType: 'ProformaInvoice', entityId: doc._id, entityNumber: doc.number,
    badge: 'DRAFT', amount: doc.grandTotal, actor, isSystem: true, session
  });
  await notify({
    recipients: [doc.owner, quote.createdBy].filter(Boolean),
    type: 'PROFORMA_CREATED', severity: 'SUCCESS',
    title: `Proforma ${doc.number} ready`,
    body: `${response ? 'Auto-generated' : 'Raised'} from ${quote.number}. Review the delivery address and send it for the advance.`,
    entityType: 'ProformaInvoice', entityId: doc._id, entityNumber: doc.number,
    link: `/sales/proforma/${doc._id}`, lead: doc.lead
  });
  await audit({
    action: 'CREATE', entityType: 'ProformaInvoice', entityId: doc._id, entityNumber: doc.number,
    actor, message: `${response ? 'Auto-created' : 'Raised'} from ${quote.number}`, after: snapshot(doc)
  });

  return { proforma: doc, created: true };
}

/**
 * Product Master only (round 67): a proforma raised or edited by hand lists Product Master products —
 * saleable and active, the quotation's rule (productMaster.assertSaleable). A line already on the
 * proforma keeps its product even if it was retired since.
 */
export async function assertProductLines(lines, existing = []) {
  if (!Array.isArray(lines)) return;
  const ref = (l) => String(l?.item?._id || l?.item || '');
  const missing = lines.map((l, i) => (ref(l) ? null : i + 1)).filter(Boolean);
  if (missing.length) throw badRequest(`Line ${missing.join(', ')}: choose the product from the Product Master — a proforma line cannot be typed in.`);
  const had = new Set((existing || []).map(ref).filter(Boolean));
  const fresh = [...new Set(lines.map(ref).filter((id) => !had.has(id)))];
  if (fresh.length) {
    const { assertSaleable } = await import('./productMaster.js');
    await assertSaleable(fresh);
  }
}

export async function createManual({ payload, actor, session }) {
  await assertProductLines(payload?.lines || []);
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
  if (payload?.lines !== undefined) await assertProductLines(payload.lines, proforma.lines);
  const before = snapshot(proforma);
  const { cleanDeliveryAddress } = await import('./quotationOrders.js');
  for (const [key, value] of Object.entries(payload)) {
    if (['number', 'origin', 'createdBy', 'approval', 'salesOrder', 'quotation', 'rootQuotation', 'status'].includes(key)) continue;
    if (key === 'shippingAddress') {
      const next = cleanDeliveryAddress(value) || undefined;
      if (JSON.stringify(next ?? null) !== JSON.stringify(proforma.shippingAddress ?? null)) {
        proforma.shippingAddress = next;
        proforma.shippingAddressFrom = 'EDITED';
      }
      continue;
    }
    if (key === 'shippingAddressFrom') continue;
    if (key === 'billingAddress') { proforma.billingAddress = cleanDeliveryAddress(value, 'Billing address') || undefined; continue; }
    proforma[key] = value;
  }
  proforma.updatedBy = actor._id;
  computeSalesTotals(proforma, { companyStateCode: await companyState() });
  await proforma.save({ session });
  await audit({ action: 'UPDATE', entityType: 'ProformaInvoice', entityId: proforma._id, entityNumber: proforma.number, actor, before, after: snapshot(proforma) });
  return proforma;
}

/**
 * Where the goods go, changed on the PI. Allowed until the order is placed — it is not a money
 * figure, so a PI already paid against can still be corrected — and the order placed from the
 * quotation takes it.
 */
export async function setDeliveryAddress({ proforma, address, actor, session }) {
  if (['CANCELLED', 'CONVERTED'].includes(proforma.status)) {
    throw conflict(`${proforma.number} is ${proforma.status.toLowerCase()} — ${proforma.status === 'CONVERTED' ? 'change the address on the sales order' : 'its address cannot change'}.`);
  }
  const { cleanDeliveryAddress } = await import('./quotationOrders.js');
  const { formatAddress } = await import('./partyAddress.js');
  const before = formatAddress(proforma.shippingAddress);
  const next = cleanDeliveryAddress(address);
  if (!next) throw conflict('Give the delivery address — at least the building / street.');
  proforma.shippingAddress = next;
  proforma.shippingAddressFrom = 'EDITED';
  proforma.updatedBy = actor._id;
  await proforma.save({ session });
  await audit({
    action: 'UPDATE', entityType: 'ProformaInvoice', entityId: proforma._id, entityNumber: proforma.number, actor,
    message: `Delivery address changed${before ? ` from "${before.replace(/\n/g, ', ')}"` : ''} to "${formatAddress(next).replace(/\n/g, ', ')}"`,
  });
  return proforma;
}

/**
 * The PI as a PDF, built fresh every time: it shows the advance still payable and, once money
 * has come in, what is received and what is left — figures that move with every receipt.
 * `archive: true` (sending) keeps a copy of exactly what was e-mailed, best-effort.
 */
export async function generatePdf({ proforma, actor, fileService, archive = false }) {
  const populated = await ProformaInvoice.findById(proforma._id)
    .populate('customer', 'name code gstin email phone contactPerson billingAddress shippingAddress city state stateCode pincode country')
    .populate('lines.item', 'sku name hsnCode')
    .populate('lines.uom', 'code name')
    .populate('owner', 'name email phone designation')
    .lean();

  const buffer = await renderSalesPdf({
    kind: 'PROFORMA',
    doc: populated,
    watermark: proforma.status === 'DRAFT' ? 'DRAFT' : undefined
  });

  /* Viewing and sending never depend on file storage: only the e-mailed copy is kept, best-effort. */
  const filename = `${String(proforma.number).replace(/[/\\]/g, '-')}.pdf`;
  let stored = null;
  if (archive) {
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

export async function sendProforma({ proforma, to, cc, bcc, subject, body, actor, fileService, session }) {
  if (proforma.status === 'CANCELLED') throw conflict(`${proforma.number} is cancelled.`);

  const pdf = await generatePdf({ proforma, actor, fileService, archive: true });
  /* The copy the customer receives leaves locked and registered (pdf/protect.js). */
  const { protectPdf } = await import('./pdf/protect.js');
  const buffer = await protectPdf(pdf.buffer, { kind: 'PROFORMA_INVOICE', number: proforma.number, plant: proforma.plant, actor, channel: 'EMAIL' });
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
    bcc,
    subject: subject || `Proforma invoice ${proforma.number}`,
    bodyHtml: body ? textToHtml(renderTemplate(body, vars)) : `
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
  createFromQuotation, createManual, updateProforma, setDeliveryAddress,
  generatePdf, sendProforma, recordPayment, cancelProforma
};
