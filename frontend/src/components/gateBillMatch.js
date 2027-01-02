const key = v => String(v || '').trim().toUpperCase().replace(/\s+/g, ' ');
const unit = v => {
  const u = key(v);
  return ({ KGS: 'KG', KILOGRAM: 'KG', PCS: 'NOS', PC: 'NOS', NO: 'NOS', LITRES: 'LTR', L: 'LTR', M: 'MTR' })[u] || u;
};

export function exactOrder(bill, orders) {
  const matches = orders.filter(o => key(bill.poNumber) && key(o.number) === key(bill.poNumber));
  if (matches.length !== 1) return null;
  const order = matches[0];
  return bill.supplier && key(bill.supplier) !== key(order.supplier) ? null : order;
}

// No fuzzy allocation, unit conversion, splitting or defaulting to outstanding quantity.
export function matchBill(bill, order) {
  const qty = {};
  const results = bill.lines.map(row => {
    if (!order) return 'Choose a PO';
    const candidates = order.lines.filter(l => {
      const [sku, name] = l.item.split(' · ');
      return row.sku ? key(row.sku) === key(sku) : key(row.description) && key(row.description) === key(name || sku);
    });
    if (candidates.length !== 1) return candidates.length ? 'Multiple PO lines' : 'Check material';
    const line = candidates[0];
    if (!row.uom || unit(row.uom) !== unit(line.uom)) return 'Check unit';
    const q = Number(row.quantity);
    if (!/^\d+(?:\.\d+)?$/.test(row.quantity) || !(q > 0) || Number(q.toFixed(2)) !== q) return 'Check quantity';
    if (q > line.outstandingQty) return 'Above PO balance';
    return line;
  });
  const labels = results.map(result => {
    if (typeof result === 'string') return result;
    if (results.filter(r => r === result).length !== 1) return 'Repeated material';
    const index = order.lines.indexOf(result);
    return 'PO line ' + (index + 1);
  });
  labels.forEach((label, i) => {
    if (label.startsWith('PO line ')) qty[results[i]._id] = bill.lines[i].quantity;
  });
  return { qty, labels };
}
