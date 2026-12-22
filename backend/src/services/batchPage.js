import { listMeta } from '../utils/listWindow.js';

// FIFO is already ranked across every authorized batch. Searching or paging must
// never turn the second batch into the next one to issue, or change the header value.
export function batchPage(snapshot, query, window) {
  const term = typeof query.q === 'string' ? query.q.trim().toLowerCase() : '';
  const inUse = query.inUse === 'true';
  const matches = snapshot.filter(r => {
    if (inUse && !r.fifo?.issuingNow) return false;
    return !term || [r.item?.sku, r.item?.name, r.warehouse?.code, r.batchNo].join(' ').toLowerCase().includes(term);
  });
  matches.sort((a, b) =>
    String(a.item?.name || '').localeCompare(String(b.item?.name || '')) ||
    String(a.warehouse?.code || '').localeCompare(String(b.warehouse?.code || '')) ||
    (a.fifo?.rank || 99) - (b.fifo?.rank || 99) ||
    String(a._id).localeCompare(String(b._id)));
  const meta = listMeta(window, matches.length);
  meta.pages = Math.max(1, meta.pages);
  meta.page = Math.min(meta.page, meta.pages);
  meta.batchCount = snapshot.length;
  meta.totalValue = snapshot.reduce((sum, row) => sum + (row.valuation || 0), 0);
  const start = (meta.page - 1) * meta.limit;
  return { rows: matches.slice(start, start + meta.limit), meta };
}
