import mongoose from 'mongoose';
import { GST_STATES } from './workOrderBilling.js';
import { recordAudit } from './audit.js';
import { badRequest } from '../utils/errors.js';

/**
 * Addresses on leads, and from there on the customer master.
 *
 * A lead keeps its address as { line1, line2, city, state, stateCode, pincode,
 * country }. The customer master keeps the street in `billingAddress` (text)
 * with city, state, GST state code, PIN and country beside it, and the
 * delivery address as text in `shippingAddress` — the shapes every document
 * and PDF already read.
 *
 * The customer master is only ever filled, never overwritten from a lead: an
 * address finance has corrected on the customer is the one invoices go to,
 * and a lead edit must not quietly replace it.
 */

const S = (v) => String(v ?? '').trim();
const STATE_BY_NAME = new Map(Object.entries(GST_STATES).map(([code, name]) => [name.toLowerCase(), code]));
const isIndia = (country) => !country || /^(in|ind|india|bharat)$/i.test(S(country));

/** Cleans an address from a form. Null when nothing was filled in; throws on a bad PIN or state. */
export function normaliseAddress(input, label = 'Address') {
  if (!input || typeof input !== 'object') return null;
  const a = {
    line1: S(input.line1 || input.street).slice(0, 200),
    line2: S(input.line2).slice(0, 200),
    city: S(input.city).slice(0, 80),
    state: S(input.state).slice(0, 80),
    stateCode: S(input.stateCode),
    pincode: S(input.pincode || input.pin).replace(/\s+/g, ''),
    country: S(input.country) || 'India',
  };
  if (![a.line1, a.line2, a.city, a.state, a.stateCode, a.pincode].some(Boolean)) return null;
  if (a.stateCode) {
    const code = a.stateCode.padStart(2, '0');
    if (!GST_STATES[code]) throw badRequest(`${label}: ${a.stateCode} is not a GST state code.`);
    a.stateCode = code;
    a.state = a.state || GST_STATES[code];
  } else if (a.state && STATE_BY_NAME.has(a.state.toLowerCase())) {
    a.stateCode = STATE_BY_NAME.get(a.state.toLowerCase());
  }
  if (a.pincode && isIndia(a.country) && !/^[1-9]\d{5}$/.test(a.pincode)) {
    throw badRequest(`${label}: the PIN code should be 6 digits (got "${a.pincode}").`);
  }
  if (!a.line1) throw badRequest(`${label}: give the building / street (line 1).`);
  return Object.fromEntries(Object.entries(a).filter(([, v]) => v !== ''));
}

/** Street lines only. */
const streetOf = (a) => [a?.line1, a?.line2].filter(Boolean).join('\n');

/** The whole address as printable text. */
export function formatAddress(a) {
  if (!a) return '';
  if (typeof a === 'string') return a.trim();
  const place = `${[a.city, a.state].filter(Boolean).join(', ')}${a.pincode ? ` ${a.pincode}` : ''}`.trim();
  return [a.line1, a.line2, place, isIndia(a.country) ? '' : a.country].filter(Boolean).join('\n');
}

/** The customer-master fields a lead's address fills. */
export function customerFieldsFromLead(lead) {
  const b = lead?.billingAddress && typeof lead.billingAddress === 'object' ? lead.billingAddress : null;
  const s = lead?.shippingAddress && typeof lead.shippingAddress === 'object' ? lead.shippingAddress : null;
  const fields = {};
  if (b) {
    Object.assign(fields, {
      billingAddress: streetOf(b) || undefined,
      city: b.city, state: b.state, stateCode: b.stateCode, pincode: b.pincode,
      country: isIndia(b.country) ? 'IN' : b.country,
    });
  }
  if (s || b) fields.shippingAddress = formatAddress(s || b) || undefined;
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v != null && v !== ''));
}

/**
 * Fills the lead's address into its customer where the customer has none.
 * Returns which fields were written and which the customer already had.
 */
export async function fillCustomerAddressFromLead({ lead, actor, session }) {
  const id = lead?.customer?._id || lead?.customer;
  if (!id) return { updated: [], kept: [] };
  const Customer = mongoose.model('Customer');
  const cust = await Customer.findById(id).select('code name billingAddress shippingAddress city state stateCode pincode country').session(session || null).lean();
  if (!cust) return { updated: [], kept: [] };
  const want = customerFieldsFromLead(lead);
  const set = {};
  const kept = [];
  for (const [k, v] of Object.entries(want)) {
    const has = S(cust[k]);
    /* country defaults to IN on every customer, so it counts as empty when the street is empty */
    const empty = !has || (k === 'country' && has === 'IN' && !S(cust.billingAddress));
    if (empty) set[k] = v;
    else if (has !== S(v)) kept.push(k);
  }
  if (Object.keys(set).length) {
    await Customer.updateOne({ _id: cust._id }, { $set: set }, session ? { session } : {});
    await recordAudit({
      action: 'UPDATE', module: 'sales', entityType: 'Customer', entityId: cust._id, entityNumber: cust.code, actor,
      message: `Address filled from lead ${lead.number || ''}: ${Object.keys(set).join(', ')}`.trim(),
    }, session).catch(() => {});
  }
  return { updated: Object.keys(set), kept, customer: { _id: cust._id, code: cust.code, name: cust.name } };
}

export default { normaliseAddress, formatAddress, customerFieldsFromLead, fillCustomerAddressFromLead };
