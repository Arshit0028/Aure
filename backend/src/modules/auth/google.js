import { Router } from 'express';
import { User, LoginHistory, GoogleAccount, OAuthState, OAuthTicket } from '../../models/index.js';
import { authenticate, loadUserWithPermissions } from '../../middleware/auth.js';
import { authIpLimiter } from '../../middleware/rateLimit.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { unauthorized, badRequest } from '../../utils/errors.js';
import { recordAudit } from '../../services/audit.js';
import { env as appEnv } from '../../config/env.js';
import sessions from '../../services/authSessions.js';
import google from '../../services/google/oauth.js';
import { forgetToken, disconnectGmail } from '../../services/google/gmail.js';
import { VERIFY_PROJECTION, isAdminVerified, lower } from '../../services/mail/verified.js';
import { noteGoogleRequest } from '../../services/mail/mailCentre.js';

/**
 * Sign in with Google (work account) and connect Gmail for sending — /api/auth/google  (round 119)
 *
 *   GET  /config       public: is Google sign-in on, for which domains
 *   POST /start        public: { client, origin } → { url } to send the browser to Google
 *   GET  /callback     Google sends the browser here; on success it goes on to
 *                      <origin>/auth/google/done#ticket=… (sign-in) or back to the page (connect)
 *   POST /finish       public: { ticket, client } → the same session a password sign-in gives
 *   GET  /status       signed in: my Google connection
 *   POST /connect      signed in: { origin, return } → { url } to allow sending from my Gmail
 *   POST /disconnect   signed in: stop sending from my Gmail (revoked at Google)
 *
 * The browser keeps a random value for the sign-in (`client`); only its hash is stored with the
 * request, and the ticket Google's answer produces is only exchanged by the browser holding that
 * value — a sign-in link cannot be used to put someone into another person's account. The ticket
 * is single use and lives two minutes. Only an existing, active ERP login whose e-mail is exactly
 * the Google address may sign in; nobody gets an account by signing in.
 *
 * Round 121: and only when an administrator has verified that address (Setup › Mail › Google
 * addresses). Until then sign-in and connecting Gmail are refused with NOT_APPROVED, and the
 * attempt is noted so the administrator sees who is waiting. Google saying the address is real
 * does not verify it.
 */

const router = Router();
const cfg = () => google.config();
const origins = () => String(appEnv.clientOrigin || '').split(',').map((o) => o.trim().replace(/\/$/, '')).filter(Boolean);
const pickOrigin = (asked) => {
  const list = origins();
  const o = String(asked || '').trim().replace(/\/$/, '');
  return list.includes(o) ? o : null;
};
/* Where Google returns to: GOOGLE_REDIRECT_URI, else this server's direct address, else the web
   app's own /api (which forwards here). It must be listed exactly in the Google OAuth client. */
const redirectUri = (c) => c.redirectUri || `${origins()[0]}/api/auth/google/callback`;
const safePath = (p) => (typeof p === 'string' && /^\/(?!\/)[^\s\\]*$/.test(p) && p.length < 300 ? p : '/');
const clientOk = (c) => typeof c === 'string' && /^[A-Za-z0-9_-]{32,200}$/.test(c);
const decided = (req, rule) => { req.authz = { decided: true, rule }; };
const fragment = (o) => `#${new URLSearchParams(o)}`;

function requireEnabled() {
  const c = cfg();
  if (!c.enabled) throw Object.assign(new Error('Google sign-in is not set up on this server.'), { status: 503, code: 'GOOGLE_OFF', expose: true });
  return { ...c, redirectUri: redirectUri(c) };
}

router.get('/config', (req, res) => {
  const c = cfg();
  ok(res, {
    enabled: c.enabled,
    domains: c.enabled ? c.domains : [],
    gmailSend: c.enabled && c.gmailSend,
    passwordLogin: c.passwordLogin,
    googleOnly: c.googleOnly,
  });
});

async function begin({ mode, origin, returnTo, clientHash, user, loginHint }) {
  const c = requireEnabled();
  const state = google.randomToken(32);
  const { verifier, challenge } = google.pkce();
  await OAuthState.create({ state, mode, codeVerifier: verifier, clientHash, origin, returnTo, user });
  return google.authorizationUrl(c, { state, challenge, mode, loginHint });
}

router.post('/start', authIpLimiter, asyncHandler(async (req, res) => {
  decided(req, 'google-sign-in-start');
  const { client, origin, hint } = req.body || {};
  if (!clientOk(client)) throw badRequest('Start the Google sign-in again from the sign-in page.');
  const o = pickOrigin(origin || req.headers.origin);
  if (!o) throw badRequest('This web address is not one the ERP is served from.');
  const loginHint = typeof hint === 'string' && /^[^\s@]+@[^\s@]+$/.test(hint) ? hint.toLowerCase().slice(0, 254) : undefined;
  ok(res, { url: await begin({ mode: 'LOGIN', origin: o, returnTo: '/', clientHash: google.sha256(client), loginHint }) });
}));

