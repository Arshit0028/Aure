// Display-only aggregation; stock allocation is determined by the backend.
export function materialByItem(rows) {
  const out = new Map();
  for (const row of rows || []) {
    const key = String(row.item?._id || row.item || '');
    if (!key) continue;
    const a = out.get(key) || {issued:0,returned:0,allocatedFree:0,shortage:0};
    a.issued += Number(row.issuedQty || 0);
    a.returned += Number(row.returnedQty || 0);
    a.allocatedFree = a.allocatedFree == null || row.allocatedFree == null ? null : a.allocatedFree + Number(row.allocatedFree);
    a.shortage += Number(row.shortage || 0);
    out.set(key,a);
  }
  return out;
}
