// parseQuery has already escaped the literal number search. Resolve referenced
// parties before pagination so counts and page boundaries use the same filter.
export async function withPartySearch(filter, field, Party) {
  const pattern = filter.$or?.find(term => term.number instanceof RegExp)?.number;
  if (!pattern) return filter;
  const parties = await Party.find({ $or: [{ name: pattern }, { code: pattern }] }).select('_id').lean();
  if (!parties.length) return filter;
  return { ...filter, $or: [...filter.$or, { [field]: { $in: parties.map(p => p._id) } }] };
}

export async function registerPage(Order, filter, requested) {
  const limit = 25;
  const total = await Order.countDocuments(filter);
  const pages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(pages, Math.max(1, Math.floor(Number(requested)) || 1));
  const rows = await Order.find(filter).sort({ date: -1, createdAt: -1, _id: -1 })
    .skip((page - 1) * limit).limit(limit)
    .select('number customer customerPoNumber status')
    .populate({ path: 'customer', select: 'name' }).lean();
  return { page, pages, total, rows: rows.map(o => ({
    _id: o._id, number: o.number, customer: o.customer?.name, customerPoNumber: o.customerPoNumber,
    status: o.status, link: `/design/orders/${o._id}`,
  })) };
}
