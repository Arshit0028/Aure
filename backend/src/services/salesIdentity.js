import { grantedSalesPermissions, hasSalesPermission } from '../config/salesPermissions.js';

/**
 * Prepares `req.user` for the sales module.
 *
 * The application's `authenticate` middleware already does the hard part: it loads the user,
 * expands every role's permissions, applies `extraPermissions` and subtracts
 * `deniedPermissions`, leaving `permissionSet` and `permissions` on the request. This module
 * consumes that directly rather than re-deriving it — two implementations of the same rule
 * drift apart, and the one that drifts is always the one nobody is looking at.
 *
 * All that remains is row-level scope and the development override.
 */

const ALL_SCOPE_ROLES = new Set([
  'ADMIN', 'MANAGEMENT', 'ACCOUNTS', 'SALES',
  'PRODUCTION_PLANNER', 'PRODUCTION_OPERATOR', 'STORE', 'DISPATCH', 'QUALITY'
]);

function devOverrideActive() {
  if (String(process.env.SALES_DEV_GRANT_ALL || '') !== 'true') return false;
  if (process.env.NODE_ENV === 'production') {
    console.error('[sales-v2] SALES_DEV_GRANT_ALL is set but NODE_ENV=production — refusing to apply it.');
    return false;
  }
  return true;
}

let warnedOnce = false;

export function resolveSalesIdentity() {
  if (devOverrideActive()) {
    console.warn('┌' + '─'.repeat(72));
    console.warn('│ [sales-v2] SALES_DEV_GRANT_ALL=true');
    console.warn('│ Every authenticated user has full sales access. Development only.');
    console.warn('└' + '─'.repeat(72));
  }

  return function salesIdentity(req, res, next) {
    if (!req.user || req.user.__salesResolved) return next();

    const roleCodes = req.user.roleCodes
      || (req.user.roles || []).map((r) => r?.code).filter(Boolean);

    if (devOverrideActive()) {
      const held = new Set(req.user.permissions || []);
      held.add('admin.update');
      held.add('admin.read');
      req.user.permissions = [...held];
      req.user.permissionSet = held;
    }

    /*
     * Scope. Every role this application defines is company-wide — there is no territory or
     * reporting structure to narrow by — so sales rows are not filtered by owner. Anything
     * that later introduces territories only has to set `req.user.scope` here.
     */
    req.user.scope = roleCodes.some((c) => ALL_SCOPE_ROLES.has(String(c).toUpperCase()))
      ? 'ALL'
      : (req.user.scope || 'ALL');

    req.user.__salesResolved = true;

    if (!warnedOnce && !hasSalesPermission(req.user, 'sales.lead.view')) {
      warnedOnce = true;
      console.warn(
        `[sales-v2] ${req.user.email || req.user._id} cannot read sales records.\n` +
        `           roles: ${roleCodes.join(', ') || 'none'}\n` +
        `           holds: ${(req.user.permissions || []).filter((p) => p.startsWith('sales.')).join(', ') || 'no sales.* permission'}\n` +
        '           This module needs sales.read. Grant it in the roles screen.'
      );
    }

    next();
  };
}

/**
 * Diagnostic at GET /api/sales/whoami.
 *
 * `salesPermissions` is the list of granular keys the user actually satisfies, computed
 * server-side from their native permissions. The frontend reads exactly this, so a button is
 * visible if and only if the API would honour the click behind it.
 */
export function whoamiHandler(req, res) {
  const native = (req.user?.permissions || []);

  res.json({
    success: true,
    data: {
      user: { id: req.user?._id, name: req.user?.name, email: req.user?.email },
      roles: req.user?.roleCodes || (req.user?.roles || []).map((r) => r?.code),
      scope: req.user?.scope,
      resolverRan: req.user?.__salesResolved === true,
      devOverride: devOverrideActive(),
      nativePermissions: native.filter((p) => /^(sales|admin|production|inventory|accounts|reports|files|approvals)\./.test(p)).sort(),
      salesPermissions: grantedSalesPermissions(req.user),
      canApprove: hasSalesPermission(req.user, 'sales.quotation.approve'),
      canCreate: hasSalesPermission(req.user, 'sales.quotation.create'),
      diagnosis: !req.user?.__salesResolved
        ? 'The identity resolver did not run — salesV2.install.js is not the updated version.'
        : native.some((p) => p.startsWith('sales.')) ? undefined
          : 'This user holds no sales.* permission. Their role needs sales.read at minimum.'
    }
  });
}

export default resolveSalesIdentity;
