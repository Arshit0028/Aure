import { q6 } from './bomRequirement.js';
// Free stock is a pool per SKU/warehouse; allocate it only once across repeated component lines.
export function allocateAvailability(components, stock) {
  const left = new Map();
  return (components || []).map(c => {
    const key = String(c.item?._id || c.item);
    const avail = stock.get(key) || { quantity: 0, free: 0 };
    if (!left.has(key)) left.set(key, q6(Math.max(0, Number(avail.free) || 0)));
    const netIssued = q6((c.issuedQty || 0) - (c.returnedQty || 0));
    const remainingQty = q6(Math.max(0, c.requiredQty - netIssued));
    const allocatedFree = q6(Math.min(remainingQty, left.get(key)));
    left.set(key, q6(left.get(key) - allocatedFree));
    return { component: c._id, item: c.item, requiredQty: c.requiredQty, issuedQty: c.issuedQty || 0, returnedQty: c.returnedQty || 0, netIssuedQty: netIssued, remainingQty, onHand: avail.quantity, free: avail.free, allocatedFree, shortage: q6(Math.max(0, remainingQty - allocatedFree)) };
  });
}
