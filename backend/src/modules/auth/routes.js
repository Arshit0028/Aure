import { Router } from 'express';
import argon2 from 'argon2';
import { z } from 'zod';
import { User, LoginHistory, Role } from '../../models/index.js';
import { signAccessToken, signRefreshToken, verifyRefreshToken, authenticate, loadUserWithPermissions, issuedBeforePasswordChange } from '../../middleware/auth.js';
import { authIpLimiter } from '../../middleware/rateLimit.js';
import { validate } from '../../middleware/validate.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { unauthorized, badRequest } from '../../utils/errors.js';
import { recordAudit } from '../../services/audit.js';
import { issueSeal } from '../../services/passwordSeal.js';

const router = Router();

const loginSchema = z.object({ email: z.string().email().max(254), password: z.string().min(6).max(256) });

/*
 * An unknown email used to fail before any hashing, and a known one after an
 * argon2 verify — a timing difference that tells an attacker which addresses
 * have accounts. Unknown emails now verify against a throwaway hash too.
 */
let dummyHash = null;
const burnVerify = async (password) => {
  dummyHash ||= await argon2.hash('timing-equaliser-not-a-password');
  await argon2.verify(dummyHash, password).catch(() => false);
};

/** Matches the hint on the change-password screen: 8+ characters, letters and numbers. */
function passwordProblem(next, current) {
  if (typeof next !== 'string' || next.length < 8) return 'New password must be at least 8 characters';
  if (next.length > 256) return 'New password is too long';
  if (!/[A-Za-z]/.test(next) || !/\d/.test(next)) return 'New password must contain both letters and numbers';
  if (current && next === current) return 'Choose a password different from the current one';
  return null;
}

const publicUser = (user) => ({
  id: user._id, name: user.name, email: user.email,
  roles: (user.roles || []).map((r) => ({ id: r._id, code: r.code, name: r.name })),
  roleCodes: user.roleCodes, permissions: user.permissions,
  department: user.department, mustChangePassword: user.mustChangePassword,
  avatarUrl: user.avatarUrl || null
});

/* The key and one-time challenge the browser seals a password with (services/passwordSeal.js). The
   seal is opened before this router (app.js), so /login and /change-password read the fields as before. */
router.get('/seal', (req, res) => ok(res, issueSeal()));

router.post('/login', authIpLimiter, validate({ body: loginSchema }), asyncHandler(async (req, res) => {
  const { email, password } = req.body;
  const user = await User.findOne({ email: email.toLowerCase() }).select('+passwordHash').populate('roles');

  const fail = async (reason) => {
    await LoginHistory.create({ user: user?._id, email, success: false, ip: req.ip, userAgent: req.headers['user-agent'], reason });
    throw unauthorized('Email or password is incorrect');
  };

  if (!user) { await burnVerify(password); await fail('unknown email'); }
  if (!user.isActive) await fail('inactive account');
  const valid = await argon2.verify(user.passwordHash, password).catch(() => false);
  if (!valid) await fail('bad password');

  const accessToken = signAccessToken(user);
  const refreshToken = signRefreshToken(user);
  user.refreshTokenHash = await argon2.hash(refreshToken);
  user.lastLoginAt = new Date();
  await user.save();

  await LoginHistory.create({ user: user._id, email, success: true, ip: req.ip, userAgent: req.headers['user-agent'] });
  await recordAudit({ action: 'LOGIN', module: 'admin', entityType: 'User', entityId: user._id, actor: user, ip: req.ip, message: 'Signed in' });

  const full = await loadUserWithPermissions(user._id);
  ok(res, { accessToken, refreshToken, user: publicUser(full) });
}));

router.post('/refresh', asyncHandler(async (req, res) => {
  const { refreshToken } = req.body;
  if (!refreshToken) throw badRequest('Refresh token is required');
  let payload;
  try { payload = verifyRefreshToken(refreshToken); } catch { throw unauthorized('Refresh token is invalid or expired'); }
  const user = await User.findById(payload.sub).select('+refreshTokenHash');
  if (!user || !user.refreshTokenHash) throw unauthorized('Session no longer valid');
  /* A deactivated account, or one whose password changed after this token was issued, cannot mint new sessions. */
  if (!user.isActive) throw unauthorized('This account is no longer active');
  if (issuedBeforePasswordChange(payload, user)) throw unauthorized('Your password was changed — sign in again');
  const matches = await argon2.verify(user.refreshTokenHash, refreshToken).catch(() => false);
  if (!matches) throw unauthorized('Session no longer valid');

  const accessToken = signAccessToken(user);
  const rotated = signRefreshToken(user);
  user.refreshTokenHash = await argon2.hash(rotated);
  await user.save();
  ok(res, { accessToken, refreshToken: rotated });
}));

router.post('/logout', authenticate, asyncHandler(async (req, res) => {
  await User.updateOne({ _id: req.user._id }, { $unset: { refreshTokenHash: 1 } });
  await recordAudit({ action: 'LOGOUT', module: 'admin', entityType: 'User', entityId: req.user._id, actor: req.user, ip: req.ip });
  ok(res, { signedOut: true });
}));

router.get('/me', authenticate, asyncHandler(async (req, res) => ok(res, publicUser(req.user))));

router.post('/change-password', authenticate, asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  const problem = passwordProblem(newPassword, currentPassword);
  if (problem) throw badRequest(problem);
  const user = await User.findById(req.user._id).select('+passwordHash');
  const valid = await argon2.verify(user.passwordHash, currentPassword || '').catch(() => false);
  if (!valid) throw unauthorized('Current password is incorrect');
  user.passwordHash = await argon2.hash(newPassword);
  user.mustChangePassword = false;
  /* Every other session (another browser, a stolen token) ends here; this one gets a fresh pair. */
  user.passwordChangedAt = new Date();
  const accessToken = signAccessToken(user);
  const refreshToken = signRefreshToken(user);
  user.refreshTokenHash = await argon2.hash(refreshToken);
  await user.save();
  await recordAudit({ action: 'UPDATE', module: 'admin', entityType: 'User', entityId: user._id, actor: req.user, message: 'Password changed' });
  ok(res, { changed: true, accessToken, refreshToken });
}));

router.get('/roles', authenticate, asyncHandler(async (req, res) => ok(res, await Role.find({ isActive: true }).lean())));

export default router;
