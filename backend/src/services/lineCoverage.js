const id = v => String(v?._id || v || '');
const qty = value => Math.round(value * 1000) / 1000;

// Index the sales lines once. Never let a work order for one specification
// consume the demand of a different line that happens to use the same SKU.
export function lineCoverage(orders, jobs) {
  const byOrder = new Map();
  const coverage = new Map();
  const review = [];
  const uncertain = new Set();
  for (const order of orders) {
    const lines = new Map(), products = new Map();
    for (const line of order.lines || []) {
      const product = id(line.item);
      if (line._id) lines.set(id(line), line);
      if (!products.has(product)) products.set(product, []);
      products.get(product).push(line);
    }
    byOrder.set(id(order), { order, lines, products });
  }
  for (const job of jobs) {
    const group = byOrder.get(id(job.salesOrder));
    if (!group || ['CANCELLED', 'REJECTED'].includes(job.status)) continue;
    const remaining = qty(Number(job.quantity || 0) - Number(job.dispatchedQty || 0));
    if (remaining <= 0) continue;
    const product = id(job.item);
    const candidates = group.products.get(product) || [];
    const line = job.salesOrderLine
      ? group.lines.get(id(job.salesOrderLine))
      : candidates.length === 1 ? candidates[0] : null;
    if (!line || id(line.item) !== product) {
      for (const candidate of candidates) uncertain.add(candidate);
      review.push({ order: group.order.number, job: job.number, quantity: remaining });
      continue;
    }
    coverage.set(line, qty((coverage.get(line) || 0) + remaining));
  }
  return {
    review,
    uncovered(line) {
      const left = qty(Number(line.quantity || 0) - Number(line.deliveredQty || 0) - (coverage.get(line) || 0));
      // Keep known WO components in demand. Show ambiguous extra demand
      // separately instead of assigning the unknown job to an arbitrary BOM.
      return uncertain.has(line) ? null : Math.max(0, left);
    },
  };
}
