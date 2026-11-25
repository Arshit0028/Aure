import mongoose from 'mongoose';
import { conflict, badRequest } from '../utils/errors.js';
import { lineValueOf } from './salesTotals.js';
import { formatAddress, normaliseAddress } from './partyAddress.js';

/**
 * Ordering a quotation in parts.
 *
 * A customer often confirms part of what was quoted — two of five transformers now, the rest
 * later, or one item off a multi-item quotation. Each sales order punched from the quotation
 * names the quotation line every one of its lines came from (`lines.quotationLine`); the
 * balance is quoted less what live (not cancelled) orders hold, worked out here and nowhere
 * else, so the quotation page, the order dialog and the server's own check always agree.
 *
 * The quotation's state follows from that:
 *   ACCEPTED           nothing ordered yet
 *   PARTIALLY_ORDERED  some ordered, the balance is still open for further orders
 *   CONVERTED          everything ordered, or Sales closed the balance — the quotation is done
 *
 * Orders punched before part orders existed carry no line links; one of those took the whole
 * quotation, which is what they did.
 */

const M = (n) => mongoose.model(n);
const S = (v) => String(v?._id ?? v ?? '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const EPS = 1e-6;
export const CHARGE_KEYS = ['freightCharges', 'packingCharges', 'otherCharges'];
const ORDER_FIELDS = 'number status date grandTotal taxableValue confirmedAt lines.quotationLine lines.quantity lines.discountAmount freightCharges packingCharges otherCharges quotationLinesTracked shippingAddress createdAt';

/** Live orders punched from a quotation, oldest first. */
export async function liveOrdersOf(quoteId, session = null) {
  return M('SalesOrder').find({ quotation: quoteId, status: { $ne: 'CANCELLED' }, deletedAt: null })
    .select(ORDER_FIELDS).sort({ createdAt: 1 }).session(session || null).lean();
}

/**
 * Where a quotation stands: per line quoted / ordered / balance, the charges left, the orders.
 * Pure — the quotation and its live orders in, the position out.
 */
export function positionOf(quote, orders = []) {
  const ordered = new Map();
  const discountUsed = new Map();
  let wholeQuotation = false;
  for (const o of orders) {
    const tagged = (o.lines || []).filter((l) => l.quotationLine);
    if (!tagged.length && !o.quotationLinesTracked) { wholeQuotation = true; continue; }
    for (const l of tagged) {
      const k = S(l.quotationLine);
      ordered.set(k, (ordered.get(k) || 0) + Number(l.quantity || 0));
      discountUsed.set(k, (discountUsed.get(k) || 0) + Number(l.discountAmount || 0));
    }
  }
  const lines = (quote.lines || []).map((l, i) => {
    const quoted = r3(l.quantity);
    const done = wholeQuotation ? quoted : Math.min(quoted, r3(ordered.get(S(l._id)) || 0));
    const balance = Math.max(0, r3(quoted - done));
    return {
      _id: l._id, seq: i + 1,
      item: l.item, name: l.productName || l.item?.name || l.description || `Line ${i + 1}`, code: l.productCode || l.item?.sku || null,
      uom: l.uom, rate: Number(l.rate || 0), taxRate: Number(l.taxRate || 0),
      discountPercent: Number(l.discountPercent ?? l.discountPct) || 0, discountAmount: r2(l.discountAmount),
      discountUsed: wholeQuotation ? r2(l.discountAmount) : r2(discountUsed.get(S(l._id)) || 0),
      quoted, ordered: r3(done), balance,
    };
  });
  const charges = {};
  for (const k of CHARGE_KEYS) {
    const quoted = r2(quote[k]);
    const used = wholeQuotation ? quoted : r2(orders.reduce((t, o) => t + Number(o[k] || 0), 0));
    charges[k] = { quoted, used, remaining: r2(Math.max(0, quoted - used)) };
  }
  const anyOrdered = orders.length > 0;
  const fully = lines.length > 0 && lines.every((l) => l.balance <= EPS);
  const closed = Boolean(quote.orderBalanceClosed?.at);
  const state = !anyOrdered ? 'NONE' : fully ? 'FULL' : closed ? 'CLOSED' : 'PARTIAL';
  const quotedUnits = r3(lines.reduce((t, l) => t + l.quoted, 0));
  const orderedUnits = r3(lines.reduce((t, l) => t + l.ordered, 0));
  return {
    state,
    open: state === 'NONE' || state === 'PARTIAL',
    anyOrdered, fully, closed,
    balanceClosed: closed ? quote.orderBalanceClosed : null,
    lines, charges,
    quotedUnits, orderedUnits, balanceUnits: r3(Math.max(0, quotedUnits - orderedUnits)),
    balanceValue: r2(lines.reduce((t, l) => t + lineValueOf({ quantity: l.balance, rate: l.rate, discountPercent: l.discountPercent, discountAmount: l.quoted > 0 ? (l.discountAmount * l.balance) / l.quoted : 0 }), 0)),
    orders: orders.map((o) => ({
      _id: o._id, number: o.number, status: o.status, date: o.date || o.createdAt, confirmed: Boolean(o.confirmedAt),
      grandTotal: r2(o.grandTotal), wholeQuotation: !(o.lines || []).some((l) => l.quotationLine) && !o.quotationLinesTracked,
      lines: (o.lines || []).filter((l) => l.quotationLine).map((l) => ({ quotationLine: l.quotationLine, quantity: r3(l.quantity) })),
    })),
  };
}

/** The quotation status a position means, for a quotation the customer accepted. */
export function statusFor(position) {
  if (position.state === 'FULL' || position.state === 'CLOSED') return 'CONVERTED';
  if (position.state === 'PARTIAL') return 'PARTIALLY_ORDERED';
  return 'ACCEPTED';
}

export async function loadPosition(quote, session = null) {
  const q = quote?.lines ? quote : await M('Quotation').findById(quote).session(session || null).lean();
  if (!q) throw badRequest('Quotation not found.');
  return positionOf(q, await liveOrdersOf(q._id, session));
}

/**
 * What one order takes from the quotation: its lines (each a copy of the quotation line at the
 * quantity ordered now) and its share of the freight / packing / other charges.
 *
 * `request` is [{ quotationLine, quantity }]; left out, the order takes the whole balance.
 * A line completing its balance takes exactly the discount left on it, and an order taking
 * the whole balance takes exactly the charges left, so the orders always add up to the
 * quotation to the paisa.
 */
export function planOrder({ quote, position, request, charges = {} }) {
  const byId = new Map((quote.lines || []).map((l) => [S(l._id), l]));
  const pos = new Map(position.lines.map((l) => [S(l._id), l]));
  const asked = Array.isArray(request) && request.length
    ? request
    : position.lines.filter((l) => l.balance > EPS).map((l) => ({ quotationLine: l._id, quantity: l.balance }));
  const seen = new Set();
  const lines = [];
  for (const a of asked) {
    const id = S(a?.quotationLine);
    const p = pos.get(id);
    const src = byId.get(id);
    if (!p || !src) throw badRequest('A line chosen for the order is not on this quotation.');
    if (seen.has(id)) throw badRequest(`${p.name} is chosen twice.`);
    seen.add(id);
    const qty = r3(a.quantity);
    if (!(qty > 0)) continue; // a line left at 0 is simply not on this order
    if (qty > p.balance + EPS) {
      throw conflict(`${p.name}: ${qty} asked, but only ${p.balance} of the ${p.quoted} quoted ${p.balance === p.quoted ? 'are' : 'are left to'} order${p.ordered ? ` (${p.ordered} already ordered)` : ''}.`);
    }
    /* `panel` (the HT / LT cost sheet: list prices, discounts, margin) stays on the quotation. */
    const { _id, deliveredQty, invoicedQty, panel: _panel, ...copy } = src.toObject ? src.toObject() : src;
    void _id; void deliveredQty; void invoicedQty;
    const line = { ...copy, quantity: qty, deliveredQty: 0, invoicedQty: 0, quotationLine: src._id };
    if (!p.discountPercent && p.discountAmount > 0) {
      line.discountAmount = Math.abs(qty - p.balance) <= EPS
        ? r2(Math.max(0, p.discountAmount - p.discountUsed))
        : r2((p.discountAmount * qty) / (p.quoted || 1));
    }
    lines.push(line);
  }
  if (!lines.length) throw badRequest('Choose at least one line and a quantity to order.');

  const takesAll = position.lines.every((l) => {
    const line = lines.find((x) => S(x.quotationLine) === S(l._id));
    return l.balance <= EPS || (line && Math.abs(line.quantity - l.balance) <= EPS);
  });
  const valueNow = lines.reduce((t, l) => t + lineValueOf(l), 0);
  const valueLeft = position.balanceValue || valueNow;
  const share = takesAll ? 1 : Math.min(1, valueLeft > 0 ? valueNow / valueLeft : 0);
  const out = {};
  for (const k of CHARGE_KEYS) {
    const left = position.charges[k].remaining;
    const given = charges?.[k];
    if (given !== undefined && given !== null && given !== '') {
      const v = r2(given);
      if (!(v >= 0)) throw badRequest(`${k.replace('Charges', '')} charges must be zero or more.`);
      out[k] = v;
    } else {
      out[k] = takesAll ? left : r2(left * share);
    }
  }
  return { lines, charges: out, takesAll };
}

/**
 * Brings a quotation (and its PI) in step with its live orders: status, the first order it
 * points at, and the PI converted only once nothing is left to order. Returns the position.
 */
export async function syncQuotationOrders({ quoteId, actor = null, reason = null, session = null }) {
  const Quotation = M('Quotation');
  const q = await Quotation.findById(quoteId).session(session || null);
  if (!q) return null;
  const orders = await liveOrdersOf(q._id, session);
  const position = positionOf(q, orders);
  const opt = session ? { session } : {};
  if (q.customerDecision === 'ACCEPTED' && !['CANCELLED'].includes(q.status)) {
    const to = statusFor(position);
    const first = orders[0]?._id || null;
    const set = {};
    const unset = {};
    if (to !== q.status) set.status = to;
    if (first && S(first) !== S(q.salesOrder)) set.salesOrder = first;
    if (!first && q.salesOrder) unset.salesOrder = 1;
    if (Object.keys(set).length || Object.keys(unset).length) {
      await Quotation.updateOne({ _id: q._id }, {
        ...(Object.keys(set).length ? { $set: set } : {}),
        ...(Object.keys(unset).length ? { $unset: unset } : {}),
        ...(set.status ? { $push: { statusHistory: { from: q.status, to, at: new Date(), by: actor?._id, byName: actor?.name, reason: reason || describe(position) } } } : {}),
      }, opt);
    }
  }
  if (q.proformaInvoice) {
    const pi = await M('ProformaInvoice').findById(q.proformaInvoice).select('status sentAt salesOrder').session(session || null).lean();
    if (pi && pi.status !== 'CANCELLED') {
      const done = position.state === 'FULL' || position.state === 'CLOSED';
      const first = orders[0]?._id || null;
      const set = {};
      const unset = {};
      if (done && pi.status !== 'CONVERTED') set.status = 'CONVERTED';
      if (!done && pi.status === 'CONVERTED') set.status = pi.sentAt ? 'SENT' : 'DRAFT';
      if (first && S(first) !== S(pi.salesOrder)) set.salesOrder = first;
      if (!first && pi.salesOrder) unset.salesOrder = 1;
      if (Object.keys(set).length || Object.keys(unset).length) {
        await M('ProformaInvoice').updateOne({ _id: pi._id }, {
          ...(Object.keys(set).length ? { $set: set } : {}),
          ...(Object.keys(unset).length ? { $unset: unset } : {}),
          ...(set.status ? { $push: { statusHistory: { from: pi.status, to: set.status, at: new Date(), by: actor?._id, byName: actor?.name, reason: reason || describe(position) } } } : {}),
        }, opt);
      }
    }
  }
  return position;
}

export function describe(position) {
  if (position.state === 'NONE') return 'No order against it';
  const n = position.orders.length;
  if (position.state === 'FULL') return `Fully ordered (${n} order${n === 1 ? '' : 's'})`;
  if (position.state === 'CLOSED') return `Balance closed: ${position.balanceClosed?.reason || 'no reason given'}`;
  return `Partially ordered: ${position.orderedUnits} of ${position.quotedUnits} ordered on ${n} order${n === 1 ? '' : 's'}, balance open`;
}

/**
 * An order edited while still a draft must stay inside what the quotation offers: a line taken
 * from it cannot go above the quotation's quantity less what the other orders hold.
 */
export async function assertWithinQuotation(order, session = null) {
  if (!order?.quotation || !order.quotationLinesTracked) return;
  const q = await M('Quotation').findById(order.quotation).session(session || null).lean();
  if (!q) return;
  const others = (await liveOrdersOf(q._id, session)).filter((o) => S(o._id) !== S(order._id));
  const pos = positionOf(q, others);
  const mine = new Map();
  for (const l of order.lines || []) {
    if (!l.quotationLine) continue;
    mine.set(S(l.quotationLine), (mine.get(S(l.quotationLine)) || 0) + Number(l.quantity || 0));
  }
  for (const [id, qty] of mine) {
    const p = pos.lines.find((l) => S(l._id) === id);
    if (!p) continue;
    if (qty > p.balance + EPS) {
      throw conflict(`${p.name}: ${qty} on this order, but the quotation has ${p.balance} left for it${p.ordered ? ` (${p.ordered} are on other orders)` : ''}. Order the rest on a new quotation or revision.`);
    }
  }
}

/** Sales closes the balance — the customer will not order the rest. The quotation is done. */
export async function closeBalance({ quote, reason, actor, session = null }) {
  const why = String(reason || '').trim();
  if (!why) throw badRequest('Say why the rest will not be ordered.');
  const position = await loadPosition(quote, session);
  if (position.state !== 'PARTIAL') {
    throw conflict(position.state === 'NONE'
      ? `${quote.number} has no order yet — cancel the quotation instead if the customer will not order.`
      : `${quote.number} has nothing left open to close.`);
  }
  await M('Quotation').updateOne({ _id: quote._id }, { $set: { orderBalanceClosed: { at: new Date(), by: actor?._id, byName: actor?.name, reason: why.slice(0, 500) } } }, session ? { session } : {});
  return syncQuotationOrders({ quoteId: quote._id, actor, reason: `Balance closed: ${why}`, session });
}

/** Opens a closed balance again, for an order the customer did place after all. */
export async function reopenBalance({ quote, actor, session = null }) {
  if (!quote.orderBalanceClosed?.at) throw conflict(`${quote.number}'s balance is not closed.`);
  await M('Quotation').updateOne({ _id: quote._id }, { $unset: { orderBalanceClosed: 1 } }, session ? { session } : {});
  return syncQuotationOrders({ quoteId: quote._id, actor, reason: 'Balance opened again', session });
}

/* ------------------------------------------------------------------ *
 * Delivery address
 * ------------------------------------------------------------------ */

const filled = (a) => (typeof a === 'string' ? a.trim().length > 0 : Boolean(a && typeof a === 'object' && (a.line1 || a.street || a.city || a.pincode)));

/** The customer master's billing address as an address object (street text + city, state, PIN). */
export function customerAddress(c, which = 'billing') {
  if (!c) return null;
  if (which === 'shipping') return filled(c.shippingAddress) ? c.shippingAddress : null;
  const street = c.billingAddress;
  if (street && typeof street === 'object') return filled(street) ? street : null;
  if (!filled(street) && !c.city && !c.pincode) return null;
  return Object.fromEntries(Object.entries({
    line1: String(street || '').trim(), city: c.city, state: c.state, stateCode: c.stateCode, pincode: c.pincode,
    country: c.country && !/^(in|ind|india)$/i.test(String(c.country)) ? c.country : 'India',
  }).filter(([, v]) => v));
}

/**
 * Where the goods go, in order of who said it last: the document's own address (an order, or
 * a PI Sales edited), the PI's, the quotation's, the lead's delivery address (else its
 * address), then the customer master. Returns { address, source } or null.
 */
export function resolveDelivery({ own, proforma, quote, lead, customer } = {}) {
  const tries = [
    [own, 'ORDER'],
    [proforma?.shippingAddress, 'PROFORMA'],
    [quote?.shippingAddress, 'QUOTATION'],
    [lead?.shippingAddress, 'LEAD'],
    [lead?.billingAddress, 'LEAD'],
    [customerAddress(customer, 'shipping'), 'CUSTOMER'],
    [customerAddress(customer, 'billing'), 'CUSTOMER'],
  ];
  for (const [a, source] of tries) if (filled(a)) return { address: a, source, text: formatAddress(a) };
  return null;
}

/** The billing address a PI or order starts with: the quotation's, the lead's, the customer's. */
export function resolveBilling({ quote, lead, customer } = {}) {
  for (const a of [quote?.billingAddress, lead?.billingAddress, customerAddress(customer, 'billing')]) if (filled(a)) return a;
  return null;
}

/** A delivery address from a form: a cleaned address object, text kept as text, null if empty. */
export function cleanDeliveryAddress(input, label = 'Delivery address') {
  if (input == null || input === '') return null;
  if (typeof input === 'string') return input.trim().slice(0, 600) || null;
  return normaliseAddress(input, label);
}

export default {
  positionOf, statusFor, loadPosition, liveOrdersOf, planOrder, syncQuotationOrders, assertWithinQuotation,
  closeBalance, reopenBalance, resolveDelivery, resolveBilling, customerAddress, cleanDeliveryAddress, describe,
};
