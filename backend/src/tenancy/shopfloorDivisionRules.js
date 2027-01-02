import { FLOOR_KEYS } from './shopfloorPolicy.js';

/**
 * Pure rules for deriving operational divisions dynamically from assigned
 * shopfloors — zero DB imports so tenancy hooks and services share one source
 * of truth without circular dependencies.
 */

export const SHOPFLOOR_CATALOG = Object.freeze([
  Object.freeze({ code: 'TRANSFORMER', key: 'TRANSFORMER', name: 'Transformer', label: 'Transformer', groups: Object.freeze(['A']), isPlantSpecific: false, isLegacy: false }),
  Object.freeze({ code: 'CSS', key: 'CSS', name: 'CSS (Compact Sub-Station)', label: 'CSS (Compact Sub-Station)', groups: Object.freeze(['B']), isPlantSpecific: false, isLegacy: false }),
  Object.freeze({ code: 'HT_PANEL', key: 'HT_PANEL', name: 'HT Panel', label: 'HT Panel', groups: Object.freeze(['C']), isPlantSpecific: false, isLegacy: false }),
  Object.freeze({ code: 'LT_PANEL', key: 'LT_PANEL', name: 'LT Panel', label: 'LT Panel', groups: Object.freeze(['D']), isPlantSpecific: false, isLegacy: false }),
  Object.freeze({ code: 'BUS_DUCT', key: 'BUS_DUCT', name: 'Bus Duct', label: 'Bus Duct', groups: Object.freeze(['E']), isPlantSpecific: false, isLegacy: false }),
  Object.freeze({ code: 'MEDICAL', key: 'MEDICAL', name: 'Medical Equipment', label: 'Medical Equipment', groups: Object.freeze(['F']), isPlantSpecific: false, isLegacy: false }),
  Object.freeze({ code: 'POWDER_COATING', key: 'POWDER_COATING', name: 'Powder Coating', label: 'Powder Coating', groups: Object.freeze(['G']), isPlantSpecific: false, isLegacy: false }),
  Object.freeze({ code: 'SS', key: 'SS', name: 'SS', label: 'SS', groups: Object.freeze([]), isPlantSpecific: true, isLegacy: false }),
  Object.freeze({ code: 'CLEAN_ROOM', key: 'CLEAN_ROOM', name: 'Clean Room', label: 'Clean Room', groups: Object.freeze([]), isPlantSpecific: true, isLegacy: false }),
  Object.freeze({ code: 'OTHER', key: 'OTHER', name: 'Other', label: 'Other', groups: Object.freeze([]), isPlantSpecific: false, isLegacy: true }),
]);

const FLOOR_BY_KEY = new Map(SHOPFLOOR_CATALOG.map((f) => [f.key, f]));
const FLOOR_BY_GROUP = new Map();
for (const f of SHOPFLOOR_CATALOG) {
  for (const g of f.groups) FLOOR_BY_GROUP.set(g, f.key);
}

const FLOOR_ROLES = new Set([
  'PRODUCTION_PLANNER',
  'PRODUCTION_OPERATOR',
  'PRODUCTION_MANAGER',
  'DESIGN_ENGINEERING',
  'DESIGN_APPROVER',
  'COSTING',
]);

const ALWAYS_ALL = () => String(process.env.VISIBILITY_ALL_ROLES || 'ADMIN,MANAGEMENT')
  .split(',')
  .map((s) => s.trim().toUpperCase())
  .filter(Boolean);

/** Normalises and deduplicates a list of shopfloor keys against FLOOR_KEYS. */
export function normalizeShopfloors(raw = []) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const key = String(item || '').trim().toUpperCase();
    if (!key || !FLOOR_KEYS.includes(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

/**
 * Pure: derives an employee's effective operational divisions and matching
 * configured division boundary codes from their assigned shopfloors.
 */
export function deriveDivisionsFromShopfloors(shopfloors = [], activeDivisions = [], { preferredPrimary = null } = {}) {
  const floors = normalizeShopfloors(shopfloors);
  const effective = [];
  const seen = new Set();
  const add = (code) => {
    const c = String(code || '').trim().toUpperCase();
    if (!c || seen.has(c)) return;
    seen.add(c);
    effective.push(c);
  };

  const active = (Array.isArray(activeDivisions) ? activeDivisions : [])
    .filter((d) => d && d.active !== false && d.code);

  for (const floorKey of floors) {
    const meta = FLOOR_BY_KEY.get(floorKey);
    add(floorKey);
    if (!meta) continue;

    const matchText = `${meta.key} ${meta.label}`;
    for (const d of active) {
      const divCode = String(d.code).trim().toUpperCase();
      const groupHit = (meta.groups || []).some((g) => (d.groups || []).includes(g));
      let patternHit = false;
      if (d.categoryPattern) {
        try {
          patternHit = new RegExp(d.categoryPattern, 'i').test(matchText);
        } catch {
          patternHit = false;
        }
      }
      if (groupHit || patternHit || divCode === floorKey) {
        add(divCode);
      }
    }
  }

  const pref = preferredPrimary ? String(preferredPrimary).trim().toUpperCase() : null;
  const activeSet = new Set(active.map((d) => String(d.code).trim().toUpperCase()));
  const primaryDivision = (pref && seen.has(pref))
    ? pref
    : (effective.find((c) => activeSet.has(c)) || effective[0] || null);

  return {
    shopfloors: floors,
    operationalDivisions: floors,
    divisions: effective,
    primaryDivision,
  };
}

/** Pure: fallback shopfloor operational division for a Product Master group letter. */
export function shopfloorKeyForGroup(letter) {
  return FLOOR_BY_GROUP.get(String(letter || '').trim().toUpperCase()) || null;
}

export function isFloorIsolatedRoleSet(roleCodes = []) {
  return (roleCodes || []).some((r) => FLOOR_ROLES.has(String(r || '').toUpperCase()));
}

export function isManagementRoleSet(roleCodes = [], permissions = new Set()) {
  if (permissions?.has?.('admin.update') || permissions?.has?.('*')) return true;
  const unrestricted = ALWAYS_ALL();
  return (roleCodes || []).some((r) => unrestricted.includes(String(r || '').toUpperCase()));
}

export default {
  SHOPFLOOR_CATALOG,
  normalizeShopfloors,
  deriveDivisionsFromShopfloors,
  shopfloorKeyForGroup,
  isFloorIsolatedRoleSet,
  isManagementRoleSet,
};
