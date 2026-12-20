// Descriptive guidance only. The work order and approval services decide
// permissions, direct-forward exceptions, drawing requirements and release.
export function lineHandoff(pkg) {
  const primary = pkg.boms.find(b => b.role === "PRIMARY");
  const jobs = pkg.workOrders.filter(w => !["CANCELLED", "REJECTED"].includes(w.status) && w.productionStage !== "CANCELLED");
  const open = jobs.filter(w => !["CLOSED", "COMPLETED"].includes(w.status));
  const total = field => jobs.reduce((sum, w) => sum + Number(w[field] || 0), 0);
  const summary = {
    primary, made: total("producedQty"), dispatched: total("dispatchedQty"),
    remaining: Math.max(0, Number(pkg.quantity) - total("dispatchedQty")),
    open: open.length, due: open.map(w => w.requiredBy).filter(Boolean).sort()[0],
  };
  const next = (team, action, job) => ({ ...summary, team, action, job });
  const pending = open.find(w => w.pendingBom);
  if (pending) return next("BOM reviewer", "Check the pending BOM decision", pending);
  const missing = open.find(w => !w.bom);
  if (missing) return next("Production and Design", "Review the work order’s BOM", missing);
  const drawing = open.find(w => w.designUpdateAvailable);
  if (drawing) return next("Design", "Compare the approved drawing with the job revision", drawing);
  if (!jobs.length && !primary) return next("Production and Design", "Review the product BOM and drawing requirements");
  if (!jobs.length || Number(pkg.planned) < Number(pkg.quantity)) return next("Planning", "Check unplanned quantity against finished stock");
  if (!open.length) return next("Sales and Dispatch", "Reconcile delivery against the order line");
  const firstDue = open.find(w => w.requiredBy === summary.due) || open[0];
  return next("Production", "Review job status and material availability", firstDue);
}
