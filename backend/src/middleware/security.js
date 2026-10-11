import rateLimit from "express-rate-limit";
import { logger } from "../config/logger.js";

/**
 * HTTP-layer hardening, in one place so app.js reads as an ordered list.
 *
 * None of this replaces authorisation — `guard()` / `requirePermission` on each
 * route and the coverage sentinel still decide who may do what. This layer
 * decides what a request is even allowed to look like before any of that runs.
 */

const envelope = (code, message) => ({ data: null, meta: null, error: { code, message } });

/* -------------------------------------------------------------------------- *
 * CORS origin policy
 *
 * An explicit allow-list, compared exactly. Requests with no Origin header
 * (curl, server-to-server, same-origin through the Vite proxy) are not CORS
 * requests and are let through; the browser is the only client CORS protects.
 * A refused origin is logged once per origin, because "CORS error" in a
 * browser console with nothing on the server is the hardest outage to explain.
 * -------------------------------------------------------------------------- */
export function corsOriginPolicy(allowList) {
  const allowed = new Set(allowList.map((o) => o.trim().replace(/\/$/, "")).filter(Boolean));
  const warned = new Set();
  return (origin, callback) => {
    if (!origin || allowed.has(origin)) return callback(null, true);
    if (!warned.has(origin)) {
      warned.add(origin);
      logger.warn({ origin, allowed: [...allowed] }, "CORS: origin refused — add it to CLIENT_ORIGIN if it is legitimate");
    }
    return callback(null, false);
  };
}

/* -------------------------------------------------------------------------- *
 * Body and parameter sanitising
 *
 * Strips keys that can only be an attack when they arrive from a client:
 *
 *   $-prefixed keys   { "password": { "$ne": null } } turns an equality check
 *                     into "anything" — the classic NoSQL login bypass.
 *   __proto__ etc.    prototype pollution through a merged request body.
 *
 * Applied to body and params. Query strings get the prototype strip only by
 * default: list screens may pass operator filters through the query parser,
 * and silently breaking a filter is worse than the risk it closes there. Set
 * SANITIZE_QUERY_OPERATORS=true once you have confirmed no screen relies on it.
 *
 * Every strip is logged with the request id, so a screen that stops working
 * points straight at the key that was removed.
 * -------------------------------------------------------------------------- */
const POLLUTION = new Set(["__proto__", "constructor", "prototype"]);

function scrub(value, { operators }, removed, path = "") {
  if (Array.isArray(value)) {
    value.forEach((v, i) => scrub(v, { operators }, removed, `${path}[${i}]`));
    return value;
  }
  if (!value || typeof value !== "object" || Buffer.isBuffer(value) || value instanceof Date) return value;
  for (const key of Object.keys(value)) {
    if (POLLUTION.has(key) || (operators && key.startsWith("$"))) {
      removed.push(path ? `${path}.${key}` : key);
      delete value[key];
      continue;
    }
    scrub(value[key], { operators }, removed, path ? `${path}.${key}` : key);
  }
  return value;
}

export function sanitizeRequest({ queryOperators = process.env.SANITIZE_QUERY_OPERATORS === "true" } = {}) {
  return (req, res, next) => {
    const removed = [];
    if (req.body) scrub(req.body, { operators: true }, removed, "body");
    if (req.params) scrub(req.params, { operators: true }, removed, "params");
    if (req.query) scrub(req.query, { operators: queryOperators }, removed, "query");
    if (removed.length) {
      logger.warn({ reqId: req.id, method: req.method, url: req.originalUrl, removed }, "request keys stripped by sanitizer");
    }
    next();
  };
}

/* -------------------------------------------------------------------------- *
 * Content-type guard for writes
 *
 * A cross-site <form> can POST text/plain or urlencoded bodies with the user's
 * cookies attached and no CORS preflight. Requiring JSON or multipart on every
 * write with a body closes that route to CSRF. Bodyless writes (a DELETE, a
 * POST with nothing to send) have no content type and pass.
 * -------------------------------------------------------------------------- */
const WRITE = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function requireSafeContentType({ allowUrlencodedPaths = [] } = {}) {
  return (req, res, next) => {
    if (!WRITE.has(req.method)) return next();
    const length = Number(req.headers["content-length"] || 0);
    const chunked = /chunked/i.test(req.headers["transfer-encoding"] || "");
    if (!length && !chunked) return next();
    if (req.is(["application/json", "application/*+json", "multipart/form-data"])) return next();
    if (req.is("application/x-www-form-urlencoded") && allowUrlencodedPaths.some((p) => req.path.startsWith(p))) return next();
    return res
      .status(415)
      .json(envelope("UNSUPPORTED_MEDIA_TYPE", "Send JSON (application/json) or a file upload (multipart/form-data)."));
  };
}

/* -------------------------------------------------------------------------- *
 * API responses are never cached by browsers or proxies
 *
 * Stock balances, salaries, customer ledgers. A shared machine on the shop
 * floor should not be able to show the next person yesterday's response from
 * the back button. Routes that serve public assets override this themselves.
 * -------------------------------------------------------------------------- */
export function noStore(req, res, next) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
  next();
}

/* -------------------------------------------------------------------------- *
 * Rate limits on top of the general apiLimiter
 * -------------------------------------------------------------------------- */

/* Sign-in and password flows: slow enough to make guessing pointless, loose
   enough that a plant with one shared NAT IP does not lock out a shift change. */
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.AUTH_RATE_LIMIT || 20),
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true, // only failures count toward the limit
  handler: (req, res) =>
    res.status(429).json(envelope("TOO_MANY_ATTEMPTS", "Too many sign-in attempts. Wait 15 minutes and try again.")),
});

/* Writes per client IP. Catches a runaway script or a double-submitting
   screen long before it fills the audit log. Keyed by IP (the library's
   IPv6-safe default) because this runs before per-route authentication. */
export const writeLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.WRITE_RATE_LIMIT || 240),
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => !WRITE.has(req.method),
  handler: (req, res) =>
    res.status(429).json(envelope("TOO_MANY_REQUESTS", "Too many changes in a short time. Wait a minute and try again.")),
});

export default { corsOriginPolicy, sanitizeRequest, requireSafeContentType, noStore, authLimiter, writeLimiter };
