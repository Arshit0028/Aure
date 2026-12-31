import crypto from 'node:crypto';
import { derivedSecret } from '../../config/env.js';
import { directAddress } from '../directAddress.js';

/**
 * Google Workspace sign-in (round 119) — OAuth 2.0 authorization code flow with PKCE, from the server.
 *
 *   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET   the OAuth client (Google Cloud › APIs & Services ›
 *                                             Credentials, type "Web application", consent screen
 *                                             "Internal" to the Workspace)
 *   GOOGLE_WORKSPACE_DOMAINS                  the work domains allowed to sign in, e.g. nemrgroup.com
 *   GOOGLE_REDIRECT_URI                       optional; default <this server>/api/auth/google/callback
 *   GOOGLE_GMAIL_SEND=off                     sign-in only: never ask to send mail as the person
 * Off unless the first three are set. The endpoints can be pointed elsewhere for testing only
 * (GOOGLE_AUTH_URL, GOOGLE_TOKEN_URL, GOOGLE_JWKS_URL, GOOGLE_REVOKE_URL, GOOGLE_GMAIL_URL) — leave
 * them unset.
 *
 * Nothing here trusts the browser: the ID token is checked against Google's published keys (issuer,
 * audience, expiry, verified address, Workspace domain), and only an existing, active ERP login with
 * exactly that address may sign in. No account is ever created by signing in.
 */

const list = (v) => String(v || '').split(/[,;\s]+/).map((s) => s.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
export const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
const ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);

export function passwordLoginAllowed(env = process.env) {
  const clientId = String(env.GOOGLE_CLIENT_ID || '').trim();
  const clientSecret = String(env.GOOGLE_CLIENT_SECRET || '').trim();
  const configured = list(env.GOOGLE_WORKSPACE_DOMAINS);
  const enabled = Boolean(clientId && clientSecret && configured.length);
  if (!enabled) return true;
  return String(env.ALLOW_PASSWORD_LOGIN || '').trim().toLowerCase() === 'true';
}

export function config(env = process.env) {
  const clientId = String(env.GOOGLE_CLIENT_ID || '').trim();
  const clientSecret = String(env.GOOGLE_CLIENT_SECRET || '').trim();
  const configured = list(env.GOOGLE_WORKSPACE_DOMAINS);
  // Do not enable a disabled Google configuration; append only the approved work domain.
  const domains = configured.length ? [...new Set([...configured,'nationalgroupinc.com'])] : [];
  const enabled = Boolean(clientId && clientSecret && domains.length);
  const passwordLogin = passwordLoginAllowed(env);
  const base = directAddress(env);
  // Endpoint overrides are for local test fixtures only, not production credential destinations.
  const allowTestEndpoints=(env.NODE_ENV || process.env.NODE_ENV)==='test';
  const endpoint=(key,official)=>allowTestEndpoints && env[key] ? env[key] : official;
  return {
    enabled,
    passwordLogin,
    googleOnly: Boolean(enabled && !passwordLogin),
    clientId, clientSecret, domains,
    gmailSend: String(env.GOOGLE_GMAIL_SEND || 'on').toLowerCase() !== 'off',
    redirectUri: String(env.GOOGLE_REDIRECT_URI || '').trim() || (base ? `${base}/api/auth/google/callback` : null),
    authUrl: endpoint('GOOGLE_AUTH_URL', 'https://accounts.google.com/o/oauth2/v2/auth'),
    tokenUrl: endpoint('GOOGLE_TOKEN_URL', 'https://oauth2.googleapis.com/token'),
    jwksUrl: endpoint('GOOGLE_JWKS_URL', 'https://www.googleapis.com/oauth2/v3/certs'),
    revokeUrl: endpoint('GOOGLE_REVOKE_URL', 'https://oauth2.googleapis.com/revoke'),
    gmailUrl: String(endpoint('GOOGLE_GMAIL_URL', 'https://gmail.googleapis.com')).replace(/\/$/, ''),
  };
}

const b64u = (buf) => Buffer.from(buf).toString('base64url');
export const randomToken = (bytes = 32) => b64u(crypto.randomBytes(bytes));
export const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export function pkce() {
  const verifier = randomToken(48);
  return { verifier, challenge: b64u(crypto.createHash('sha256').update(verifier).digest()) };
}

/** Where Google sends the person. Sign-in asks for the address (and, unless switched off, Gmail sending). */
export function authorizationUrl(cfg, { state, challenge, mode, loginHint }) {
  const scopes = ['openid', 'email', 'profile', ...(cfg.gmailSend ? [GMAIL_SEND_SCOPE] : [])];
  const p = new URLSearchParams({
    client_id: cfg.clientId, redirect_uri: cfg.redirectUri, response_type: 'code', scope: scopes.join(' '),
    state, code_challenge: challenge, code_challenge_method: 'S256', include_granted_scopes: 'true',
    access_type: cfg.gmailSend ? 'offline' : 'online',
    /* Connecting Gmail must return a refresh token, which Google gives only with consent. */
    prompt: mode === 'CONNECT' ? 'consent select_account' : 'select_account',
  });
  const hintDomain=String(loginHint||'').toLowerCase().split('@')[1];
  if(cfg.domains.includes(hintDomain))p.set('hd',hintDomain);
  else if (cfg.domains.length === 1) p.set('hd', cfg.domains[0]);
  if (loginHint) p.set('login_hint', loginHint);
  return `${cfg.authUrl}?${p}`;
}

