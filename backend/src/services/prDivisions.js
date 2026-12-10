/** PR product-line classification, independent of historical business-division isolation.
 * The five electrical lines retain the legacy TRANSFORMER security group. Powder
 * coating is a shared service and uses the existing selected business division. */
export const OPERATIONAL_DIVISIONS = Object.freeze([
 {code:'TRANSFORMER',name:'Transformer',parent:'TRANSFORMER',group:'A'},
 {code:'CSS',name:'CSS (Compact Sub-Station)',parent:'TRANSFORMER',group:'B'},
 {code:'HT_PANEL',name:'HT Panel',parent:'TRANSFORMER',group:'C'},
 {code:'LT_PANEL',name:'LT Panel',parent:'TRANSFORMER',group:'D'},
 {code:'BUS_DUCT',name:'Bus Duct',parent:'TRANSFORMER',group:'E'},
 {code:'MEDICAL',name:'Medical Equipment',parent:'MEDICAL',group:'F'},
 {code:'POWDER_COATING',name:'Powder Coating',parent:null,group:'G'},
].map(Object.freeze));
export const PR_DIVISION_PARENT=Object.freeze(Object.fromEntries(OPERATIONAL_DIVISIONS.map(d=>[d.code,d.parent])));
export function operationalChoices(allowed){return OPERATIONAL_DIVISIONS.filter(d=>d.parent===null?allowed.length>0:allowed.includes(d.parent));}

export function validateProcurementDivision(line,division){
  if(line==null||line==='')return undefined;
  const key=String(line).trim().toUpperCase();
  if(!Object.hasOwn(PR_DIVISION_PARENT,key))throw Object.assign(new Error('Choose a valid procurement division.'),{status:400,statusCode:400,expose:true,code:'BAD_PR_DIVISION'});
  if(PR_DIVISION_PARENT[key] && PR_DIVISION_PARENT[key]!==division)throw Object.assign(new Error('The procurement division does not match its business division.'),{status:400,statusCode:400,expose:true,code:'PR_DIVISION_CONFLICT'});
  if(!division)throw Object.assign(new Error('Choose the business division for this requisition.'),{status:400,statusCode:400,expose:true,code:'BAD_PR_DIVISION'});
  return key;
}
