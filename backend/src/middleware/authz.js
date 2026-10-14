/**
 * The authorization layer.
 *
 * `requirePermission` in auth.js answers one question — does this user hold one
 * of these keys. That is necessary and not sufficient, and this file is what the
 * audit of the existing routers said was missing.
 *
 * Three failures it is built to prevent, all of which were live in the codebase:
 *
 * 1. A typo in a permission key. `requirePermission('purchase.aprove')` does not
 *    error. It denies, silently, forever, and the report is "the approve button
 *    does nothing for the purchase manager". `guard()` validates every key
 *    against the catalogue when the module is imported, so a typo takes the
 *    process down at boot with the file and the key named.
 *
 * 2. A read key inside a write guard. The workflow router had
 *    `store(...extra) => requirePermission('inventory.update', 'inventory.read', ...extra)`
 *    and used it on `POST /work-orders/:id/material-check`, which persists.
 *    `requirePermission` is any-of, so every desk holding the generously-granted
 *    `inventory.read` could write. Mixing tiers is now a configuration error
 *    that throws at boot rather than a quiet grant.
 *
 * 3. Role checks standing in for policy. "A purchase manager approves purchase
 *    orders" is expressible as a permission. "...up to five lakh, and never one
 *    they raised themselves" is not, and bolting it into controllers later means
 *    touching every router. `withPolicy` keeps the guard declarative and lets
 *    monetary bands and segregation-of-duties compose on top.
 *
 * Every decision, allow or deny, lands on `req.authz`. That is what makes the
 * coverage sentinel at the bottom possible: a route that answers 2xx to a
 * mutating request without any authorization decision having been taken is a
 * route somebody forgot to guard, and it now says so in the log instead of
 * waiting to be found.
 */

import { ALL_PERMISSIONS, ACTIONS, moduleOf } from '../utils/permissions.js';
import { forbidden, unauthorized } from '../utils/errors.js';
import { logger } from '../config/logger.js';

/* -------------------------------------------------------------------------- *
 * Tiers
 *
 * The order matters: a guard may demand keys from one tier only. `read` is
 * granted across desks on purpose — the store cannot plan without seeing
 * inbound purchase orders — and that generosity is exactly why it must never
 * appear beside a key that authorises a write.
 * -------------------------------------------------------------------------- */

export const TIERS = {
  read: ['read', 'export'],
  write: ['create', 'update', 'import'],
  commit: ['post'],
  govern: ['approve', 'delete', 'cancel']
};

const TIER_OF = {};
for (const [tier, actions] of Object.entries(TIERS)) {
  for (const a of actions) TIER_OF[a] = tier;
}

/** Sanity: every action in the catalogue must be classified. */
const unclassified = ACTIONS.filter((a) => !TIER_OF[a]);
if (unclassified.length) {
  throw new Error(`[authz] actions missing a tier in TIERS: ${unclassified.join(', ')}`);
}

export const tierOf = (permission) => TIER_OF[String(permission || '').split('.')[1]] || null;

/* -------------------------------------------------------------------------- *
 * Registration-time validation
 * -------------------------------------------------------------------------- */

/** Every key any guard in the process has demanded. Read by the doctor script. */
export const DEMANDED = new Set();

function validate(keys, { allowMixedTiers = false, label } = {}) {
  if (!keys.length) {
    throw new Error(`[authz] guard() called with no permission keys${label ? ` (${label})` : ''}`);
  }

  const unknown = keys.filter((k) => !ALL_PERMISSIONS.includes(k));
  if (unknown.length) {
    throw new Error(
      `[authz] unknown permission key${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}` +
      `${label ? ` (${label})` : ''}\n` +
      '        Keys must exist in ALL_PERMISSIONS. Check the spelling, or add the\n' +
      '        module/action to utils/permissions.js if it is genuinely new.'
    );
  }

  /*
   * The rule that matters is narrower than "one tier per guard". write, commit
   * and govern mix fine — `guard('inventory.update', 'inventory.post')` on an
   * issue screen is exactly right, and a plant that lets the store manager
   * cancel as well as amend is making a real choice.
   *
   * What may never mix is read with anything else. `read` and `export` are
   * granted across desks deliberately, so an any-of list containing one is
   * decided by that one, and every neighbouring desk inherits the write.
   */
  const tiers = new Set(keys.map(tierOf));
  if (!allowMixedTiers && tiers.has('read') && tiers.size > 1) {
    const byTier = {};
    for (const k of keys) (byTier[tierOf(k)] ||= []).push(k);
    throw new Error(
      `[authz] a guard may not put a read key beside a write key${label ? ` (${label})` : ''}: ` +
      Object.entries(byTier).map(([t, ks]) => `${t}=[${ks.join(', ')}]`).join(' ') + '\n' +
      '        Any-of means the read key is the one that decides, and read is granted\n' +
      '        across desks on purpose — so this grants the write to everyone who can\n' +
      '        see the screen. Split the route into a read guard and a write guard, or\n' +
      '        pass { allowMixedTiers: true } if the mix is genuinely intended.'
    );
  }

  keys.forEach((k) => DEMANDED.add(k));
  return keys;
}

