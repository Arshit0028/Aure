/** PR product-line classification, independent of historical business-division isolation.
 * The five electrical lines retain the legacy TRANSFORMER security group. Powder
 * coating is a shared service and uses the existing selected business division. */
export const PR_DIVISION_PARENT = Object.freeze({TRANSFORMER:'TRANSFORMER',CSS:'TRANSFORMER',HT_PANEL:'TRANSFORMER',LT_PANEL:'TRANSFORMER',BUS_DUCT:'TRANSFORMER',MEDICAL:'MEDICAL',POWDER_COATING:null});
export function validateProcurementDivision(line,division){
  if(line==null||line==='')return undefined;
  const key=String(line).trim().toUpperCase();
  if(!Object.hasOwn(PR_DIVISION_PARENT,key))throw Object.assign(new Error('Choose a valid procurement division.'),{status:400,statusCode:400,expose:true,code:'BAD_PR_DIVISION'});
  if(PR_DIVISION_PARENT[key] && PR_DIVISION_PARENT[key]!==division)throw Object.assign(new Error('The procurement division does not match its business division.'),{status:400,statusCode:400,expose:true,code:'PR_DIVISION_CONFLICT'});
  if(!division)throw Object.assign(new Error('Choose the business division for this requisition.'),{status:400,statusCode:400,expose:true,code:'BAD_PR_DIVISION'});
  return key;
}
