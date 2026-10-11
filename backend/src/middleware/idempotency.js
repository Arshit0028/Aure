import crypto from 'node:crypto';

/**
 * In-memory idempotency for posting endpoints that clients may retry.
 * Swap the Map for Redis before running more than one server process.
 */
const store = new Map();
const TTL_MS = 10 * 60 * 1000;

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of store) if (now - v.at > TTL_MS) store.delete(k);
}, 60_000).unref?.();

export function idempotent(req, res, next) {
  const key = req.headers['idempotency-key'];
  if (!key) return next();
  const scope = crypto.createHash('sha256').update(`${req.user?._id || 'anon'}|${req.method}|${req.originalUrl}|${key}`).digest('hex');
  const hit = store.get(scope);
  if (hit) {
    res.setHeader('Idempotent-Replay', 'true');
    return res.status(hit.status).json(hit.body);
  }
  req.idempotencyKey = String(key);
  const json = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode < 400) store.set(scope, { status: res.statusCode, body, at: Date.now() });
    return json(body);
  };
  next();
}
