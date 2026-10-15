import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import { env } from '../config/env.js';

/*
 * Who a request counts against.
 *
 * A factory reaches the ERP through one or two public IP addresses (the office
 * and plant networks), so a budget per IP is a budget for the whole plant: a few
 * dozen people opening screens at shift start would exhaust it and everyone
 * would see "Too many requests". A request carrying a valid access token counts
 * against that person; anything else (sign-in, public links) against its address.
 */
export function clientKey(req) {
  if (req.rateKey) return req.rateKey;
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  let key = null;
  if (token) {
    try {
      const p = jwt.verify(token, env.jwt.accessSecret);
      if (p?.sub && p.typ === 'access') key = `u:${p.sub}`;
      /* authenticate() reuses this instead of verifying the same token a second time. */
      req.verifiedToken = { token, payload: p };
    } catch { /* an invalid or expired token counts against its address */ }
  }
  req.rateKey = key || `ip:${req.ip}`;
  return req.rateKey;
}
const isPerson = (req) => clientKey(req).startsWith('u:');
const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);

const body = (code, message) => ({ data: null, meta: null, error: { code, message } });

/* Requests per minute: per person, and a much larger budget per address for what is not signed in. */
export const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: (req) => (isPerson(req) ? num(process.env.API_RATE_LIMIT_USER, 600) : num(process.env.API_RATE_LIMIT_IP, 3000)),
  keyGenerator: clientKey,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: body('RATE_LIMIT', 'Too many requests — slow down and retry shortly'),
});

/*
 * Failed sign-ins, per account from an address: someone guessing one person's
 * password is stopped, and a colleague's typos on the same network do not lock
 * out the rest of the plant. A ceiling per address stops one machine trying
 * many accounts.
 */
const loginOf = (req) => String(req.body?.email || req.body?.username || req.body?.loginId || '').trim().toLowerCase().slice(0, 120);
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: () => num(process.env.AUTH_RATE_LIMIT, 20),
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `login:${req.ip}:${loginOf(req) || clientKey(req)}`,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: body('RATE_LIMIT', 'Too many sign-in attempts for this account. Try again in 15 minutes.'),
});
export const authIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: () => num(process.env.AUTH_RATE_LIMIT_IP, 300),
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `login-ip:${req.ip}`,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: body('RATE_LIMIT', 'Too many failed sign-ins from this network. Try again in 15 minutes.'),
});

export const aiLimiter = rateLimit({ windowMs: 60 * 1000, limit: 20, keyGenerator: clientKey });
