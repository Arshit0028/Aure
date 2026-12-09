export const DESIGN_NEXT = Object.freeze({
 NEW:['Receive order','received'],RECEIVED:['Receive order','received'],REVIEW:['Technical review','review'],BOM:['Review BOM','engineering'],DRAWINGS:['Review drawings','engineering'],COSTING:['Finalise costing','costing'],APPROVAL:['Review approval','costing'],FREEZE:['Review and freeze','handover'],HANDOVER:['Hand over to Production','handover'],DONE:['Review completed work','history']
});
export function designNextStep(step){const [label,section]=DESIGN_NEXT[step]||['Review order','received'];return {label,section};}
