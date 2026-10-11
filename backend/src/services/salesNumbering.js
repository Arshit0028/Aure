/**
 * Document number series for the v2 sales documents.
 *
 * Merge SALES_NUMBER_SERIES into the seed used by services/numberSeries.js. The existing
 * nextNumber() already handles the atomic counter and financial-year reset; this file only
 * declares the new series and the revision-suffix rule.
 */

export const SALES_NUMBER_SERIES = [
  { key: 'Lead',             prefix: 'LD',   pattern: '{prefix}/{fy}/{seq:5}',  resetOn: 'FY', startAt: 1 },
  { key: 'FollowUp',         prefix: 'FU',   pattern: '{prefix}/{fy}/{seq:6}',  resetOn: 'FY', startAt: 1 },
  { key: 'Quotation',        prefix: 'QT',   pattern: '{prefix}/{fy}/{seq:5}',  resetOn: 'FY', startAt: 1 },
  { key: 'ProformaInvoice',  prefix: 'PI',   pattern: '{prefix}/{fy}/{seq:5}',  resetOn: 'FY', startAt: 1 },
  { key: 'SalesOrder',       prefix: 'SO',   pattern: '{prefix}/{fy}/{seq:5}',  resetOn: 'FY', startAt: 1 },
  { key: 'Handoff',          prefix: 'HO',   pattern: '{prefix}/{fy}/{seq:5}',  resetOn: 'FY', startAt: 1 },
  { key: 'EmailLog',         prefix: 'EM',   pattern: '{prefix}/{yy}{mm}/{seq:6}', resetOn: 'MONTH', startAt: 1 }
];

/**
 * A revision keeps its parent's number and gains a suffix, so QT/2026-27/00042 becomes
 * QT/2026-27/00042-R1. Customers recognise the document across the whole negotiation and
 * the chain stays obvious in any list or PDF.
 */
export function revisionNumber(rootNumber, revisionNo) {
  const base = String(rootNumber).replace(/-R\d+$/, '');
  return revisionNo > 0 ? `${base}-R${revisionNo}` : base;
}

export function parseRevisionNumber(number) {
  const match = /^(.*?)-R(\d+)$/.exec(String(number));
  return match ? { base: match[1], revisionNo: Number(match[2]) } : { base: String(number), revisionNo: 0 };
}

export default SALES_NUMBER_SERIES;
