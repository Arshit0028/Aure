import { checkPanelLines } from './panelVoltage.js';
import mongoose from 'mongoose';
import { withTransaction } from '../config/db.js';
import { initialiseSerials, prepareSerialTracking } from './productSerials.js';
import { conflict } from '../utils/errors.js';
import { ProformaInvoice, CompanyProfile } from '../models/salesCrm.js';
import { computeSalesTotals, copyCommercials } from './salesTotals.js';
import { nextNumber } from './numberSeries.js';
import pm from './productMaster.js';
import { handoffSalesOrder, markHandoffFailed } from './handoffService.js';
import { createJobForSalesOrder } from './salesJobWorkflow.js';
import { timeline } from './leadTimeline.js';
import { audit, snapshot, pushStatus } from './salesAudit.js';
import { notify } from './salesNotifications.js';
import { linkQuotationReceipts, unlinkOrderReceipts } from './customerReceipts.js';
import qo from './quotationOrders.js';
import { isFullInquiryOrder } from './inquiryQuotationPolicy.js';

/**
 * Sales orders: punching, confirmation, and the links back to the lead.
 *
 * "Punching" is the act of turning a commitment into a firm order. It happens from an
 * accepted quotation in one click, from a proforma, or directly from a customer PO that
 * arrived with no quotation behind it. All three land in the same document with `origin`
 * recording which, so the funnel can tell a converted quote from a walk-in repeat.
 *
 * There is no approval step. An order punched from a quotation the customer has already
 * accepted is not a decision anyone needs to re-take — the commitment was made when they
 * accepted. Confirmation is a deliberate act by the salesperson, and it is what releases the
 * work to production and store.
 */

const SO = () => mongoose.model('SalesOrder');

async function companyState() {
  const profile = await CompanyProfile.findOne({}).select('address gstin').lean();
  return profile?.address?.stateCode || String(profile?.gstin || '').slice(0, 2);
}

async function creditPosition(customerId) {
  const customer = await mongoose.model('Customer')
    .findById(customerId).select('name creditLimit creditHold outstanding outstandingAmount').lean();
  return {
    name: customer?.name,
    onHold: Boolean(customer?.creditHold),
    limit: Number(customer?.creditLimit || 0),
    outstanding: Number(customer?.outstanding ?? customer?.outstandingAmount ?? 0)
  };
}

/* ------------------------------------------------------------------ *
 * Punching
 * ------------------------------------------------------------------ */

/**
 * One click from an accepted quotation to a firm order.
 *
 * Everything the quotation settled comes across: customer, lines, prices, taxes, delivery,
 * terms, specifications and annexures. The annexures matter most — production works from the
 * drawings, and re-attaching them by hand is where the wrong revision reaches the shop floor.
 */
