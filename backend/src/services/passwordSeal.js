import crypto from 'node:crypto';
import { derivedSecret } from '../config/env.js';

/**
 * Sealed passwords: a password typed in the browser never travels as itself.
 *
 * The browser asks for a seal (GET /api/auth/seal: the server's public key and a one-time
 * challenge), encrypts { challenge, fields } to that key — ECDH P-256 with a fresh key of its own,
 * HKDF-SHA256, AES-256-GCM, bound to what the seal is for (login, change-password, a user's
 * starting password) — and sends only that. DevTools, a proxy log or a browser extension reading
 * the request sees an opaque string that is useless two minutes later and cannot be sent twice.
 *
 * Passwords are still stored the way they always were: an argon2 hash, nothing else. Nothing is
 * kept in the browser (the session holds tokens, never the password).
 *
 * The key is derived from PASSWORD_SEAL_SECRET, or from JWT_ACCESS_SECRET when that is unset, so
 * every API instance answers the same seal. A changed secret only means an open sign-in page
 * fetches a new seal. PASSWORD_PLAIN_TRANSPORT=off refuses passwords sent unsealed (API scripts and
 * the previous frontend still send them that way, so it is on by default).
 */
const V = 'v1';
const INFO = 'aure-erp password seal v1';
const TTL_MS = 2 * 60 * 1000;
const N = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551'); // P-256 order
export const PURPOSES = ['login', 'change-password', 'user-password'];

const err = (status, message, code) => Object.assign(new Error(message), { status, statusCode: status, expose: true, code });
const b64 = (buf) => Buffer.from(buf).toString('base64url');
const unb64 = (s) => Buffer.from(String(s || ''), 'base64url');

let cache = { secret: null };
function keys() {
  const secret = derivedSecret('password-seal', process.env.PASSWORD_SEAL_SECRET);
  if (cache.secret === secret) return cache;
  const okm = Buffer.from(crypto.hkdfSync('sha256', secret, 'aure-erp', 'password seal keys v1', 64));
  const d = (BigInt(`0x${okm.subarray(0, 32).toString('hex')}`) % (N - 1n)) + 1n;
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(Buffer.from(d.toString(16).padStart(64, '0'), 'hex'));
  const publicKey = ecdh.getPublicKey(); // 65 bytes, uncompressed
  cache = { secret, ecdh, publicKey, kid: crypto.createHash('sha256').update(publicKey).digest('base64url').slice(0, 12), mac: okm.subarray(32) };
  return cache;
}

export const plainAllowed = (env = process.env) => String(env.PASSWORD_PLAIN_TRANSPORT || 'on').toLowerCase() !== 'off';

/** What the browser needs to seal one submission. */
export function issueSeal() {
  const k = keys();
  const body = `${Date.now() + TTL_MS}.${b64(crypto.randomBytes(16))}`;
  const challenge = `${body}.${b64(crypto.createHmac('sha256', k.mac).update(body).digest())}`;
  return { alg: 'ECDH-P256+HKDF-SHA256+A256GCM', version: V, kid: k.kid, publicKey: b64(k.publicKey), challenge, expiresIn: TTL_MS / 1000, plainAllowed: plainAllowed() };
}

/* A challenge opens once. Kept in memory for its two minutes; a second API instance would accept a
   replay inside that window — which needs the HTTPS body in the first place. */
const used = new Map();
function spend(challenge) {
  const now = Date.now();
  if (used.size > 5000) for (const [c, exp] of used) if (exp < now) used.delete(c);
  if (used.has(challenge)) throw err(400, 'That sign-in was already used — try again.', 'SEAL_REUSED');
  used.set(challenge, now + TTL_MS);
}

function checkChallenge(challenge, k) {
  const [exp, nonce, mac, extra] = String(challenge || '').split('.');
  if (!exp || !nonce || !mac || extra !== undefined) throw err(400, 'This form is out of date — reload the page and try again.', 'SEAL_INVALID');
  const want = crypto.createHmac('sha256', k.mac).update(`${exp}.${nonce}`).digest();
  const got = unb64(mac);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) throw err(400, 'This form is out of date — reload the page and try again.', 'SEAL_INVALID');
  if (!(Number(exp) > Date.now())) throw err(400, 'The form waited too long — try again.', 'SEAL_EXPIRED');
}

/**
 * Opens a sealed submission for `purpose`. Returns its fields ({ password } / { currentPassword,
 * newPassword }). Throws a 400 with a plain message for anything that is not a fresh, genuine seal.
 */
export function openSeal(sealed, purpose) {
  if (!PURPOSES.includes(purpose)) throw err(500, 'Unknown seal purpose.', 'SEAL_PURPOSE');
  const k = keys();
  const parts = String(sealed || '').split('.');
  if (parts.length !== 5 || parts[0] !== V) throw err(400, 'This form is out of date — reload the page and try again.', 'SEAL_INVALID');
  if (parts[1] !== k.kid) throw err(400, 'This form is out of date — reload the page and try again.', 'SEAL_KEY_CHANGED');
  const eph = unb64(parts[2]);
  const iv = unb64(parts[3]);
  const ct = unb64(parts[4]);
  if (eph.length !== 65 || eph[0] !== 4 || iv.length !== 12 || ct.length < 17 || ct.length > 4096) throw err(400, 'This form is out of date — reload the page and try again.', 'SEAL_INVALID');
  let opened;
  try {
    const z = k.ecdh.computeSecret(eph);
    const key = Buffer.from(crypto.hkdfSync('sha256', z, eph, INFO, 32));
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(`${INFO}|${purpose}`));
    decipher.setAuthTag(ct.subarray(ct.length - 16));
    opened = JSON.parse(Buffer.concat([decipher.update(ct.subarray(0, ct.length - 16)), decipher.final()]).toString('utf8'));
  } catch {
    throw err(400, 'This form is out of date — reload the page and try again.', 'SEAL_INVALID');
  }
  checkChallenge(opened?.c, k);
  spend(opened.c);
  const fields = {};
  for (const [name, value] of Object.entries(opened?.f || {})) {
    if (typeof value === 'string' && value.length <= 256) fields[name] = value;
  }
  return fields;
}

/**
 * Express middleware for a route that takes passwords. A body with `sealed` is opened and its
 * fields put where the route already reads them; a body sending them unsealed passes while
 * PASSWORD_PLAIN_TRANSPORT is on and is refused when it is off.
 */
export function sealedSecrets({ purpose, fields }) {
  return (req, res, next) => {
    if (!['POST', 'PUT', 'PATCH'].includes(req.method) || !req.body || typeof req.body !== 'object') return next();
    const body = req.body;
    const fail = (e) => res.status(e.status || 400).json({ data: null, meta: null, error: { message: e.message, code: e.code || 'SEAL_INVALID' } });
    if (body.sealed != null) {
      try {
        const opened = openSeal(body.sealed, purpose);
        delete body.sealed;
        for (const f of fields) if (opened[f] != null) body[f] = opened[f];
      } catch (e) { return fail(e); }
      return next();
    }
    if (!plainAllowed() && fields.some((f) => body[f] != null && body[f] !== '')) {
      return fail(err(400, 'This page is out of date — reload it and try again.', 'SEAL_REQUIRED'));
    }
    return next();
  };
}

export default { issueSeal, openSeal, sealedSecrets, plainAllowed, PURPOSES };
