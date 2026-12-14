import { badRequest } from '../utils/errors.js';

// Flat draft fields avoid ambiguous object comparisons and keep transport edits separate.
export const SHIP_TO_KEYS = ['shipToAddress', 'shipToStateCode', 'shipToPincode'];

export function cleanInvoiceShipTo(body = {}, before = {}, states = {}) {
  const result = {};
  for (const key of SHIP_TO_KEYS) {
    const value = Object.prototype.hasOwnProperty.call(body, key) ? body[key] : before[key];
    if (value != null && typeof value !== 'string') throw badRequest('Ship To fields must be text.');
    result[key] = (value || '').trim() || null;
  }
  if (!SHIP_TO_KEYS.some(k => result[k])) return result;
  const { shipToAddress: address, shipToStateCode: state, shipToPincode: pin } = result;
  if (!address || address.length > 300 || /[\u0000-\u0009\u000b-\u001f\u007f]/.test(address.replace(/\r\n/g, '\n'))) {
    throw badRequest('Ship To: enter the site, street and city (maximum 300 characters).');
  }
  const lines = address.replace(/\r\n/g, '\n').split('\n').map(x => x.trim()).filter(Boolean);
  if (lines.length > 4) throw badRequest('Ship To: use at most four address lines.');
  if (!state || !Object.prototype.hasOwnProperty.call(states, state)) throw badRequest('Ship To: choose a valid GST state.');
  if (!pin || !/^[1-9]\d{5}$/.test(pin)) throw badRequest('Ship To: enter a valid six-digit PIN code.');
  return { ...result, shipToAddress: lines.join('\n') };
}

// A separate, immutable invoice party snapshot. Do not infer a consignee GSTIN
// from the buyer GSTIN or use the delivery state to change place of supply.
export function invoiceShipToSnapshot(details, customer, states) {
  const clean = cleanInvoiceShipTo(details, {}, states);
  if (!clean.shipToAddress) return null;
  return {
    siteAddress: true,
    name: customer?.name || '',
    addressLines: [...clean.shipToAddress.split('\n'), states[clean.shipToStateCode] + ' ' + clean.shipToPincode],
    stateCode: clean.shipToStateCode,
    stateName: states[clean.shipToStateCode],
  };
}
