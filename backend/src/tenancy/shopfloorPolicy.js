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


// Explicit floors for both supported catalogues, never aliases for legacy Other.
export const SS_FLOORS = Object.freeze(['SS','CLEAN_ROOM']);
export function floorAssignmentError({ before = [], next = [], nationalWorkspace = false, supportedWorkspace = false, targetWorkspace = false, targetShared = false, multiPlant = false }) {
  const added = next.filter(k => !before.includes(k));
  const removed = before.filter(k => !next.includes(k));
  if ([...added, ...removed].some(k => SS_FLOORS.includes(k))) {
    if (!supportedWorkspace || !targetWorkspace)
      return 'Change SS or Clean Room assignments from the employee’s authorized plant workspace.';
    if (multiPlant)
      return 'SS and Clean Room assignments require a single-plant employee profile. Shared logins must not gain floor access in both plants implicitly.';
  }
  if (nationalWorkspace && added.includes('OTHER'))
    return 'Other is a legacy floor. Choose an explicit National shop floor instead.';
  if (nationalWorkspace && targetShared && removed.includes('OTHER'))
    return 'This employee also works in another plant; leave their legacy Other access intact.';
  return null;
}
export function explicitFloorKey(group) {
  const key = String(group || '').trim().toUpperCase().replace(/[\s_-]+/g, '');
  if (['SS','STAINLESSSTEEL'].includes(key)) return 'SS';
  if (['CLEANROOM','CLEANROOMS'].includes(key)) return 'CLEAN_ROOM';
  return null;
}

export function explicitCatalogueFloor(item, owners = {}) {
  if (!item?.plant) return null;
  const id = String(item.plant?._id || item.plant);
  if (![owners?.national, owners?.nemr].filter(Boolean).some(p => String(p) === id)) return null;
  const group = (item.specSheet || []).find(s => String(s.label).toLowerCase() === 'group')?.value;
  return explicitFloorKey(group || item.category);
}