/* -------------------------------------------------------------------------- *
 * Decision recording
 * -------------------------------------------------------------------------- */

function record(req, decision, keys, extra = {}) {
  req.authz = {
    decision,
    keys,
    tier: tierOf(keys[0]),
    module: moduleOf(keys[0]),
    at: new Date(),
    ...extra
  };
  return req.authz;
}

/**
 * A denied request is a security event, not a user error, and it is the one an
 * administrator wants to see: either somebody is probing, or a role is wrong and
 * a person cannot do their job. Written to the audit trail rather than only the
 * log, because the log rotates and the audit trail is what gets reviewed.
 *
 * Fire-and-forget: an authorization denial must return in the same millisecond
 * whether or not the audit write lands.
 */
function auditDenial(req, keys, reason) {
  const payload = {
    action: 'DENY',
    module: moduleOf(keys[0]),
    entityType: 'Request',
    actor: req.user,
    message: `${req.method} ${req.originalUrl} — ${reason}`,
    ip: req.ip,
    requestId: req.id
  };

  logger.warn(
    { user: req.user?.email, keys, method: req.method, url: req.originalUrl, requestId: req.id },
    'authorization denied'
  );

  import('../services/audit.js')
    .then(({ recordAudit }) => recordAudit(payload))
    .catch((err) => logger.error({ err }, 'denial audit write failed'));
}

/* -------------------------------------------------------------------------- *
 * Guards
 * -------------------------------------------------------------------------- */

/**
 * Any-of, with the keys checked at import time.
 *
 * Drop-in for `requirePermission`. The options object is optional and only
 * needed for the deliberate exceptions:
 *
 *   guard('purchase.approve')
 *   guard('inventory.post', 'production.post')                  // same tier, fine
 *   guard('sales.read', 'admin.read', { label: 'sales list' })
 *   guard('purchase.create', 'inventory.read', { allowMixedTiers: true })
 */
export function guard(...args) {
  const options = typeof args.at(-1) === 'object' && args.at(-1) !== null ? args.pop() : {};
  const keys = validate(args, options);

  return function authorize(req, res, next) {
    if (!req.user) return next(unauthorized());

    const held = req.user.permissionSet;
    const matched = keys.find((k) => held?.has(k));

    if (!matched) {
      record(req, 'DENY', keys);
      auditDenial(req, keys, `missing ${keys.join(' or ')}`);
      return next(forbidden(
        keys.length === 1
          ? `This needs ${keys[0]}. Ask an administrator to grant it on the Roles screen.`
          : `This needs one of: ${keys.join(', ')}. Ask an administrator to grant one on the Roles screen.`
      ));
    }

    record(req, 'ALLOW', keys, { matched });
    next();
  };
}

/**
 * All-of. For the handful of actions that genuinely need two hats at once —
 * posting a stock movement against a purchase order needs both the ledger and
 * the order.
 */
export function guardAll(...args) {
  const options = typeof args.at(-1) === 'object' && args.at(-1) !== null ? args.pop() : {};
  const keys = validate(args, { ...options, allowMixedTiers: true });

  return function authorizeAll(req, res, next) {
    if (!req.user) return next(unauthorized());

    const held = req.user.permissionSet;
    const missing = keys.filter((k) => !held?.has(k));

    if (missing.length) {
      record(req, 'DENY', keys, { missing });
      auditDenial(req, keys, `missing ${missing.join(' and ')}`);
      return next(forbidden(`This needs all of: ${keys.join(', ')}. Missing: ${missing.join(', ')}.`));
    }

    record(req, 'ALLOW', keys);
    next();
  };
}

/* -------------------------------------------------------------------------- *
 * Policies — the attribute half
 *
 * A policy receives ({ user, req, resource }) and returns true, or a string
 * explaining the refusal. Returning a string rather than false means the 403
 * can say what is actually wrong, which is the difference between an approver
 * fixing their own problem and an approver raising a ticket.
 *
 * `resource` is whatever the route already loaded — req.doc, or the document a
 * loader attached. Policies that need a document and find none pass, because a
 * policy is not a loader and must not silently allow-by-absence in the other
 * direction either; the route is responsible for loading what it wants judged.
 * -------------------------------------------------------------------------- */

/**
 * Segregation of duties. The point of an approval gate is that someone other
 * than the requester looks at it; without this, a purchase manager who also
 * holds `purchase.create` approves their own order and the gate is decorative.
 */
