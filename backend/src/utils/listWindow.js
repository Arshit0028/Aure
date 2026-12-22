// Legacy export callers expect every row. Paging is opt-in and always bounded.
export function listWindow(query, defaults = {}) {
  const enabled = query.page != null || query.limit != null || defaults.always;
  if (!enabled) return null;
  const positive = (value, fallback, max) => {
    const n = Math.floor(Number(value));
    return Number.isFinite(n) && n > 0 ? Math.min(n, max) : fallback;
  };
  const page = positive(query.page, 1, 10000);
  const limit = positive(query.limit, defaults.limit || 50, 100);
  return { page, limit, skip: (page - 1) * limit };
}

export function listMeta(window, total) {
  if (!window) return { count: total };
  const { page, limit } = window;
  return { page, limit, total, count: total, pages: Math.ceil(total / limit) };
}