export async function punchFromQuotation({ quote, payload = {}, actor, session }) {
  if (quote.customerDecision !== 'ACCEPTED') {
    throw conflict(`${quote.number} has not been accepted by the customer — an order can only be punched from an accepted quotation.`);
  }

  let linkedInquiry = null;
  if (quote.inquirySource) {
    const existing = await SO().findOne({ inquiry: quote.inquirySource, deletedAt: null }).session(session || null);
    if (existing) {
      if (String(existing.quotation) !== String(quote._id) || existing.status === 'CANCELLED') throw conflict('This inquiry already has another or cancelled order. Review it before proceeding.');
      return { order: existing, created: false, position: await qo.loadPosition(quote, session) };
    }
    if (!session) throw conflict('Inquiry-linked order conversion requires MongoDB transactions.');
    const { validateLinkedQuotation } = await import('./orderInquiry.js');
    linkedInquiry = (await validateLinkedQuotation({ quote, session, forOrder: true })).inquiry;
  }
  /* The same click sent twice (a double-click, a retry on a slow line) returns the order it made. */
  const requestKey = String(payload.requestKey || '').trim().slice(0, 80) || null;
  if (requestKey) {
    const again = await SO().findOne({ quotation: quote._id, punchRequestKey: requestKey }).session(session || null);
    if (again) return { order: again, created: false };
  }

  /* A quotation is ordered in parts: each order takes some lines, or some of a line's
     quantity, up to what is left (services/quotationOrders.js). */
  const position = await qo.loadPosition(quote, session);
  if (!position.open) {
    throw conflict(position.state === 'CLOSED'
      ? `${quote.number}'s balance was closed (${position.balanceClosed?.reason || 'no reason given'}) — open it again to order more.`
      : `${quote.number} is fully ordered on ${position.orders.map((o) => o.number).join(', ')} — nothing is left to order.`);
  }
  const plan = qo.planOrder({ quote, position, request: payload.lines, charges: payload.charges || {} });
  if (linkedInquiry) {
    if (!isFullInquiryOrder(plan, quote)) throw conflict('Inquiry-linked quotations require a full order; standalone quotations still allow partial orders.');
    const source = new Map(linkedInquiry.lines.map(l => [String(l._id), l]));
    plan.lines = plan.lines.map(l => { const src = source.get(String(l.inquiryLine)); return { ...l, bom: src.bom || undefined, bomVersion: src.bomVersion || undefined }; });
  }

  /* Where the goods go: what Sales set in the order dialog, else the PI's (Sales may have
     changed it there), else the quotation's, the lead's, the customer master's. */
  const [proforma, lead, customer] = await Promise.all([
    quote.proformaInvoice ? ProformaInvoice.findById(quote.proformaInvoice).select('shippingAddress billingAddress status').session(session || null).lean() : null,
    quote.lead ? mongoose.model('Lead').findById(quote.lead).select('billingAddress shippingAddress').session(session || null).lean() : null,
    mongoose.model('Customer').findById(quote.customer).select('billingAddress shippingAddress city state stateCode pincode country').session(session || null).lean(),
  ]);
  const chosen = qo.cleanDeliveryAddress(payload.shippingAddress);
  const delivery = chosen ? { address: chosen } : qo.resolveDelivery({ proforma, quote, lead, customer });
  const billing = (proforma?.billingAddress) || qo.resolveBilling({ quote, lead, customer });

  const order = await buildOrder({
    source: quote,
    origin: 'FROM_QUOTATION',
    extra: {
      quotation: quote._id,
      ...(linkedInquiry ? { inquiry: linkedInquiry._id, inquiryNumber: linkedInquiry.number } : {}),
      rootQuotation: quote.rootQuotation,
      acceptedRevisionNo: quote.revisionNo,
      lead: quote.lead,
      customerResponse: quote.latestResponse,
      customerPoNumber: payload.customerPoNumber || quote.customerPoNumber,
      customerPoDate: payload.customerPoDate || quote.customerPoDate,
      proformaInvoice: quote.proformaInvoice,
      quotationLinesTracked: true,
      ...(requestKey ? { punchRequestKey: requestKey } : {}),
      ...plan.charges,
      ...(delivery?.address ? { shippingAddress: delivery.address } : {}),
      ...(billing ? { billingAddress: billing } : {}),
      // Carried so production and store see the same drawings the customer approved.
      attachments: (quote.attachments || []).map((a) => {
        const { _id, ...rest } = (a.toObject ? a.toObject() : a);
        return rest;
      })
    },
    payload: { ...payload, lines: plan.lines },
    actor, session
  });

  const after = await qo.syncQuotationOrders({
    quoteId: quote._id, actor, session,
    reason: `Order ${order.number} punched${plan.takesAll ? (position.anyOrdered ? ' for the balance' : '') : ' for part of it'}`,
  });

  if (linkedInquiry) {
    const updated = await mongoose.model('OrderInquiry').updateOne({ _id: linkedInquiry._id, salesOrder: null, status: 'APPROVED' }, { $set: { salesOrder: order._id, salesOrderNumber: order.number, status: 'CONVERTED', convertedAt: new Date(), convertedBy: actor._id, convertedByName: actor.name }, $push: { history: { at: new Date(), by: actor._id, byName: actor.name, action: 'CONVERTED', note: 'From quotation ' + quote.number + ' to ' + order.number } } }, { session });
    if (updated.modifiedCount !== 1) throw conflict('The inquiry changed during conversion. Retry.');
  }
  /* Money already received against the quotation now belongs to the order too (the first order
     punched from it takes it; its invoices adjust it). */
  await linkQuotationReceipts({ order, actor, session });

  const partNo = after?.orders?.length || 1;
  await timeline.order({
    lead: order.lead, customer: order.customer, action: 'PUNCHED',
    title: `Sales order ${order.number} punched from ${quote.number}${after?.state === 'PARTIAL' || partNo > 1 ? ` (part order ${partNo})` : ''}`,
    body: [
      `Revision ${quote.revisionNo}`,
      order.customerPoNumber ? `customer PO ${order.customerPoNumber}` : 'no customer PO recorded',
      after ? qo.describe(after) : null,
    ].filter(Boolean).join(' · '),
    entityType: 'SalesOrder', entityId: order._id, entityNumber: order.number,
    badge: order.status, amount: order.grandTotal, actor, session
  });

  return { order, created: true, position: after };
}