async function postForm(url, form) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form), redirect: 'error', signal: AbortSignal.timeout(20_000) });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(body.error_description || body.error || `Google answered ${r.status}`), { status: r.status, googleError: body.error });
  return body;
}

export const exchangeCode = (cfg, { code, verifier }) => postForm(cfg.tokenUrl, {
  code, code_verifier: verifier, client_id: cfg.clientId, client_secret: cfg.clientSecret, redirect_uri: cfg.redirectUri, grant_type: 'authorization_code',
});
export const refreshAccess = (cfg, refreshToken) => postForm(cfg.tokenUrl, {
  refresh_token: refreshToken, client_id: cfg.clientId, client_secret: cfg.clientSecret, grant_type: 'refresh_token',
});
export async function revoke(cfg, token) {
  try { await fetch(cfg.revokeUrl, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token }), redirect: 'error', signal: AbortSignal.timeout(10_000) }); } catch { /* best effort */ }
}

/* Google's signing keys, kept an hour (fetched again for a key not seen yet). */
let jwks = { at: 0, keys: [] };
async function keyFor(cfg, kid) {
  const fresh = Date.now() - jwks.at < 3600e3;
  if (!fresh || !jwks.keys.some((k) => k.kid === kid)) {
    const r = await fetch(cfg.jwksUrl, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error('Google keys could not be fetched');
    jwks = { at: Date.now(), keys: (await r.json()).keys || [] };
  }
  const jwk = jwks.keys.find((k) => k.kid === kid);
  if (!jwk) throw new Error('Unknown Google signing key');
  return crypto.createPublicKey({ key: jwk, format: 'jwk' });
}

const fail = (code, message) => Object.assign(new Error(message), { code });

/** The ID token's claims once every check passes; else an error with a code the sign-in page explains. */
export async function verifyIdToken(cfg, idToken, { now = Date.now() } = {}) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw fail('BAD_TOKEN', 'Google did not return a valid sign-in');
  const [h, p, s] = parts;
  const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
  if (header.alg !== 'RS256') throw fail('BAD_TOKEN', 'Unexpected signature type');
  const key = await keyFor(cfg, header.kid);
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, Buffer.from(s, 'base64url'));
  if (!ok) throw fail('BAD_TOKEN', 'Google sign-in signature did not verify');
  const c = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  if (!ISSUERS.has(c.iss)) throw fail('BAD_TOKEN', 'Not issued by Google');
  if (c.aud !== cfg.clientId) throw fail('BAD_TOKEN', 'Issued for another application');
  if (!Number.isFinite(c.exp) || c.exp * 1000 < now - 60_000) throw fail('BAD_TOKEN', 'Google sign-in has expired');
  if (c.email_verified !== true && c.email_verified !== 'true') throw fail('NOT_VERIFIED', 'Google has not verified this address');
  const email = String(c.email || '').toLowerCase();
  const domain = email.split('@')[1] || '';
  if (!cfg.domains.includes(domain) || (c.hd && !cfg.domains.includes(String(c.hd).toLowerCase()))) throw fail('WRONG_DOMAIN', `Only ${cfg.domains.join(', ')} accounts can sign in`);
  if (!c.hd) throw fail('WRONG_DOMAIN', 'Use your work (Google Workspace) account, not a personal Gmail');
  if(domain==='nationalgroupinc.com'&&String(c.hd).toLowerCase()!==domain)throw fail('WRONG_DOMAIN','Use your verified National Workspace account.');
  return { sub: String(c.sub), email, name: c.name || null, hd: String(c.hd).toLowerCase() };
}

/* Refresh tokens at rest: AES-256-GCM, key from GOOGLE_TOKEN_KEY or derived from the server's secret. */
const key = () => crypto.createHash('sha256').update(derivedSecret('google-refresh-token', process.env.GOOGLE_TOKEN_KEY)).digest();
export function seal(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return `v1.${b64u(iv)}.${b64u(c.getAuthTag())}.${b64u(enc)}`;
}
export function unseal(sealed) {
  const [v, iv, tag, enc] = String(sealed || '').split('.');
  if (v !== 'v1') throw new Error('Unknown sealed token');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64url'));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(enc, 'base64url')), d.final()]).toString('utf8');
}

export default { config, passwordLoginAllowed, pkce, randomToken, sha256, authorizationUrl, exchangeCode, refreshAccess, revoke, verifyIdToken, seal, unseal, GMAIL_SEND_SCOPE };
