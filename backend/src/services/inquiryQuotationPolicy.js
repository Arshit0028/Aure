export const idOf = value => String(value?._id ?? value ?? '');
export function inquiryQuoteProblems(inquiry, quote) {
  const errors = [];
  if (idOf(inquiry.customer) !== idOf(quote.customer)) errors.push('Customer differs from inquiry.');
  const source = new Map((inquiry.lines || []).map(l => [idOf(l._id), l]));
  const seen = new Set();
  for (const l of quote.lines || []) {
    const k = idOf(l.inquiryLine), s = source.get(k);
    if (!s || seen.has(k)) { errors.push('Each quotation line must map uniquely to an inquiry line.'); continue; }
    seen.add(k);
    if (idOf(s.product) !== idOf(l.item) || Number(s.quantity) !== Number(l.quantity)) errors.push('Product or quantity differs from inquiry: ' + s.description);
    const d = Number(l.discountPercent ?? l.discountPct ?? 0);
    const net = Number(l.rate) * (1 - d / 100) - (d ? 0 : Number(l.discountAmount || 0) / Number(l.quantity));
    if (!Number.isFinite(net) || Number(l.rate) <= 0 || d < 0 || d > 100 || net + 0.00001 < Number(s.minimumPrice ?? 0)) errors.push('Invalid price or below costing floor: ' + s.description);
    if (idOf(s.costingRequest) !== idOf(l.costingRequest) || Number(s.costingVersion) !== Number(l.costingVersion)) errors.push('Costing revision differs: ' + s.description);
  }
  if (!source.size || seen.size !== source.size) errors.push('All inquiry lines are required.');
  return errors;
}
export const isFullInquiryOrder = (plan, quote) => Boolean(plan.takesAll && plan.lines.length === quote.lines.length && plan.lines.every(l => {
  const original = quote.lines.find(q => idOf(q._id) === idOf(l.quotationLine));
  return original && Number(original.quantity) === Number(l.quantity);
}));