export async function punchFromProforma({ proforma, payload = {}, actor, session }) {
  /* A PI raised from a quotation orders through it, so the balance, the part orders and the
     lock all follow the quotation — with the PI's delivery address. */
  if (proforma.quotation) {
    const quote = await mongoose.model('Quotation').findById(proforma.quotation._id || proforma.quotation).session(session || null);
    if (quote) {
      if (quote.customerDecision !== 'ACCEPTED') {
        const { recordCustomerResponse } = await import('./quotationService.js');
        await recordCustomerResponse({
          quote, action: 'ACCEPTED', channel: 'INTERNAL', actor, session,
          comments: `Accepted when the order was placed from proforma ${proforma.number}`,
          poNumber: payload.customerPoNumber, poDate: payload.customerPoDate,
        });
      }
      return punchFromQuotation({
        quote,
        payload: { ...payload, shippingAddress: payload.shippingAddress || proforma.shippingAddress || undefined },
        actor, session,
      });
    }
  }
  if (proforma.salesOrder) {
    const existing = await SO().findById(proforma.salesOrder);
    if (existing && existing.status !== 'CANCELLED') return { order: existing, created: false };
  }

  const order = await buildOrder({
    source: proforma,
    origin: 'FROM_PROFORMA',
    extra: {
      proformaInvoice: proforma._id,
      quotation: proforma.quotation,
      rootQuotation: proforma.rootQuotation,
      lead: proforma.lead,
      customerPoNumber: payload.customerPoNumber,
      customerPoDate: payload.customerPoDate
    },
    payload, actor, session
  });

  await ProformaInvoice.updateOne({ _id: proforma._id }, { $set: { salesOrder: order._id, status: 'CONVERTED' } }, session ? { session } : {});
  if (proforma.quotation) {
    await mongoose.model('Quotation').updateOne({ _id: proforma.quotation }, { $set: { salesOrder: order._id, status: 'CONVERTED' } }, session ? { session } : {});
    await linkQuotationReceipts({ order, actor, session });
  }

  await timeline.order({
    lead: order.lead, customer: order.customer, action: 'PUNCHED',
    title: `Sales order ${order.number} punched from proforma ${proforma.number}`,
    entityType: 'SalesOrder', entityId: order._id, entityNumber: order.number,
    badge: order.status, amount: order.grandTotal, actor, session
  });
  return { order, created: true };
}

/** A customer PO with no preceding quotation, or a repeat order. */
export async function punchManual({ payload, actor, session, civilControl = null }) {
  /*
   * Order punching quotes from the Product Master, same as everything else.
   *
   * `punchFromQuotation` and `punchFromProforma` copy lines from a document
   * whose lines were already validated when it was created, so they inherit the
   * rule. `punchManual` is the one that takes lines straight from a caller, and
   * it was the remaining way a raw material could reach a customer document.
   */
  if (payload?.lines?.length) payload.lines = await pm.hydrateLines(payload.lines);

  if (!payload.customer) throw conflict('A manually punched order needs a customer.');
  if (!payload.lines?.length) throw conflict('A manually punched order needs at least one line.');

  const order = await buildOrder({
    source: payload,
    origin: payload.origin === 'REPEAT_ORDER' ? 'REPEAT_ORDER' : 'MANUAL_PUNCH',
    extra: { lead: payload.lead, customerPoNumber: payload.customerPoNumber, customerPoDate: payload.customerPoDate, ...(civilControl || {}) },
    payload, actor, session
  });

  await timeline.order({
    lead: order.lead, customer: order.customer, action: 'PUNCHED_MANUAL',
    title: `Sales order ${order.number} punched directly`,
    body: order.customerPoNumber ? `Customer PO ${order.customerPoNumber}` : 'No preceding quotation',
    entityType: 'SalesOrder', entityId: order._id, entityNumber: order.number,
    badge: order.status, amount: order.grandTotal, actor, session
  });
  return { order, created: true };
}

/**
 * An approved order inquiry becomes its sales order (services/orderInquiry.js convertToOrder, which
 * holds the one-inquiry-one-order claim). Lines come from the inquiry — product, quantity, the
 * specification, the approved costing and the BOM Design settled — checked like any punched line.
 */