router.post('/connect', authenticate, asyncHandler(async (req, res) => {
  decided(req, 'google-connect-own-account');
  const o = pickOrigin(req.body?.origin || req.headers.origin);
  if (!o) throw badRequest('This web address is not one the ERP is served from.');
  if (!cfg().gmailSend) throw badRequest('Sending from Gmail is switched off on this server.');
  const raw = await User.collection.findOne({ _id: req.user._id }, { projection: VERIFY_PROJECTION });
  if (!isAdminVerified(raw)) {
    throw Object.assign(new Error(`Your address (${raw?.email || req.user.email}) has not been verified by the administrator yet. Ask them to verify it in Setup › Mail, then connect Gmail.`), { status: 409, statusCode: 409, code: 'NOT_APPROVED', expose: true });
  }
  ok(res, { url: await begin({ mode: 'CONNECT', origin: o, returnTo: safePath(req.body?.return), user: req.user._id, loginHint: req.user.email }) });
}));

/* Google's answer. Always ends in a redirect to the web app, never a page of this server. */
router.get('/callback', asyncHandler(async (req, res) => {
  const { state, code, error } = req.query;
  const st = typeof state === 'string' && state ? await OAuthState.findOneAndDelete({ state }) : null;
  const origin = st?.origin || origins()[0];
  const done = (path, params) => res.redirect(303, `${origin}${path}${fragment(params)}`);
  const failTo = (reason, email) => {
    if (st?.mode === 'CONNECT') return done(st.returnTo, { google: reason });
    LoginHistory.create({ email, success: false, ip: req.ip, userAgent: req.headers['user-agent'], reason: `google: ${reason}` }).catch(() => {});
    return done('/login', { google: reason });
  };
  if (!st) return failTo('EXPIRED');
  if (error) return failTo(error === 'access_denied' ? 'DENIED' : 'FAILED');
  if (typeof code !== 'string' || !code) return failTo('FAILED');

  let c; let tok; let who;
  try {
    c = requireEnabled();
    tok = await google.exchangeCode(c, { code, verifier: st.codeVerifier });
    who = await google.verifyIdToken(c, tok.id_token);
  } catch (err) {
    req.log?.warn?.({ err: err.message, code: err.code }, 'google sign-in refused');
    return failTo(['WRONG_DOMAIN', 'NOT_VERIFIED'].includes(err.code) ? err.code : 'FAILED');
  }

  const user = await User.findOne({ email: who.email });
  if (!user) return failTo('NO_ACCOUNT', who.email);
  if (!user.isActive) return failTo('INACTIVE', who.email);
  if (st.mode === 'CONNECT' && String(st.user) !== String(user._id)) return failTo('MISMATCH', who.email);
  /* Round 121: only an address an administrator verified. */
  const raw = await User.collection.findOne({ _id: user._id }, { projection: VERIFY_PROJECTION });
  if (!isAdminVerified(raw)) {
    await noteGoogleRequest(raw, who.email).catch(() => {});
    /* Google has just granted this ERP access that it will not use: withdraw it — unless this login
       still holds an earlier Gmail connection (withdrawing the grant would end that one too). */
    const grant = tok.refresh_token || tok.access_token;
    if (grant && !(await GoogleAccount.exists({ user: user._id }))) google.revoke(c, grant).catch(() => {});
    return failTo('NOT_APPROVED', who.email);
  }

  /* The Google account belongs to this login now (a Google ID once used by another login is let go). */
  const scopes = String(tok.scope || '').split(/\s+/).filter(Boolean);
  const canSend = c.gmailSend && scopes.includes(google.GMAIL_SEND_SCOPE);
  await GoogleAccount.deleteMany({ sub: who.sub, user: { $ne: user._id } });
  const $set = { sub: who.sub, email: who.email, hd: who.hd, scopes, lastSignInAt: new Date() };
  if (canSend && tok.refresh_token) Object.assign($set, { refreshTokenEnc: google.seal(tok.refresh_token), sendReady: true, connectedAt: new Date(), lastError: null });
  const acct = await GoogleAccount.findOneAndUpdate({ user: user._id }, { $set, $setOnInsert: { user: user._id } }, { upsert: true, new: true }).select('+refreshTokenEnc');
  /* Signed in without a fresh token while one is held: still good. Told "no sending" when connecting: say so. */
  if (!acct.refreshTokenEnc && acct.sendReady) await GoogleAccount.updateOne({ _id: acct._id }, { $set: { sendReady: false } });
  forgetToken(user._id);

  if (st.mode === 'CONNECT') {
    await recordAudit({ action: 'UPDATE', module: 'admin', entityType: 'User', entityId: user._id, entityNumber: who.email, actor: user, ip: req.ip, message: canSend && acct.refreshTokenEnc ? 'Connected Gmail for sending' : 'Google connected without permission to send' }).catch(() => {});
    return done(st.returnTo, { google: canSend && acct.refreshTokenEnc ? 'CONNECTED' : 'NO_SEND' });
  }
  const ticket = google.randomToken(32);
  await OAuthTicket.create({ ticket: google.sha256(ticket), user: user._id, clientHash: st.clientHash, email: who.email });
  return done('/auth/google/done', { ticket });
}));

