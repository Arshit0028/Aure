/**
 * Plant placeholders — so one terms template or quotation text serves every
 * plant, and each document prints ITS plant's details.
 *
 *   In favour of {{plant.legalName|upper}}, GST No {{plant.gstin}}
 *   Bank: {{bank.name}}, A/c {{bank.accountNumber}}, IFSC {{bank.ifsc}}
 *
 * Filled at print time from the letterhead of the plant the document belongs
 * to (services/plantDocuments.loadPlantLetterhead). A template that typed
 * NEMR001's GSTIN literally would print it on a NILS002 quotation — a
 * compliance error; a placeholder cannot.
 *
 * A placeholder whose value is not set on the plant profile is left visible
 * as written ({{bank.ifsc}}), so a preview shows exactly what is missing
 * instead of printing a blank where the customer expects a bank code.
 *
 * Filters: |upper  |lower
 */

export const PLACEHOLDERS = [
  ['plant.legalName', 'Legal name'],
  ['plant.shortName', 'Trade name, or the first word of the legal name'],
  ['plant.tradeName', 'Trade name'],
  ['plant.gstin', 'GSTIN'],
  ['plant.pan', 'PAN'],
  ['plant.cin', 'CIN'],
  ['plant.tan', 'TAN'],
  ['plant.address', 'Full address'],
  ['plant.city', 'City'],
  ['plant.state', 'State'],
  ['plant.pincode', 'PIN code'],
  ['plant.phone', 'Phone'],
  ['plant.email', 'Email'],
  ['plant.website', 'Website'],
  ['plant.signatory', 'Authorised signatory'],
  ['plant.signatoryDesignation', 'Signatory designation'],
  ['bank.name', 'Bank name'],
  ['bank.branch', 'Bank branch'],
  ['bank.accountName', 'Account name'],
  ['bank.accountNumber', 'Account number'],
  ['bank.ifsc', 'IFSC'],
  ['bank.swift', 'SWIFT'],
  ['doc.number', 'Document number'],
  ['doc.date', 'Document date'],
  ['doc.validUntil', 'Valid until (quotations)'],
];

const ymd = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '');

/** Values for one document, from its plant's letterhead. */
export function placeholderValues(lh, doc = {}) {
  const c = lh?.company || {};
  const a = c.address || {};
  const b = c.bank || {};
  const legal = c.legalName || '';
  return {
    'plant.legalName': legal,
    'plant.name': legal,
    'plant.shortName': c.tradeName || legal.split(/\s+/)[0] || '',
    'plant.tradeName': c.tradeName,
    'plant.gstin': c.gstin,
    'plant.pan': c.pan,
    'plant.cin': c.cin,
    'plant.tan': c.tan,
    'plant.address': [a.line1, a.line2, a.city, a.state, a.pincode].filter(Boolean).join(', '),
    'plant.city': a.city,
    'plant.state': a.state,
    'plant.pincode': a.pincode,
    'plant.phone': c.phone,
    'plant.email': c.email,
    'plant.website': c.website,
    'plant.signatory': c.signatoryName,
    'plant.signatoryDesignation': c.signatoryDesignation,
    'bank.name': b.bankName,
    'bank.branch': b.branch,
    'bank.accountName': b.accountName || legal,
    'bank.accountNumber': b.accountNumber,
    'bank.ifsc': b.ifsc,
    'bank.swift': b.swift,
    'doc.number': doc.number,
    'doc.date': ymd(doc.date || doc.createdAt),
    'doc.validUntil': ymd(doc.validUntil),
  };
}

const TOKEN = /\{\{\s*([\w.]+)\s*(?:\|\s*(upper|lower)\s*)?\}\}/g;

export function fillPlaceholders(text, values) {
  if (text == null) return text;
  return String(text).replace(TOKEN, (whole, key, filter) => {
    const v = values?.[key];
    if (v == null || String(v).trim() === '') return whole; // left visible: the preview shows what is missing
    const s = String(v);
    return filter === 'upper' ? s.toUpperCase() : filter === 'lower' ? s.toLowerCase() : s;
  });
}

/** Placeholders still unfilled in a text — for warnings, not for printing. */
export function unfilled(text) {
  return [...String(text || '').matchAll(TOKEN)].map((m) => m[0]);
}

export default { PLACEHOLDERS, placeholderValues, fillPlaceholders, unfilled };