export async function punchFromInquiry({ inquiry, payload, actor, session }) {
  if (payload?.lines?.length) payload.lines = await pm.hydrateLines(payload.lines);
  if (!payload.customer) throw conflict(`${inquiry.number} has no customer on the Customer Master — choose one before converting it.`);
  if (!payload.lines?.length) throw conflict(`${inquiry.number} has no lines to order.`);
  /* Where the goods go and whom to bill: the dialog's, else the lead's, else the customer master's. */
  const [lead, customer] = await Promise.all([
    inquiry.lead ? mongoose.model('Lead').findById(inquiry.lead).select('billingAddress shippingAddress').session(session || null).lean() : null,
    mongoose.model('Customer').findById(payload.customer).select('billingAddress shippingAddress city state stateCode pincode country').session(session || null).lean(),
  ]);
  const chosen = qo.cleanDeliveryAddress(payload.shippingAddress);
  const delivery = chosen ? { address: chosen } : qo.resolveDelivery({ lead, customer });
  const billing = qo.resolveBilling({ lead, customer });
  const order = await buildOrder({
    source: { ...payload, owner: inquiry.owner },
    origin: 'FROM_INQUIRY',
    extra: {
      inquiry: inquiry._id, inquiryNumber: inquiry.number, lead: inquiry.lead || undefined,
      customerPoNumber: payload.customerPoNumber, customerPoDate: payload.customerPoDate,
      ...(delivery?.address ? { shippingAddress: delivery.address } : {}),
      ...(billing ? { billingAddress: billing } : {}),
    },
    payload, actor, session
  });
  await timeline.order({
    lead: order.lead, customer: order.customer, action: 'PUNCHED',
    title: `Sales order ${order.number} from order inquiry ${inquiry.number}`,
    body: order.customerPoNumber ? `Customer PO ${order.customerPoNumber}` : 'No customer PO recorded yet',
    entityType: 'SalesOrder', entityId: order._id, entityNumber: order.number,
    badge: order.status, amount: order.grandTotal, actor, session
  });
  return { order, created: true };
}

async function buildOrder({ source, origin, extra, payload, actor, session }) {
  if(!session)return withTransaction(s=>buildOrder({source,origin,extra,payload,actor,session:s}));
  const SalesOrder = SO();
  const credit = await creditPosition(source.customer || payload.customer);

  const order = new SalesOrder({
    ...copyCommercials(source, {}),
    ...extra,
    ...(payload.lines ? { lines: payload.lines } : {}),
    number: await nextNumber(extra?.civilImportKey ? 'NationalCivilOrder' : 'SalesOrder', {plant:origin === 'MANUAL_PUNCH' || origin === 'REPEAT_ORDER' ? undefined : source.plant}),
    date: payload.date || new Date(),
    origin,
    punchedAt: new Date(),
    punchedBy: actor._id,
    deliveryDate: payload.deliveryDate || source.deliveryDate,
    warehouse: payload.warehouse || source.warehouse || undefined, // '' would not cast to an id
    priority: payload.priority || 'NORMAL',
    owner: source.owner || actor._id,
    createdBy: actor._id,
    status: 'DRAFT',
    handoffStatus: 'PENDING',
    invoiceStatus: 'NOT_INVOICED',
    dispatchStatus: 'NOT_DISPATCHED'
  });

  computeSalesTotals(order, { companyStateCode: await companyState() });
  pushStatus(order, 'DRAFT', { by: actor, reason: `Punched (${origin.replace(/_/g, ' ').toLowerCase()})` });
  await order.save({ session });
  await prepareSerialTracking(order,session);
  await order.save({session});
  await initialiseSerials(order,session);

  if (order.lead) {
    await mongoose.model('Lead').updateOne({ _id: order.lead }, {
      $set: { stage: 'WON', lastActivityAt: new Date() }
    }, session ? { session } : {});
  }

  /*
   * Credit hold is surfaced, not enforced. Blocking the punch would leave the salesperson
   * with an accepted quotation and nowhere to put it; finance needs to see the order to
   * decide, and confirmation is the point where the money question actually bites.
   */
  if (credit.onHold) {
    await notify({
      recipients: [order.owner].filter(Boolean),
      type: 'CREDIT_HOLD', severity: 'CRITICAL',
      title: `${credit.name} is on credit hold`,
      body: `${order.number} is punched. Finance should clear the hold before it is confirmed.`,
      entityType: 'SalesOrder', entityId: order._id, entityNumber: order.number,
      link: `/sales/orders/${order._id}`, lead: order.lead
    });
  }

  await audit({ action: 'CREATE', entityType: 'SalesOrder', entityId: order._id, entityNumber: order.number, actor, message: origin, after: snapshot(order) });
  return order;
}

/* ------------------------------------------------------------------ *
 * Confirmation
 * ------------------------------------------------------------------ */

/**
 * Confirmation is the point of no return: the order becomes a commitment and production and
 * store are told. The handoff fires here and nowhere else.
 */