export const notRequester = (field = 'createdBy') => ({ user, resource }) => {
  if (!resource) return true;
  const raiser = resource[field] ?? resource.requestedBy ?? resource.raisedBy;
  if (!raiser) return true;
  return String(raiser._id || raiser) !== String(user._id)
    || 'You raised this document — it has to be approved by someone else.';
};

/** Monetary band. Anything above the ceiling escalates to the next desk. */
export const amountAtMost = (ceiling, { field = 'grandTotal', escalateTo = 'a plant head' } = {}) =>
  ({ resource }) => {
    if (!resource) return true;
    const amount = Number(resource[field] ?? resource.amount ?? 0);
    return amount <= ceiling
      || `This is ${amount.toLocaleString('en-IN')}, above your approval limit of ` +
         `${ceiling.toLocaleString('en-IN')}. It needs ${escalateTo}.`;
  };

/** Plant scoping, for the day this runs in more than one plant. */
export const samePlant = (field = 'plant') => ({ user, resource }) => {
  if (!resource || !resource[field]) return true;
  const allowed = (user.plants || []).map(String);
  if (!allowed.length) return true;
  return allowed.includes(String(resource[field]._id || resource[field]))
    || 'That document belongs to another plant.';
};

/** An escape hatch that is explicit rather than implied by a wildcard grant. */
export const unless = (permission, policy) => (ctx) =>
  ctx.user?.permissionSet?.has(permission) ? true : policy(ctx);

/**
 * Attaches policies to a guard.
 *
 *   router.post('/purchase-orders/:id/approve',
 *     withPolicy(
 *       guard('purchase.approve'),
 *       [notRequester(), unless('admin.approve', amountAtMost(500000))],
 *       { load: (req) => PurchaseOrder.findById(req.params.id).lean() }
 *     ),
 *     handler);
 *
 * `load` is optional — if the route has already put the document on `req.doc`,
 * the policies see it without a second read.
 */
export function withPolicy(baseGuard, policies = [], { load = null, resourceKey = 'doc' } = {}) {
  const list = [].concat(policies);

  return [
    baseGuard,
    async function applyPolicies(req, res, next) {
      try {
        const resource = req[resourceKey] || (load ? await load(req) : null);
        if (resource && !req[resourceKey]) req[resourceKey] = resource;

        for (const policy of list) {
          const verdict = await policy({ user: req.user, req, resource });
          if (verdict !== true) {
            record(req, 'DENY', req.authz?.keys || [], { policy: policy.name || 'policy' });
            auditDenial(req, req.authz?.keys || ['unknown.policy'], String(verdict || 'policy refused'));
            return next(forbidden(typeof verdict === 'string' ? verdict : 'A policy on this action refused it.'));
          }
        }

        record(req, 'ALLOW', req.authz?.keys || [], { policies: list.length });
        next();
      } catch (err) {
        next(err);
      }
    }
  ];
}

/* -------------------------------------------------------------------------- *
 * Coverage sentinel
 *
 * Express has no "after the handler, before the response" hook that can still
 * change the outcome, so this cannot block an unguarded route — and pretending
 * otherwise would be worse than not having it. What it does is make the gap
 * impossible to miss: any mutating request that succeeded without an
 * authorization decision is logged at error level with the route named, and in
 * a non-production process it also prints the fix.
 *
 * Mount it early, before the routers:  app.use('/api', coverageSentinel);
 * -------------------------------------------------------------------------- */

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Routes that are unauthenticated by design and must not be flagged. */
const EXEMPT = [
  /^\/api\/auth\/(login|refresh|logout|change-password)$/, // change-password acts only on the signed-in account
  /^\/api\/sales\/portal\//,
  /^\/api\/sales\/track\//,
  /^\/health$/
];

export function coverageSentinel(req, res, next) {
  res.on('finish', () => {
    if (!MUTATING.has(req.method)) return;
    if (res.statusCode >= 400) return;
    if (req.authz) return;
    if (EXEMPT.some((re) => re.test(req.originalUrl.split('?')[0]))) return;

    logger.error(
      { method: req.method, url: req.originalUrl, user: req.user?.email, requestId: req.id },
      'UNGUARDED WRITE — this route mutated state with no authorization decision'
    );

    if (process.env.NODE_ENV !== 'production') {
      console.error(
        `\n  ⚠  ${req.method} ${req.originalUrl} succeeded with no permission check.\n` +
        '     Add a guard(...) to that route. If it is deliberately open, add it to\n' +
        '     EXEMPT in middleware/authz.js so this stops firing.\n'
      );
    }
  });
  next();
}

/**
 * Boot-time report. Call from index.js once the routers are imported — every
 * guard has registered its keys by then.
 */
export function reportCoverage() {
  return {
    demanded: [...DEMANDED].sort(),
    byTier: Object.fromEntries(
      Object.keys(TIERS).map((t) => [t, [...DEMANDED].filter((k) => tierOf(k) === t).sort()])
    )
  };
}

export default guard;
