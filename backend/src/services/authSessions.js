import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import argon2 from 'argon2';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { unauthorized } from '../utils/errors.js';

/**
 * Sign-in sessions — one per device (round 102).
 *
 * The user record held ONE refresh-token hash, replaced on every sign-in and every refresh.
 * So signing in on a phone signed the laptop out, two people sharing a login signed each other
 * out, and two tabs of the same browser raced each other's rotation: whichever renewed second
 * presented a token that no longer matched and was signed out — every quarter of an hour, when
 * the access token ran out.
 *
 * Now each sign-in opens its own session (`sessions[]`, up to MAX_SESSIONS, the least recently
 * used dropped first) and its refresh token names it (`sid`). A refresh rotates that session only.
 * The token just replaced is still accepted for GRACE_MS, so a renewal whose answer was lost on
 * the way (a dropped connection, a sleeping server) does not end the session. Signing out ends
 * this device's session; a password change or reset ends them all (the passwordChangedAt check
 * already refuses every older token).
 *
 * Refresh tokens are long random signed values, not passwords: they are stored as SHA-256, which
 * lets a session be found and rotated in one atomic update. Tokens issued before this change
 * (no `sid`) are still honoured once through the old argon2 hash and moved into a session.
 */

export const MAX_SESSIONS = 10;
export const GRACE_MS = 2 * 60 * 1000;

const Users = () => mongoose.model('User').collection;
const sha = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const newSid = () => crypto.randomBytes(12).toString('hex');
const clip = (s, n) => String(s || '').slice(0, n);

export function signAccess(user, sid) {
  return jwt.sign({ sub: String(user._id), typ: 'access', ...(sid ? { sid } : {}) }, env.jwt.accessSecret, { expiresIn: env.jwt.accessTtl });
}
function signRefresh(user, sid) {
  /* jti: two refreshes in the same second must not produce the same token (and hash). */
  return jwt.sign({ sub: String(user._id), typ: 'refresh', sid, jti: crypto.randomBytes(8).toString('hex') }, env.jwt.refreshSecret, { expiresIn: env.jwt.refreshTtl });
}

/** A new session for this device. Keeps the newest MAX_SESSIONS sessions of the person. */
export async function openSession(user, req) {
  const sid = newSid();
  const refreshToken = signRefresh(user, sid);
  const now = new Date();
  await Users().updateOne({ _id: user._id }, {
    $push: {
      sessions: {
        $each: [{ sid, hash: sha(refreshToken), createdAt: now, lastUsedAt: now, userAgent: clip(req?.headers?.['user-agent'], 200), ip: clip(req?.ip, 64) }],
        $sort: { lastUsedAt: -1 },
        $slice: MAX_SESSIONS,
      },
    },
  });
  return { accessToken: signAccess(user, sid), refreshToken, sid };
}

/**
 * Exchanges a refresh token for a new pair. Throws 401 (the client signs out) only when the token
 * is not a live session: expired, forged, from a closed session, or older than a password change.
 */
export async function rotateSession(refreshToken, req, { issuedBeforePasswordChange } = {}) {
  let payload;
  try { payload = jwt.verify(refreshToken, env.jwt.refreshSecret); } catch { throw unauthorized('Refresh token is invalid or expired'); }
  if (payload.typ !== 'refresh') throw unauthorized('Wrong token type');
  const User = mongoose.model('User');
  const user = await User.findById(payload.sub).select('+refreshTokenHash isActive passwordChangedAt sessionsRevokedAt').lean();
  if (!user) throw unauthorized('Session no longer valid');
  if (!user.isActive) throw unauthorized('This account is no longer active');
  if (issuedBeforePasswordChange?.(payload, user)) throw unauthorized('Your session ended. Sign in again.');

  /* A token from before sessions existed: honoured once through the old hash, then moved into a session. */
  if (!payload.sid) {
    const matches = user.refreshTokenHash && await argon2.verify(user.refreshTokenHash, refreshToken).catch(() => false);
    if (!matches) throw unauthorized('Session no longer valid');
    await Users().updateOne({ _id: user._id }, { $unset: { refreshTokenHash: 1 } });
    return openSession(user, req);
  }

  const h = sha(refreshToken);
  const now = new Date();
  const fresh = signRefresh(user, payload.sid);
  const set = { 'sessions.$.hash': sha(fresh), 'sessions.$.lastUsedAt': now, 'sessions.$.ip': clip(req?.ip, 64) };
  /* The current token: rotate, remembering it for the grace period. */
  let r = await Users().updateOne(
    { _id: user._id, sessions: { $elemMatch: { sid: payload.sid, hash: h } } },
    { $set: { ...set, 'sessions.$.prevHash': h, 'sessions.$.rotatedAt': now } },
  );
  if (!r.modifiedCount) {
    /* The token this session had a moment ago — its renewal's answer never arrived. */
    r = await Users().updateOne(
      { _id: user._id, sessions: { $elemMatch: { sid: payload.sid, prevHash: h, rotatedAt: { $gte: new Date(now.getTime() - GRACE_MS) } } } },
      { $set: set },
    );
  }
  if (!r.modifiedCount) throw unauthorized('Session no longer valid');
  return { accessToken: signAccess(user, payload.sid), refreshToken: fresh, sid: payload.sid };
}

/** Signing out: this device's session only (all of them for an old token without a session id). */
export async function closeSession(userId, sid) {
  if (sid) await Users().updateOne({ _id: new mongoose.Types.ObjectId(String(userId)) }, { $pull: { sessions: { sid } } });
  else await Users().updateOne({ _id: new mongoose.Types.ObjectId(String(userId)) }, { $unset: { refreshTokenHash: 1 }, $set: { sessions: [] } });
}

/** Every session of the person (password change or reset). */
export async function closeAllSessions(userId) {
  await Users().updateOne({ _id: new mongoose.Types.ObjectId(String(userId)) }, { $unset: { refreshTokenHash: 1 }, $set: { sessions: [] } });
}

export default { openSession, rotateSession, closeSession, closeAllSessions, signAccess, MAX_SESSIONS, GRACE_MS };