export async function confirmOrder({ order, actor, reason, session, autoHandoff = true }) {
  if (order.confirmedAt) return order;
  if (!session) {
    let changed=false;
    const confirmed = await withTransaction(async s => { const fresh=await SO().findById(order._id).session(s); if(!fresh) throw conflict('Sales Order no longer exists.'); changed=!fresh.confirmedAt; return confirmOrder({order:fresh,actor,reason,session:s,autoHandoff}); });
    if(changed) await (await import('./o2c/lifecycle.js')).onOrderConfirmed({order:confirmed,actor});
    return confirmed;
  }
  if (order.civilImportKey && (order.subTotal !== order.civilContractSubtotal || order.taxTotal !== order.civilContractTax || order.grandTotal !== order.civilContractTotal)) throw conflict('Civil contract totals changed. Review the original award before confirming.');
  if (order.status === 'CANCELLED') throw conflict(`${order.number} is cancelled.`);
  if (order.inquiry && order.quotation) await (await import('./orderInquiry.js')).ensureInquiryHandover({ order, actor });
  /* Order-to-cash: the customer PO is reviewed and clear before the order is created (O2C-106..109). */
  const o2c = await import('./o2c/gates.js');
  await checkPanelLines(order.lines, mongoose.model('Item'), session);
  await o2c.assertConfirmable(order);

  await prepareSerialTracking(order, session);
  order.confirmedAt = new Date();
  order.confirmedBy = actor._id;
  // SalesOrder.status keeps the application's existing document-status vocabulary
  // (APPROVED/PARTIAL/etc.). Confirmation is represented by confirmedAt + workflowStatus,
  // avoiding an invalid status value while giving the execution pipeline its own state.
  order.workflowStatus = 'CONFIRMED';
  order.statusHistory = order.statusHistory || [];
  order.statusHistory.push({
    from: order.status, to: 'CONFIRMED', at: new Date(),
    by: actor._id, byName: actor.name, reason: reason || 'Confirmed by sales'
  });
  await order.save({ session });
  await initialiseSerials(order, session);

  await timeline.order({
    lead: order.lead, customer: order.customer, action: 'CONFIRMED',
    title: `${order.number} confirmed`,
    body: `${(order.lines || []).length} line(s) released to production and store`,
    entityType: 'SalesOrder', entityId: order._id, entityNumber: order.number,
    badge: 'CONFIRMED', amount: order.grandTotal, actor, session
  });

  // New execution architecture: confirmation creates exactly one Job.
  // Legacy handoffs are intentionally not created for new orders; Engineering is the gate
  // between Sales and the Store/Production desks. Existing legacy handoffs remain readable.
  try {
    await createJobForSalesOrder({ order, actor, session });
  } catch (err) {
    console.error('[sales] job creation failed for', order.number, err.message);
    throw err;
  }

  /* Sales hands the confirmed order to Design for technical review (O2C-110). Inside a transaction
     the caller does this once it has committed (orders.routes.js), so the handover is never recorded
     for a confirmation that was rolled back. */
  if (!session) {
    const { onOrderConfirmed } = await import('./o2c/lifecycle.js');
    await onOrderConfirmed({ order, actor });
  }

  await audit({ action: 'CONFIRM', entityType: 'SalesOrder', entityId: order._id, entityNumber: order.number, actor, message: reason });
  return order;
}

