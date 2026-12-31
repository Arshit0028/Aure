import { preference } from '../../services/push/whatsapp.js';
import { Router } from 'express';
import argon2 from 'argon2';
import { z } from 'zod';
import { User, LoginHistory, Role } from '../../models/index.js';
import { authenticate, loadUserWithPermissions, issuedBeforePasswordChange } from '../../middleware/auth.js';
import { authIpLimiter } from '../../middleware/rateLimit.js';
import { validate } from '../../middleware/validate.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { unauthorized, badRequest } from '../../utils/errors.js';
import { recordAudit } from '../../services/audit.js';
import { issueSeal } from '../../services/passwordSeal.js';
import sessions from '../../services/authSessions.js';
import google from '../../services/google/oauth.js';
import googleRoutes, { publicUser } from './google.js';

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

/* Sign in with Google and Gmail sending (round 119) — /api/auth/google/* */
router.use('/google', googleRoutes);

/* The key and one-time challenge the browser seals a password with (services/passwordSeal.js). The
   seal is opened before this router (app.js), so /login and /change-password read the fields as before. */
router.get('/seal', (req, res) => ok(res, issueSeal()));

router.post('/login', authIpLimiter, asyncHandler(async (req, res, next) => {
  if (!google.passwordLoginAllowed()) {
    const attemptedEmail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase().slice(0, 254) : undefined;
    LoginHistory.create({ email: attemptedEmail, success: false, ip: req.ip, userAgent: req.headers['user-agent'], reason: 'password login disabled (google-only)' }).catch(() => {});
    throw Object.assign(
      new Error('Manual login ID and password sign-in is disabled. Sign in with Google using your verified work email.'),
      { status: 403, statusCode: 403, code: 'GOOGLE_ONLY', expose: true },
    );
  }
  return next();
}), validate({ body: loginSchema }), asyncHandler(async (req, res) => {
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

  /* A session of its own for this device: signing in here no longer signs the person out elsewhere. */
  const { accessToken, refreshToken } = await sessions.openSession(user, req);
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
  /* This device's session only. A deactivated account, or one whose password changed after the
     token was issued, cannot renew; a token from a closed session cannot either. */
  const pair = await sessions.rotateSession(refreshToken, req, { issuedBeforePasswordChange });
  ok(res, { accessToken: pair.accessToken, refreshToken: pair.refreshToken });
}));

router.post('/logout', authenticate, asyncHandler(async (req, res) => {
  await sessions.closeSession(req.user._id, req.sessionId);
  await recordAudit({ action: 'LOGOUT', module: 'admin', entityType: 'User', entityId: req.user._id, actor: req.user, ip: req.ip });
  ok(res, { signedOut: true });
}));

router.get('/me', authenticate, asyncHandler(async (req, res) => ok(res, publicUser(req.user))));

router.get('/whatsapp-alerts', authenticate, asyncHandler(async (req,res) => {
  ok(res, await preference(req.user));
}));
router.put('/whatsapp-alerts', authenticate, asyncHandler(async (req,res) => {
  if (typeof req.body?.enabled !== 'boolean') throw badRequest('Choose whether to receive critical alerts.');
  const settings = await preference(req.user, req.body.enabled, req.body.ending);
  await recordAudit({action:'UPDATE', module:'admin', entityType:'User', entityId:req.user._id,
    actor:req.user, message:settings.enabled ? 'Opted into critical WhatsApp alerts' : 'Disabled WhatsApp alerts'});
  ok(res,settings);
}));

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
  await user.save();
  await sessions.closeAllSessions(user._id);
  const { accessToken, refreshToken } = await sessions.openSession(user, req);
  await recordAudit({ action: 'UPDATE', module: 'admin', entityType: 'User', entityId: user._id, actor: req.user, message: 'Password changed' });
  ok(res, { changed: true, accessToken, refreshToken });
}));

router.get('/roles', authenticate, asyncHandler(async (req, res) => ok(res, await Role.find({ isActive: true }).lean())));

export default router;
