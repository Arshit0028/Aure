export const ok = (res, data, meta) => res.json({ data, meta: meta || null, error: null });
export const created = (res, data, meta) => res.status(201).json({ data, meta: meta || null, error: null });
export const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** Parses ?page&limit&sort&q&status&from&to plus arbitrary field filters. */
export function parseQuery(req, { searchable = [], allowed = [] } = {}) {
  const page = Math.max(1, Number(req.query.page || 1));
  const limit = Math.min(200, Math.max(1, Number(req.query.limit || 25)));
  const sort = req.query.sort ? String(req.query.sort).split(',').reduce((a, s) => {
    const desc = s.startsWith('-');
    a[desc ? s.slice(1) : s] = desc ? -1 : 1;
    return a;
  }, {}) : { createdAt: -1 };

  const filter = {};
  if (req.query.q && searchable.length) {
    const rx = new RegExp(String(req.query.q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = searchable.map((f) => ({ [f]: rx }));
  }
  if (req.query.status) filter.status = { $in: String(req.query.status).split(',') };
  const from = req.query.from ? new Date(req.query.from) : null;
  const to = req.query.to ? new Date(req.query.to) : null;
  if (from || to) {
    const field = typeof req.query.dateField === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(req.query.dateField) ? req.query.dateField : 'createdAt';
    filter[field] = {};
    if (from) filter[field].$gte = from;
    if (to) filter[field].$lte = to;
  }
  /* Plain values only: `?owner[$ne]=x` arrives as an object and would be read as an operator. */
  for (const key of allowed) {
    const v = req.query[key];
    if (typeof v === 'string' && v !== '') filter[key] = v;
    else if (Array.isArray(v) && v.length && v.every((x) => typeof x === 'string')) filter[key] = { $in: v };
  }
  return { page, limit, skip: (page - 1) * limit, sort, filter };
}

export async function paginate(Model, { filter, sort, skip, limit, page }, populate = [], projection) {
  let q = Model.find(filter).sort(sort).skip(skip).limit(limit);
  if (projection) q = q.select(projection);
  for (const p of populate) q = q.populate(p);
  const [items, total] = await Promise.all([q.lean(), Model.countDocuments(filter)]);
  return { data: items, meta: { page, limit, total, pages: Math.ceil(total / limit) || 1 } };
}
