// Presentation only; all business rules and permissions are enforced by the server.
const stages=["MATERIAL_CHECK","MATERIAL_SHORTAGE","MATERIAL_READY","READY_FOR_PRODUCTION","IN_PRODUCTION","COMPLETED","INSPECTION","QC_PASSED","INVOICING","CLOSED"];
function lifecycleFrom(from) {
  const values=Array.isArray(from)?from:typeof from==="string"?[from]:[];
  return values.filter(value=>typeof value==="string"&&value.length>0);
}
export function matchesLifecycleStage(stage,from) {
  return typeof stage==="string"&&stage.length>0&&lifecycleFrom(from).includes(stage);
}
export function lifecycleCardState({stage,from,path,allowed,checking,busy,anyIssued,producedQty,canDispatch}) {
  const froms=lifecycleFrom(from);
  const known=froms.length>0&&froms.every(f=>stages.includes(f));
  const live=known&&matchesLifecycleStage(stage,froms);
  const passed=known&&stages.indexOf(stage)>Math.max(...froms.map(f=>stages.indexOf(f)));
  const blocked=(path==="start"&&anyIssued!==true)||(path==="complete"&&!(Number(producedQty)>0))||(path==="close"&&canDispatch!==true);
  return {live,passed,blocked,enabled:Boolean(live&&!passed&&allowed&&!checking&&!busy&&!blocked)};
}
