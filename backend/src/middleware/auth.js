import { admitRead } from '../services/readCapacity.js';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { User } from '../models/index.js';
import { cachedUser } from '../services/authCache.js';
import { expand, withImplied, ALL_PERMISSIONS } from '../utils/permissions.js';
import { unauthorized, forbidden } from '../utils/errors.js';
import { logger } from '../config/logger.js';
import { guard, guardAll, tierOf } from './authz.js';

/**
 * Authentication, and the compatibility surface for authorization.
 *
 * `guard()` in authz.js is the real thing — it validates keys at import time,
 * refuses to mix permission tiers, records every decision and audits denials.
 * `requirePermission` below is kept because sixteen routers call it, and it now
 * delegates to `guard()` so those routers get decision recording and denial
 * auditing without being rewritten.
 *
 * The one difference: `requirePermission` warns where `guard` throws. A typo or
 * a mixed-tier guard in an existing router prints a loud, actionable warning at
 * boot instead of refusing to start, so the migration can be done a router at a
 * time rather than all at once. New routes should call `guard` directly and get
 * the hard failure.
 */

export function signAccessToken(user) {
  return jwt.sign({ sub: String(user._id), typ: 'access' }, env.jwt.accessSecret, { expiresIn: env.jwt.accessTtl });
}
export function signRefreshToken(user) {
  return jwt.sign({ sub: String(user._id), typ: 'refresh' }, env.jwt.refreshSecret, { expiresIn: env.jwt.refreshTtl });
}
export function verifyRefreshToken(token) {
  return jwt.verify(token, env.jwt.refreshSecret);
}

/** Loads the user, resolves role + user-level permissions, denies take precedence. */
export async function loadUserWithPermissions(userId) {
  /*
   * One round trip, not two. `populate` cannot run until the user document is back, so this was
   * read-the-user then read-their-roles-and-department — unnoticeable next to a local database,
   * a quarter of a second of dead time on a hosted one, on the first request of every person
   * every time the cache above lapses. $lookup does both in a single query.
   *
   * The shape is exactly what populate produced: `roles` an array of role documents in the
   * order the user lists them (a $lookup does not promise that order, so it is restored here),
   * and `department` a single { _id, name, code } or null.
   */
  const id = typeof userId === 'string' ? new mongoose.Types.ObjectId(userId) : userId;
  const [user] = await User.aggregate([
    { $match: { _id: id } },
    { $lookup: { from: 'roles', localField: 'roles', foreignField: '_id', as: 'roleDocs' } },
    { $lookup: { from: 'departments', localField: 'department', foreignField: '_id', as: 'departmentDocs' } },
  ]);
  if (!user || !user.isActive) return null;
  const order = (user.roles || []).map(String);
  user.roles = (user.roleDocs || []).sort((a, b) => order.indexOf(String(a._id)) - order.indexOf(String(b._id)));
  const dept = (user.departmentDocs || [])[0] || null;
  user.department = dept ? { _id: dept._id, code: dept.code, name: dept.name } : null;
  delete user.roleDocs;
  delete user.departmentDocs;
  const rolePerms = (user.roles || []).flatMap((r) => r.permissions || []);
  /* Design does the costing: design.X brings costing.X (utils/permissions.js › IMPLIED). */
  const set = withImplied(expand([...rolePerms, ...(user.extraPermissions || [])]));
  for (const denied of user.deniedPermissions || []) set.delete(denied);
  user.permissionSet = set;
  user.permissions = Array.from(set);
  user.roleCodes = (user.roles || []).map((r) => r.code);
  return user;
}

/** True when the token predates the user's last password change or reset. */
export function issuedBeforePasswordChange(payload, user) {
  if (user?.sessionsRevokedAt && (!payload?.iat || payload.iat <= Math.floor(new Date(user.sessionsRevokedAt).getTime() / 1000))) return true;
  if (!user?.passwordChangedAt || !payload?.iat) return false;
  return payload.iat < Math.floor(new Date(user.passwordChangedAt).getTime() / 1000);
}

