// No permission such as production.approve implicitly grants access to all shop floors.
export const FLOOR_KEYS = Object.freeze(['TRANSFORMER','CSS','HT_PANEL','LT_PANEL','BUS_DUCT','MEDICAL','POWDER_COATING','OTHER','SS','CLEAN_ROOM']);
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


// National-only floor identifiers are not aliases for legacy Other.
export const NATIONAL_FLOORS = Object.freeze(['SS','CLEAN_ROOM']);
export function floorAssignmentError({ before = [], next = [], nationalWorkspace = false, targetNational = false, targetShared = false }) {
  const added = next.filter(k => !before.includes(k));
  const removed = before.filter(k => !next.includes(k));
  if (added.some(k => NATIONAL_FLOORS.includes(k)) && (!nationalWorkspace || !targetNational))
    return 'SS and Clean Room can only be assigned to employees with National plant access from the National workspace.';
  if (removed.some(k => NATIONAL_FLOORS.includes(k)) && !nationalWorkspace)
    return 'Edit National floor assignments from the National workspace.';
  if (nationalWorkspace && added.includes('OTHER'))
    return 'Other is a legacy floor. Choose an explicit National shop floor instead.';
  if (nationalWorkspace && targetShared && removed.includes('OTHER'))
    return 'This employee also works in another plant; leave their legacy Other access intact.';
  return null;
}
export function nationalFloorKey(group) {
  const key = String(group || '').trim().toUpperCase().replace(/[\s_-]+/g, '');
  if (['SS','STAINLESSSTEEL'].includes(key)) return 'SS';
  if (['CLEANROOM','CLEANROOMS'].includes(key)) return 'CLEAN_ROOM';
  return null;
}
