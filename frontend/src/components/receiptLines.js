// Key by PO line. The same material can be ordered on multiple lines.
export function invoiceLines(lines = [], qty = {}) {
  return lines.flatMap(({ _id, outstandingQty }) => {
    const documentQty = Number(qty[_id] || 0);
    if (documentQty === 0) return [];
    if (!Number.isFinite(documentQty) || documentQty < 0 || documentQty > outstandingQty) {
      throw new Error("Check the invoice quantities against the available PO balances.");
    }
    return [{ purchaseOrderLine: _id, documentQty }];
  });
}

export function receiptRows(poLines = [], gateLines = []) {
  const byPo = new Map();
  for (const line of gateLines) {
    const key = String(line.purchaseOrderLine?._id ?? line.purchaseOrderLine);
    if (!byPo.has(key)) byPo.set(key, []);
    byPo.get(key).push(line);
  }
  const rows = poLines.flatMap((po, index) => {
    const key = String(po._id);
    const matches = byPo.get(key) || [null];
    byPo.delete(key);
    return matches.map((line) => ({ line, po, number: index + 1 }));
  });
  // Older entries may not have a PO position. Keep their actual lines visible.
  for (const group of byPo.values()) for (const line of group) rows.push({ line });
  return rows;
}
