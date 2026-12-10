// No permission such as production.approve implicitly grants access to all shop floors.
export const FLOOR_KEYS = Object.freeze(['TRANSFORMER','CSS','HT_PANEL','LT_PANEL','BUS_DUCT','MEDICAL','POWDER_COATING','OTHER']);
const FLOOR_ROLES = new Set(['PRODUCTION_PLANNER','PRODUCTION_OPERATOR','PRODUCTION_MANAGER','DESIGN_ENGINEERING','DESIGN_APPROVER','COSTING']);
export function allowedFloors(user, { requireAssignment = false } = {}) {
  if (!user) return null; // system jobs (no request actor)
  const roles = (user.roleCodes || []).map(x => String(x).toUpperCase());
  if (roles.some(x => ['ADMIN','MANAGEMENT'].includes(x)) || user.permissionSet?.has?.('admin.update') || user.permissionSet?.has?.('*')) return null;
  const configured = Array.isArray(user.shopfloors) ? user.shopfloors : [];
  if (configured.length) return [...new Set(configured.map(x=>String(x).trim().toUpperCase()).filter(x => FLOOR_KEYS.includes(x)))];
  if (requireAssignment || roles.some(x => FLOOR_ROLES.has(x))) return [];
  return null; // shared sales/store/accounts/dispatch team with no floor assignment
}
export function ownsAll(ids, allowed) {
  return ids.length > 0 && ids.every(id => id != null && allowed.has(String(id?._id || id)));
}

/** A buyer may work an explicitly assigned, submitted requisition. This is not a
 * grant to its production WorkOrder, BOM, other requisitions, or other plants/divisions. */
export function assignedPurchaseRequisition(user) {
  const p=user?.permissionSet;
  if(!user?._id || !p?.has?.('purchase.read') || !['purchase.create','purchase.update','purchase.approve'].some(k=>p.has(k))) return null;
  return { 'assignment.to':user._id, status:{$nin:['DRAFT','REJECTED','CANCELLED','CLOSED','COMPLETED']} };
}