export async function authenticate(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : req.cookies?.accessToken;
    if (!token) throw unauthorized();
    const payload = req.verifiedToken?.token === token ? req.verifiedToken.payload : jwt.verify(token, env.jwt.accessSecret);
    if (payload.typ !== 'access') throw unauthorized('Wrong token type');
    // Use only the verified identity for scheduling. Acquire once even on
    // nested routers and check account access after the wait.
    if (req.method === 'GET' && !await admitRead(req, res, payload.sub)) return;
    const shared = await cachedUser(payload.sub, loadUserWithPermissions);
    if (!shared) throw unauthorized('This account is no longer active');
    /* Each request gets its own copy: a handler that changes req.user never touches the cache. */
    const user = { ...shared, permissionSet: new Set(shared.permissionSet), permissions: [...shared.permissions] };
    if (issuedBeforePasswordChange(payload, user)) throw unauthorized('Your session ended. Sign in again.');
    req.user = user;
    /* This device's sign-in session (services/authSessions.js) — signing out ends only this one. */
    req.sessionId = payload.sid || null;
    next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') return next(unauthorized('Session expired — sign in again'));
    if (err.status) return next(err);
    if (err.name === 'JsonWebTokenError' || err.name === 'NotBeforeError') return next(unauthorized());
    /* Anything else is the server's trouble (the database busy or unreachable), not the
       person's session: answering 401 here would sign a whole plant out over a hiccup. */
    logger.warn({ err: err.message, name: err.name }, 'authenticate: could not load the signed-in user');
    next(Object.assign(new Error('The server is busy — please retry in a moment.'), { status: 503, code: 'SERVICE_BUSY', expose: true }));
  }
}

/* -------------------------------------------------------------------------- *
 * Legacy surface
 * -------------------------------------------------------------------------- */

const warned = new Set();
const warnOnce = (key, message) => {
  if (warned.has(key)) return;
  warned.add(key);
  logger.warn(message);
  if (process.env.NODE_ENV !== 'production') console.warn(`\n  ⚠  ${message}\n`);
};

/**
 * Every mutating route declares the permission it needs. No implicit access.
 *
 * Delegates to `guard()`. Where `guard` would throw — an unknown key, or read
 * and write keys in the same any-of list — this warns and carries on, so an
 * existing router keeps working while the problem is visible.
 */
export const requirePermission = (...needed) => {
  const unknown = needed.filter((k) => !ALL_PERMISSIONS.includes(k));
  if (unknown.length) {
    warnOnce(`unknown:${unknown.join(',')}`,
      `[authz] requirePermission was given a key that is not in the catalogue: ${unknown.join(', ')}. ` +
      'It will never match, so this route denies everyone. Fix the spelling or add the key to utils/permissions.js.');
  }

  const tiers = new Set(needed.filter((k) => ALL_PERMISSIONS.includes(k)).map(tierOf));
  if (tiers.size > 1 && tiers.has('read')) {
    warnOnce(`mixed:${needed.join(',')}`,
      `[authz] requirePermission(${needed.join(', ')}) mixes a read key with a write key. ` +
      'Any-of means the read key decides, so everyone who can read can also perform this action. ' +
      'Use guard() from middleware/authz.js and split the route.');
  }

  const known = needed.filter((k) => ALL_PERMISSIONS.includes(k));
  if (!known.length) {
    return (req, res, next) => next(forbidden(`Missing permission: ${needed.join(' or ')}`));
  }

  return guard(...known, { allowMixedTiers: true, label: 'requirePermission (legacy)' });
};

export const requireAnyRole = (...codes) => (req, res, next) => {
  if (!req.user) return next(unauthorized());
  if (!req.user.roleCodes.some((c) => codes.includes(c))) return next(forbidden(`Requires role: ${codes.join(', ')}`));
  next();
};

export { guard, guardAll };
