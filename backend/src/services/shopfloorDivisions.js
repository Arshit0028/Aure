import mongoose from 'mongoose';
import { invalidateAccess, loadAccess } from '../tenancy/divisionScope.js';
import {
  SHOPFLOOR_CATALOG,
  normalizeShopfloors,
  deriveDivisionsFromShopfloors,
  isFloorIsolatedRoleSet,
  isManagementRoleSet,
} from '../tenancy/shopfloorDivisionRules.js';
import { recordAudit } from './audit.js';

export {
  SHOPFLOOR_CATALOG,
  normalizeShopfloors,
  deriveDivisionsFromShopfloors,
  isFloorIsolatedRoleSet,
  isManagementRoleSet,
};

/**
 * Dynamic Operational Division & Shopfloor Synchronisation Service.
 *
 * Automatically synchronises an employee's effective operational divisions
 * whenever their shopfloor assignments change (supporting single and multi-
 * shopfloor assignments across both NEMR and National/NILS), while preserving
 * Admin/Management oversight and historical record compatibility.
 */

const db = () => mongoose.connection.db;
const S = (v) => String(v?._id || v || '');
const OID = (v) => new mongoose.Types.ObjectId(S(v));

export async function syncUserDivisionsFromShopfloors(
  userId,
  { shopfloors = undefined, actor = null, reason = 'Automatic sync from shopfloor assignment', preferredPrimary = null, allDivisions = undefined } = {},
) {
  if (!db() || !userId) return null;
  const uid = OID(userId);
  const [user, roles, accessState] = await Promise.all([
    db().collection('users').findOne(
      { _id: uid },
      { projection: { name: 1, email: 1, roles: 1, shopfloors: 1, divisions: 1, primaryDivision: 1, allDivisions: 1, divisionSource: 1 } },
    ),
    db().collection('roles').find({}).project({ code: 1, permissions: 1 }).toArray(),
    loadAccess(),
  ]);
  if (!user) return null;

  const roleMap = new Map(roles.map((r) => [S(r._id), r]));
  const userRoles = (user.roles || []).map((id) => roleMap.get(S(id))).filter(Boolean);
  const roleCodes = userRoles.map((r) => r.code);
  const permSet = new Set(userRoles.flatMap((r) => r.permissions || []));
  const management = isManagementRoleSet(roleCodes, permSet);
  const floors = normalizeShopfloors(shopfloors !== undefined ? shopfloors : (user.shopfloors || []));
  const activeDivisions = (accessState?.divisions || []).filter((d) => d.active !== false);

  const before = {
    shopfloors: user.shopfloors || [],
    divisions: user.divisions || [],
    primaryDivision: user.primaryDivision || null,
    allDivisions: Boolean(user.allDivisions),
  };

  let nextDivisions = user.divisions || [];
  let nextPrimary = user.primaryDivision || null;
  let nextAll = typeof allDivisions === 'boolean' ? allDivisions : Boolean(user.allDivisions);
  let source = user.divisionSource || 'MANUAL';

  if (management) {
    nextAll = true;
    const derived = deriveDivisionsFromShopfloors(floors, activeDivisions, { preferredPrimary: preferredPrimary || user.primaryDivision });
    nextDivisions = derived.divisions.length ? derived.divisions : (user.divisions || []);
    nextPrimary = derived.primaryDivision || user.primaryDivision || activeDivisions[0]?.code || null;
    source = 'MANAGEMENT';
  } else if (floors.length > 0 && !nextAll) {
    const derived = deriveDivisionsFromShopfloors(floors, activeDivisions, { preferredPrimary: preferredPrimary || user.primaryDivision });
    nextDivisions = derived.divisions;
    nextPrimary = derived.primaryDivision;
    source = 'SHOPFLOOR';
  } else if (floors.length === 0 && !nextAll && (isFloorIsolatedRoleSet(roleCodes) || user.divisionSource === 'SHOPFLOOR')) {
    nextDivisions = [];
    nextPrimary = null;
    source = 'SHOPFLOOR';
  }

  const now = new Date();
  await db().collection('users').updateOne(
    { _id: uid },
    {
      $set: {
        divisions: nextDivisions,
        primaryDivision: nextPrimary,
        allDivisions: nextAll,
        operationalDivisions: floors,
        divisionSource: source,
        divisionSyncedAt: now,
        accessChangedAt: now,
        ...(actor?._id ? { accessChangedBy: OID(actor._id) } : {}),
      },
    },
  );
  invalidateAccess();

  const changed = JSON.stringify(before.divisions) !== JSON.stringify(nextDivisions)
    || before.primaryDivision !== nextPrimary
    || before.allDivisions !== nextAll;

  if (changed) {
    await recordAudit({
      action: 'UPDATE',
      module: 'security',
      entityType: 'User',
      entityId: uid,
      entityNumber: user.email,
      ...(actor?._id ? { actor } : { actorName: actor?.name || 'system' }),
      before,
      after: { shopfloors: floors, divisions: nextDivisions, primaryDivision: nextPrimary, allDivisions: nextAll, divisionSource: source },
      message: `Operational divisions auto-synced from shopfloors [${floors.join(', ') || 'none'}]: ${before.divisions.join(', ') || 'none'} → ${nextAll ? 'ALL' : (nextDivisions.join(', ') || 'none')} — ${reason}`,
    }).catch(() => {});
  }

  return {
    userId: uid,
    shopfloors: floors,
    operationalDivisions: floors,
    divisions: nextDivisions,
    primaryDivision: nextPrimary,
    allDivisions: nextAll,
    divisionSource: source,
    changed,
  };
}

