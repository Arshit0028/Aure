import mongoose from 'mongoose';

/**
 * The last price paid for an item, so a purchase order shows at a glance whether a line is bought
 * dearer (red) or cheaper (green) than last time (round 65).
 *
 * "Last purchase" is the item's most recent purchase order line before this one — from any supplier,
 * not cancelled, rejected or still a draft — in the same unit. An item never ordered through a
 * purchase order falls back to the Item Master's last purchase price (recorded when goods are
 * received), as long as it was recorded before this order. Read only: nothing here changes a price.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id || v || '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
/** Orders that count as a purchase: issued to a supplier at a price someone agreed. */
const COUNTED = ['DRAFT', 'CANCELLED', 'REJECTED'];
/** Within this many paise the rate is the same. */
const SAME = 0.005;

/**
 * Pure: how a rate compares with the last price paid.
 *   HIGHER  dearer than last time (red)      LOWER  cheaper (green)
 *   SAME    the same price                    NONE   no earlier price to compare
 */
export function rateTrend(rate, last) {
  const now = Number(rate);
  const before = Number(last?.rate ?? last);
  if (!(now > 0) || !(before > 0)) return { trend: 'NONE', delta: null, deltaPct: null };
  const delta = r2(now - before);
  if (Math.abs(now - before) < SAME) return { trend: 'SAME', delta: 0, deltaPct: 0 };
  return { trend: delta > 0 ? 'HIGHER' : 'LOWER', delta, deltaPct: Math.round(((now - before) / before) * 1000) / 10 };
}

/**
 * Item → its last purchase before `before` (a date), leaving out the order `excludePo`.
 * `uoms` (item → unit) keeps the comparison in the same unit: an earlier line bought in another
 * unit is skipped. Returns Map<itemId, { rate, poId, poNumber, date, supplierName, source }>.
 */
export async function lastPurchases({ items = [], before = null, excludePo = null, uoms = new Map() } = {}) {
  const ids = [...new Set(items.map(S))].filter((x) => mongoose.isValidObjectId(x));
  const out = new Map();
  if (!ids.length || !M('PurchaseOrder')) return out;
  const oids = ids.map((x) => new mongoose.Types.ObjectId(x));
  const match = { status: { $nin: COUNTED }, deletedAt: null, 'lines.item': { $in: oids } };
  if (excludePo && mongoose.isValidObjectId(S(excludePo))) match._id = { $ne: new mongoose.Types.ObjectId(S(excludePo)) };
  if (before) match.date = { $lt: new Date(before) };
  const rows = await M('PurchaseOrder').aggregate([
    { $match: match },
    { $sort: { date: -1, createdAt: -1 } },
    { $limit: 2000 },
    { $unwind: '$lines' },
    { $match: { 'lines.item': { $in: oids }, 'lines.rate': { $gt: 0 } } },
    { $project: { _id: 1, number: 1, date: 1, createdAt: 1, supplier: 1, item: '$lines.item', uom: '$lines.uom', rate: '$lines.rate' } },
  ]);
  for (const r of rows) {
    const k = S(r.item);
    if (out.has(k)) continue;
    const unit = uoms.get(k);
    if (unit && r.uom && S(unit) !== S(r.uom)) continue;
    out.set(k, { rate: r2(r.rate), poId: r._id, poNumber: r.number, date: r.date || r.createdAt, supplier: r.supplier, source: 'PO' });
  }
  /* Never ordered through a purchase order: the price recorded when goods were last received. */
  const missing = ids.filter((k) => !out.has(k));
  if (missing.length) {
    const its = await M('Item').find({ _id: { $in: missing } }).select('lastPurchaseRate lastPurchaseAt lastPurchaseReference lastPurchaseSupplier').lean();
    for (const it of its) {
      if (!(Number(it.lastPurchaseRate) > 0)) continue;
      if (before && it.lastPurchaseAt && new Date(it.lastPurchaseAt) >= new Date(before)) continue;
      out.set(S(it._id), { rate: r2(it.lastPurchaseRate), poId: null, poNumber: null, reference: it.lastPurchaseReference || null, date: it.lastPurchaseAt || null, supplier: it.lastPurchaseSupplier || null, source: 'RECEIPT' });
    }
  }
  const supIds = [...new Set([...out.values()].map((v) => S(v.supplier)).filter(Boolean))];
  if (supIds.length && M('Supplier')) {
    const names = new Map((await M('Supplier').find({ _id: { $in: supIds } }).select('name').lean()).map((x) => [S(x._id), x.name]));
    for (const v of out.values()) v.supplierName = names.get(S(v.supplier)) || null;
  }
  return out;
}

/** A purchase order's lines with the last price paid for each item before it, and the trend. */
export async function withPriceHistory(po) {
  if (!po?.lines?.length) return po;
  const uoms = new Map(po.lines.map((l) => [S(l.item), l.uom?._id || l.uom || null]));
  const last = await lastPurchases({ items: po.lines.map((l) => l.item), before: po.date || po.createdAt, excludePo: po._id, uoms });
  return {
    ...po,
    lines: po.lines.map((l) => {
      const lp = last.get(S(l.item)) || null;
      return { ...l, lastPurchase: lp ? { rate: lp.rate, poNumber: lp.poNumber, poId: lp.poId, reference: lp.reference || null, date: lp.date, supplierName: lp.supplierName || null, source: lp.source } : null, ...rateTrend(l.rate, lp) };
    }),
  };
}

export default { rateTrend, lastPurchases, withPriceHistory };