export async function updateOrder({ order, payload, actor, session }) {
  if(!session)return withTransaction(s=>updateOrder({order,payload,actor,session:s}));
  const fresh=await SO().findById(order._id).session(session);
  if(!fresh||String(fresh.updatedAt)!==String(order.updatedAt))throw conflict('Sales Order changed; reload before editing.');
  order=fresh;
  if (payload?.lines?.length) payload.lines = await pm.hydrateLines(payload.lines);

  if (!['DRAFT'].includes(order.status)) {
    throw conflict(`${order.number} is ${order.status.toLowerCase()} — amend it with a change note rather than editing it.`);
  }
  /* Confirmed orders keep status DRAFT until production moves them on, so the status alone let
     a released order be edited under the plant's feet. */
  if (order.confirmedAt) {
    throw conflict(`${order.number} is confirmed and released to the plant — amend it with a change note rather than editing it.`);
  }
  if (order.civilImportKey && ['lines','currency','placeOfSupply','customer','customerGstin','freightCharges','packingCharges','otherCharges','customerPoNumber'].some(k => Object.hasOwn(payload,k))) throw conflict('Imported civil commercial figures are locked. Review a controlled contract correction instead.');
  const before = snapshot(order);
  /* Status, approval, confirmation and the roll-ups are moved by their own actions, never by
     an edit — a PATCH carrying `status` must not walk a draft past the PO check. */
  const SERVER_OWNED = ['civilImportKey','civilCompanyState','civilImportSource','civilScheduleReference','civilContractSubtotal','civilContractTax','civilContractTotal','serialTrackingVersion', 'serialTrackedLines', 'inquiry', 'inquiryNumber', 'number', 'origin', 'createdBy', 'confirmedAt', 'confirmedBy', 'invoices', 'shipments',
    'status', 'statusHistory', 'approval', 'handoffStatus', 'invoiceStatus', 'invoicedAmount', 'dispatchStatus',
    'productionHandoff', 'storeHandoff', 'punchedAt', 'punchedBy', 'deletedAt', 'deletedBy', 'cancelledAt', 'cancelledBy'];
  for (const [key, value] of Object.entries(payload)) {
    if (SERVER_OWNED.includes(key)) continue;
    order[key] = value;
  }
  if (Object.hasOwn(payload, 'shippingAddress')) order.shippingAddress = qo.cleanDeliveryAddress(payload.shippingAddress) || undefined;
  if (Object.hasOwn(payload, 'billingAddress')) order.billingAddress = qo.cleanDeliveryAddress(payload.billingAddress, 'Bill To') || undefined;
  order.updatedBy = actor._id;
  computeSalesTotals(order, { companyStateCode: await companyState() });
  /* A line taken from the quotation cannot grow past what the quotation has left for it. */
  await qo.assertWithinQuotation(order, session);
  await prepareSerialTracking(order,session);
  await order.save({ session });
  await initialiseSerials(order,session);
  if (order.quotation && order.quotationLinesTracked) {
    await qo.syncQuotationOrders({ quoteId: order.quotation, actor, session, reason: `Order ${order.number} edited` });
  }
  await audit({ action: 'UPDATE', entityType: 'SalesOrder', entityId: order._id, entityNumber: order.number, actor, before, after: snapshot(order) });
  return order;
}

export async function cancelOrder({ order, reason, actor, session }) {
  if (order.invoiceStatus !== 'NOT_INVOICED') {
    throw conflict(`${order.number} has been invoiced — raise a credit note or a sales return rather than cancelling.`);
  }
  order.cancelledAt = new Date();
  order.cancelledBy = actor._id;
  order.cancelReason = reason;
  pushStatus(order, 'CANCELLED', { by: actor, reason });
  await order.save({ session });
  /* Receipts recorded against its quotation stay with the quotation, for the next order punched from it. */
  await unlinkOrderReceipts({ order, actor, session });
  /* The quotation (and its proforma) are free again: a new order can be punched from it, or it can be revised. */
  await releaseQuotation({ order, actor, reason, session });

  const { Handoff } = await import('../models/salesCrm.js');
  await Handoff.updateMany(
    { salesOrder: order._id, status: { $in: ['PENDING', 'ACKNOWLEDGED'] } },
    { $set: { status: 'CANCELLED' }, $push: { statusHistory: { to: 'CANCELLED', at: new Date(), by: actor._id, reason: `Order cancelled: ${reason}` } } },
    session ? { session } : {}
  );

  await timeline.order({
    lead: order.lead, customer: order.customer, action: 'CANCELLED',
    title: `${order.number} cancelled`, body: reason,
    entityType: 'SalesOrder', entityId: order._id, entityNumber: order.number, badge: 'CANCELLED', actor, session
  });
  await audit({ action: 'CANCEL', entityType: 'SalesOrder', entityId: order._id, entityNumber: order.number, actor, message: reason });
  return order;
}

/**
 * A cancelled order lets go of the quotation and proforma it was punched from.
 *
 * Without this the quotation kept pointing at the dead order: it could not be punched
 * again, revised or cancelled, and any money received against it was stuck there. Now it
 * goes back to ACCEPTED (the customer's decision stands); punching it again builds a new
 * order, and the quotation's receipts carry to that order (linkQuotationReceipts).
 */
