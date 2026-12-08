// Pure presentation helpers. Never authorize a request or infer that a job may be posted.
export function isChunkLoadError(error) {
  const message = String(error?.message || error || "");
  return /failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed|loading chunk .+ failed|chunkloaderror|unable to preload css/i.test(message + " " + (error?.name || ""));
}
export function scopeLabel(floors, choices = []) {
  if (floors === null) return "All authorized shop floors";
  if (!Array.isArray(floors)) return null;
  if (!floors.length) return "No shop floor assigned";
  if (floors.length === 1) return (choices.find(f => f.key === floors[0])?.label || floors[0]) + " work orders";
  return "My assigned shop floors";
}
export function productionAction(w) {
  const stage = w.productionStage, status = w.status, material = w.materialStatus;
  if (status === "CANCELLED") return { stage: "Cancelled", detail: "This job is not active", action: "View job" };
  if (status === "CLOSED" || stage === "CLOSED") return { stage: "Closed", detail: "View completed records", action: "View job" };
  if (stage === "INVOICING" || stage === "QC_PASSED") return { stage: "Quality passed", detail: "Review finished-goods and dispatch status", action: "View progress" };
  if (stage === "INSPECTION" || stage === "COMPLETED" || status === "COMPLETED") return { stage: "Production completed", detail: "Review quality and completion records", action: "View progress" };
  if (material === "SHORTAGE" || material === "PARTIAL") return { stage: "Material needs attention", detail: "Review outstanding material before further work", action: "Review materials" };
  if (stage === "IN_PRODUCTION" || status === "IN_PROGRESS") return { stage: "In production", detail: "Review recorded output and remaining work", action: "Open production" };
  if (!material || material === "NOT_CHECKED") return { stage: "Material check pending", detail: "Confirm required materials with Store", action: "Check materials" };
  if (material === "AVAILABLE") return { stage: "Material available", detail: "Confirm issue from Store before manufacturing", action: "Review material issue" };
  if (material === "ISSUED") return { stage: "Material issued", detail: "Review job readiness and approved routing", action: "Open job" };
  return { stage: "Review job", detail: "Check the current workflow status", action: "Open job" };
}