export async function syncAllUsersFromShopfloors({ actor = null, reason = 'Bulk shopfloor-to-division synchronisation', dryRun = false } = {}) {
  const [users, roles, accessState] = await Promise.all([
    db().collection('users').find({ isActive: { $ne: false } })
      .project({ name: 1, email: 1, roles: 1, shopfloors: 1, divisions: 1, primaryDivision: 1, allDivisions: 1, divisionSource: 1 })
      .toArray(),
    db().collection('roles').find({}).project({ code: 1, permissions: 1 }).toArray(),
    loadAccess(),
  ]);
  const roleMap = new Map(roles.map((r) => [S(r._id), r]));
  const activeDivisions = (accessState?.divisions || []).filter((d) => d.active !== false);

  const summary = {
    dryRun: Boolean(dryRun),
    scanned: users.length,
    synced: 0,
    unchanged: 0,
    skippedManagement: 0,
    skippedSharedNoFloor: 0,
    changes: [],
  };

  for (const u of users) {
    const userRoles = (u.roles || []).map((id) => roleMap.get(S(id))).filter(Boolean);
    const roleCodes = userRoles.map((r) => r.code);
    const permSet = new Set(userRoles.flatMap((r) => r.permissions || []));
    if (isManagementRoleSet(roleCodes, permSet) || u.allDivisions) {
      summary.skippedManagement += 1;
      continue;
    }
    const floors = normalizeShopfloors(u.shopfloors || []);
    if (!floors.length) {
      summary.skippedSharedNoFloor += 1;
      continue;
    }
    const derived = deriveDivisionsFromShopfloors(floors, activeDivisions, { preferredPrimary: u.primaryDivision });
    const currentSorted = [...(u.divisions || [])].sort();
    const derivedSorted = [...derived.divisions].sort();
    const differs = JSON.stringify(currentSorted) !== JSON.stringify(derivedSorted)
      || (u.primaryDivision || null) !== derived.primaryDivision
      || u.divisionSource !== 'SHOPFLOOR';

    if (!differs) {
      summary.unchanged += 1;
      continue;
    }

    summary.changes.push({
      userId: S(u._id),
      name: u.name,
      email: u.email,
      shopfloors: floors,
      beforeDivisions: u.divisions || [],
      afterDivisions: derived.divisions,
      beforePrimary: u.primaryDivision || null,
      afterPrimary: derived.primaryDivision,
    });

    if (!dryRun) {
      await syncUserDivisionsFromShopfloors(u._id, { shopfloors: floors, actor, reason });
    }
    summary.synced += 1;
  }

  return summary;
}

export default {
  SHOPFLOOR_CATALOG,
  normalizeShopfloors,
  deriveDivisionsFromShopfloors,
  isFloorIsolatedRoleSet,
  isManagementRoleSet,
  syncUserDivisionsFromShopfloors,
  syncAllUsersFromShopfloors,
};