router.post('/finish', authIpLimiter, asyncHandler(async (req, res) => {
  decided(req, 'google-sign-in-finish');
  const { ticket, client } = req.body || {};
  if (typeof ticket !== 'string' || !clientOk(client)) throw badRequest('Sign in with Google again.');
  /* Single use whatever happens next: taken out before it is checked. */
  const t = await OAuthTicket.findOneAndDelete({ ticket: google.sha256(ticket) });
  if (!t || t.clientHash !== google.sha256(client)) {
    await LoginHistory.create({ user: t?.user, email: t?.email, success: false, ip: req.ip, userAgent: req.headers['user-agent'], reason: t ? 'google: other browser' : 'google: ticket expired' });
    throw unauthorized('This Google sign-in has expired or was started in another browser. Sign in again.');
  }
  const user = await User.findById(t.user);
  if (!user?.isActive) throw unauthorized('This login is not active. Ask your administrator.');
  /* Checked again: the administrator may have removed the verification, or changed the address, in
     the two minutes since Google answered. */
  const raw = await User.collection.findOne({ _id: user._id }, { projection: VERIFY_PROJECTION });
  if (!isAdminVerified(raw) || lower(raw.email) !== lower(t.email)) {
    await LoginHistory.create({ user: user._id, email: t.email, success: false, ip: req.ip, userAgent: req.headers['user-agent'], reason: 'google: address not verified by an administrator' });
    const msg = cfg().googleOnly
      ? 'Your Google email has not been verified by the administrator yet. Ask an administrator to verify your email in Setup › Mail, then sign in with Google again.'
      : 'Your Google address has not been verified by the administrator. Sign in with your password, or ask them to verify it.';
    throw Object.assign(new Error(msg), { status: 403, statusCode: 403, code: 'NOT_APPROVED', expose: true });
  }

  const { accessToken, refreshToken } = await sessions.openSession(user, req);
  const now = new Date();
  const $set = { lastLoginAt: now };
  /* A temporary password set by an administrator no longer has to be changed — the person signs in
     with Google, on an address the administrator verified. (Signing in never verifies anything.) */
  if (user.mustChangePassword) $set.mustChangePassword = false;
  await User.collection.updateOne({ _id: user._id }, { $set });
  await LoginHistory.create({ user: user._id, email: t.email, success: true, ip: req.ip, userAgent: req.headers['user-agent'], reason: 'google' });
  await recordAudit({ action: 'LOGIN', module: 'admin', entityType: 'User', entityId: user._id, actor: user, ip: req.ip, message: 'Signed in with Google' });

  const full = await loadUserWithPermissions(user._id);
  ok(res, { accessToken, refreshToken, user: publicUser(full) });
}));

router.get('/status', authenticate, asyncHandler(async (req, res) => {
  const c = cfg();
  const [a, raw] = await Promise.all([
    GoogleAccount.findOne({ user: req.user._id }).lean(),
    User.collection.findOne({ _id: req.user._id }, { projection: VERIFY_PROJECTION }),
  ]);
  const login = String(raw?.email || req.user.email || '').toLowerCase();
  const verified = isAdminVerified(raw);
  ok(res, {
    enabled: c.enabled, gmailSend: c.enabled && c.gmailSend, domains: c.enabled ? c.domains : [],
    loginEmail: login, domainOk: c.domains.includes(login.split('@')[1] || ''),
    verified, verifiedAt: verified ? raw.emailVerifiedAt : null, verifiedByName: verified ? (raw.emailVerifiedByName || null) : null,
    connected: Boolean(a), email: a?.email || null, sendReady: Boolean(verified && a?.sendReady && a.email === login),
    connectedAt: a?.connectedAt || null, lastSignInAt: a?.lastSignInAt || null, lastSentAt: a?.lastSentAt || null, lastError: a?.lastError || null,
  });
}));

router.post('/disconnect', authenticate, asyncHandler(async (req, res) => {
  decided(req, 'google-disconnect-own-account');
  await disconnectGmail(req.user._id);
  await recordAudit({ action: 'UPDATE', module: 'admin', entityType: 'User', entityId: req.user._id, actor: req.user, ip: req.ip, message: 'Disconnected Gmail' }).catch(() => {});
  ok(res, { disconnected: true });
}));

/* The same shape as /api/auth/login answers with. */
export const publicUser = (user) => ({
  id: user._id, name: user.name, email: user.email,
  roles: (user.roles || []).map((r) => ({ id: r._id, code: r.code, name: r.name })),
  roleCodes: user.roleCodes, permissions: user.permissions,
  extraPermissions: user.extraPermissions || [],
  deniedPermissions: user.deniedPermissions || [],
  department: user.department, mustChangePassword: user.mustChangePassword,
  avatarUrl: user.avatarUrl || null,
});

export default router;