export async function releaseQuotation({ order, actor, reason, session }) {
  const opt = session ? { session } : {};
  const at = new Date();
  const why = `Order ${order.number} cancelled${reason ? `: ${reason}` : ''}`;
  const Quotation = mongoose.model('Quotation');
  /* The quotation it was punched from, and any that still point at it. Each is brought back in
     step with the orders it has left: free again (ACCEPTED), or still partly ordered. */
  const ids = new Map();
  if (order.quotation) ids.set(String(order.quotation._id || order.quotation), true);
  for (const q of await Quotation.find({ salesOrder: order._id }).select('_id').session(session || null).lean()) ids.set(String(q._id), true);
  let count = 0;
  for (const id of ids.keys()) {
    const q = await Quotation.findById(id).select('number status lead customer proformaInvoice').session(session || null).lean();
    if (!q) continue;
    const position = await qo.syncQuotationOrders({ quoteId: q._id, actor, session, reason: `${why} — its quantities are free to order again` });
    count += 1;
    const left = position?.orders?.length || 0;
    await audit({ action: 'UPDATE', entityType: 'Quotation', entityId: q._id, entityNumber: q.number, actor, message: `${why}; ${left ? `still on ${left} other order(s)` : 'the quotation is free again'}` });
    await timeline.quotation({
      lead: q.lead, customer: q.customer, action: 'RELEASED', title: left ? `${q.number}: ${order.number}'s quantities are free again` : `${q.number} is free again`,
      body: `${why}. ${left ? 'The cancelled quantities can be ordered again.' : 'A new order can be punched from it; receipts against it carry to that order.'}`,
      entityType: 'Quotation', entityId: q._id, entityNumber: q.number, badge: left ? 'PARTIALLY_ORDERED' : 'ACCEPTED', actor, session,
    });
  }
  /* A PI punched straight into this order with no quotation behind it. */
  const proformas = await ProformaInvoice.find({ salesOrder: order._id, quotation: null }).select('number status sentAt').session(session || null).lean();
  for (const pf of proformas) {
    const to = pf.status === 'CONVERTED' ? (pf.sentAt ? 'SENT' : 'DRAFT') : pf.status;
    await ProformaInvoice.updateOne({ _id: pf._id, salesOrder: order._id }, {
      $unset: { salesOrder: 1 }, $set: { status: to },
      $push: { statusHistory: { from: pf.status, to, at, by: actor?._id, byName: actor?.name, reason: why } },
    }, opt);
  }
  return { quotations: count, proformas: proformas.length };
}

/**
 * A quotation still pointing at an order that was cancelled before releaseQuotation
 * existed is freed the first time someone tries to use it. Returns true when freed.
 */
export async function freeIfOrderCancelled({ quote, actor, session }) {
  if (!quote?.salesOrder) return false;
  const so = await SO().findById(quote.salesOrder._id || quote.salesOrder).select('number status').session(session || null).lean();
  if (so && so.status !== 'CANCELLED') return false;
  const position = await qo.syncQuotationOrders({ quoteId: quote._id, actor, session, reason: `Order ${so?.number || ''} was cancelled earlier`.trim() });
  if (!position) return false;
  const fresh = await mongoose.model('Quotation').findById(quote._id).select('salesOrder status').session(session || null).lean();
  quote.salesOrder = fresh?.salesOrder || undefined;
  quote.status = fresh?.status || quote.status;
  return true;
}

/* ------------------------------------------------------------------ *
 * Downstream linkage
 * ------------------------------------------------------------------ */

/**
 * Attaches an invoice to its order and pushes the reference back to the lead.
 *
 * Call from the invoicing module's post hook. This is the last link that lets the Lead 360
 * answer "did we get paid for this enquiry?" without opening the accounts module.
 */
export async function linkInvoice({ order, invoice, actor, session }) {
  const already = (order.invoices || []).some((i) => String(i.invoice) === String(invoice._id));

  if (!already) {
    order.invoices = [...(order.invoices || []), {
      invoice: invoice._id, number: invoice.number, date: invoice.date,
      amount: invoice.grandTotal, status: invoice.status
    }];
  } else {
    order.invoices = order.invoices.map((i) => (
      String(i.invoice) === String(invoice._id) ? { ...i, status: invoice.status, amount: invoice.grandTotal } : i
    ));
  }

  order.invoicedAmount = order.invoices
    .filter((i) => i.status !== 'CANCELLED')
    .reduce((sum, i) => sum + Number(i.amount || 0), 0);

  order.invoiceStatus = order.invoicedAmount <= 0 ? 'NOT_INVOICED'
    : order.invoicedAmount >= Number(order.grandTotal || 0) - 1 ? 'INVOICED'
      : 'PARTIALLY_INVOICED';

  await order.save({ session });

  if (order.job && order.invoiceStatus === 'INVOICED') {
    const Job = mongoose.models.Job;
    if (Job) await Job.updateOne({ _id: order.job }, { $set: { status: 'INVOICED', invoiceCompletedAt: new Date() } }, session ? { session } : {});
  }

  const SalesInvoice = mongoose.models.SalesInvoice;
  if (SalesInvoice && order.lead) {
    await SalesInvoice.updateOne({ _id: invoice._id }, {
      $set: { lead: order.lead, rootQuotation: order.rootQuotation, proformaInvoice: order.proformaInvoice }
    }, session ? { session } : {});
    await mongoose.model('Lead').updateOne({ _id: order.lead }, { $set: { lastActivityAt: new Date() } }, session ? { session } : {});
  }

  await timeline.invoice({
    lead: order.lead, customer: order.customer,
    action: already ? 'UPDATED' : 'RAISED',
    title: `Invoice ${invoice.number} ${already ? 'updated' : 'raised'} against ${order.number}`,
    body: `Order is now ${order.invoiceStatus.toLowerCase().replace(/_/g, ' ')}`,
    entityType: 'SalesInvoice', entityId: invoice._id, entityNumber: invoice.number,
    badge: invoice.status, amount: invoice.grandTotal, actor, session
  });
  await audit({ action: 'LINK_INVOICE', entityType: 'SalesOrder', entityId: order._id, entityNumber: order.number, actor, message: `${invoice.number} — order ${order.invoiceStatus}` });

  return order;
}

