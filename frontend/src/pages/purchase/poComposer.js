// Presentation only: never mutate or filter the submitted requisition allocations.
export function filterRequisitions(groups, { query = "", mode = "all", supplier = "", picked = {} } = {}) {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return (groups || []).filter((group) => {
    if (mode === "selected" && !Object.hasOwn(picked, String(group.item._id))) return false;
    if (mode === "approved" && supplier && !group.approvedSuppliers?.includes(supplier)) return false;
    if (!words.length) return true;
    const haystack = [
      group.item.name, group.item.sku, group.item.hsnSac, group.item.uom,
      ...(group.lines || []).flatMap((line) => [line.materialRequestNumber, line.workOrderNumber, line.uomCode]),
    ].filter(Boolean).join(" ").toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

export function requisitionPage(groups, requestedPage, size = 6) {
  const pageCount = Math.max(1, Math.ceil(groups.length / size));
  const page = Math.min(Math.max(0, requestedPage), pageCount - 1);
  const start = page * size;
  return { page, pageCount, start, end: Math.min(start + size, groups.length), rows: groups.slice(start, start + size) };
}
