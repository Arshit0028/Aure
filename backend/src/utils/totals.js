const r2 = (n) => Number(Number(n || 0).toFixed(2));

/** Recomputes line and document totals server-side. Client-sent totals are never trusted. */
export function computeTotals(doc, { freight = 0, otherCharges = 0 } = {}) {
  let subTotal = 0, discountTotal = 0, taxTotal = 0;

  for (const line of doc.lines || []) {
    const gross = r2((line.quantity || 0) * (line.rate || 0));
    const discount = r2(gross * ((line.discountPct || 0) / 100));
    const net = r2(gross - discount);
    const tax = r2(net * ((line.taxRate || 0) / 100));
    line.taxAmount = tax;
    line.lineTotal = r2(net + tax);
    subTotal = r2(subTotal + net);
    discountTotal = r2(discountTotal + discount);
    taxTotal = r2(taxTotal + tax);
  }

  const beforeRound = r2(subTotal + taxTotal + (freight || doc.freight || 0) + (otherCharges || doc.otherCharges || 0));
  const grandTotal = Math.round(beforeRound);

  doc.subTotal = subTotal;
  doc.discountTotal = discountTotal;
  doc.taxTotal = taxTotal;
  doc.roundOff = r2(grandTotal - beforeRound);
  doc.grandTotal = grandTotal;
  return doc;
}

export const round2 = r2;
