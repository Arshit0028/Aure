// UI readiness only. Server permissions and business rules remain authoritative.
export function lifecycleCardState({stage, from, path, allowed, checking, busy, anyIssued, producedQty, canDispatch}) {
  const order=["MATERIAL_CHECK","MATERIAL_SHORTAGE","MATERIAL_READY","READY_FOR_PRODUCTION","IN_PRODUCTION","COMPLETED","INSPECTION","QC_PASSED","INVOICING","CLOSED"];
  const live=from.includes(stage);
  const passed=order.indexOf(stage)>Math.max(...from.map(f=>order.indexOf(f)));
  const blocked=(path==="start"&&anyIssued!==true)||(path==="complete"&&!(Number(producedQty)>0))||(path==="close"&&canDispatch!==true);
  return {live,passed,blocked,enabled:live&&!passed&&allowed&&!checking&&!busy&&!blocked};
}