/**
 * Records a shipment against its order.
 *
 * Completion is measured on dispatched quantity against ordered, not on a count of
 * shipments: three part deliveries are not "three times dispatched".
 */
export async function linkShipment({ order, shipment, actor, session }) {
  const already = (order.shipments || []).some((s) => String(s.shipment) === String(shipment._id));
  const quantity = (shipment.lines || []).reduce((sum, l) => sum + Number(l.quantity || 0), 0);

  if (!already) {
    order.shipments = [...(order.shipments || []), {
      shipment: shipment._id, number: shipment.number, date: shipment.date,
      status: shipment.status, quantity
    }];
  } else {
    order.shipments = order.shipments.map((s) => (
      String(s.shipment) === String(shipment._id) ? { ...s, status: shipment.status, quantity } : s
    ));
  }

  const ordered = (order.lines || []).reduce((sum, l) => sum + Number(l.quantity || 0), 0);
  const sent = order.shipments
    .filter((s) => s.status !== 'CANCELLED')
    .reduce((sum, s) => sum + Number(s.quantity || 0), 0);

  order.dispatchStatus = sent <= 0 ? 'NOT_DISPATCHED'
    : sent >= ordered ? 'DISPATCHED' : 'PARTIALLY_DISPATCHED';
  if (order.dispatchStatus === 'DISPATCHED' && !order.dispatchedAt) order.dispatchedAt = new Date();

  await order.save({ session });

  const Shipment = mongoose.models.Shipment;
  if (Shipment) {
    await Shipment.updateOne({ _id: shipment._id }, { $set: { salesOrder: order._id, lead: order.lead } })
      .catch(() => { /* the Shipment schema may not declare these; the link still works one way */ });
  }

  await timeline.order({
    lead: order.lead, customer: order.customer,
    action: already ? 'SHIPMENT_UPDATED' : 'DISPATCHED',
    title: `Shipment ${shipment.number} ${already ? 'updated' : 'raised'} against ${order.number}`,
    body: `${sent} of ${ordered} dispatched · ${order.dispatchStatus.toLowerCase().replace(/_/g, ' ')}`,
    entityType: 'Shipment', entityId: shipment._id, entityNumber: shipment.number,
    badge: order.dispatchStatus, actor, session
  });
  await audit({ action: 'LINK_SHIPMENT', entityType: 'SalesOrder', entityId: order._id, entityNumber: order.number, actor, message: `${shipment.number} — ${order.dispatchStatus}` });

  return order;
}

/** Rebuilds the invoice roll-up from the invoice collection. For reconciliation. */
export async function refreshInvoiceStatus(orderId) {
  const SalesInvoice = mongoose.models.SalesInvoice;
  if (!SalesInvoice) return null;
  const order = await SO().findById(orderId);
  if (!order) return null;

  const invoices = await SalesInvoice.find({ salesOrder: orderId }).select('number date grandTotal status').lean();
  order.invoices = invoices.map((i) => ({ invoice: i._id, number: i.number, date: i.date, amount: i.grandTotal, status: i.status }));
  order.invoicedAmount = invoices.filter((i) => i.status !== 'CANCELLED').reduce((s, i) => s + Number(i.grandTotal || 0), 0);
  order.invoiceStatus = order.invoicedAmount <= 0 ? 'NOT_INVOICED'
    : order.invoicedAmount >= Number(order.grandTotal || 0) - 1 ? 'INVOICED' : 'PARTIALLY_INVOICED';
  await order.save();
  return order;
}

export default {
  punchFromQuotation, punchFromProforma, punchManual, punchFromInquiry, confirmOrder,
  updateOrder, cancelOrder, linkInvoice, linkShipment, refreshInvoiceStatus
};
