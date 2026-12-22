import { Item, StockBalance } from '../models/index.js';
import { listWindow, listMeta } from '../utils/listWindow.js';

// Keep the Item catalogue and StockBalance warehouse middleware on both queries.
// A raw $lookup would bypass one of them. Filter on aggregate quantities BEFORE paging.
export async function thresholdStock(query, reorder = false) {
  const threshold = { reorderLevel: { $gt: 0 } };
  const filter = reorder ? threshold : { $or: [threshold, { minStock: { $gt: 0 } }] };
  const window = listWindow(query);
  if (typeof query.q === 'string' && query.q.trim()) {
    const rx = new RegExp(query.q.trim().slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$and = [{ $or: [{ sku: rx }, { name: rx }] }];
  }
  const fields = reorder ? 'reorderQty maxStock leadTimeDays preferredSupplier' : 'type minStock';
  const items = await Item.find({ isActive: true, ...filter })
    .select('sku name reorderLevel ' + fields).sort(window ? { sku: 1, _id: 1 } : {}).lean();
  const balances = items.length ? await StockBalance.aggregate([
    { $match: { item: { $in: items.map(i => i._id) } } },
    { $group: { _id: '$item', qty: { $sum: '$quantity' } } },
  ]) : [];
  const byId = new Map(balances.map(b => [String(b._id), b.qty]));
  const quantity = i => byId.get(String(i._id)) || 0;
  const low = items.filter(i => quantity(i) <= (reorder ? i.reorderLevel : Math.max(i.reorderLevel, i.minStock)));
  const page = window ? low.slice(window.skip, window.skip + window.limit) : low;
  if (reorder && page.length) {
    await Item.populate(page, { path: 'preferredSupplier', select: 'code name', options: { lean: true } });
  }
  const rows = page.map(i => {
    const onHand = quantity(i);
    const item = { id: i._id, sku: i.sku, name: i.name };
    if (!reorder) return { ...item, type: i.type, onHand, reorderLevel: i.reorderLevel, minStock: i.minStock };
    return {
      item, onHand, reorderLevel: i.reorderLevel,
      suggestedQty: i.reorderQty || Math.max(0, (i.maxStock || i.reorderLevel * 2) - onHand),
      leadTimeDays: i.leadTimeDays, preferredSupplier: i.preferredSupplier || null,
    };
  });
  return { rows, meta: listMeta(window, low.length) };
}
