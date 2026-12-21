// Only intercept links with a registered detail screen and one concrete record.
// Preserve the browser's normal handling for editors, tabs, exports and downloads.
export function isDesignRecord(path, screens) {
  const route = path.replace(/\/[a-f\d]{24}(?=\/|$)/i, "/:id");
  if (route === path) return false;
  return Object.hasOwn(screens, route) || Object.hasOwn(screens, route.replace("/:id", "/:soId"));
}

export const PAGE_SIZE = 8;
export function taskPage(rows, search, missing, page) {
  const query = search.trim().toLowerCase();
  const result = rows.filter(w => (!missing || !w.bom) && [
    w.workOrder.number, w.item?.name, w.item?.sku, w.bom?.number, w.package?.ref, w.designNo,
  ].some(v => v && String(v).toLowerCase().includes(query)));
  const current = Math.min(page, Math.max(0, Math.ceil(result.length / PAGE_SIZE) - 1));
  const first = current * PAGE_SIZE;
  return { current, first, shown: result.slice(first, first + PAGE_SIZE), count: result.length };
}
