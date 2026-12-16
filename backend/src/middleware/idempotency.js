import crypto from 'node:crypto';

/**
 * In-memory idempotency for posting endpoints that clients may retry.
 * Swap the Map for Redis before running more than one server process.
 *
 * A repeat of a request that already answered gets the same answer back. A
 * repeat that arrives while the first is still running (a double-sent post,
 * a client retry on a slow connection) waits for the first to finish and then
 * gets its answer — before, it slipped past because nothing was stored yet
 * and ran a second time.
 */
const store = new Map();
const inflight = new Map();
const TTL_MS = 10 * 60 * 1000;

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of store) if (now - v.at > TTL_MS) store.delete(k);
}, 60_000).unref?.();

export function idempotent(req, res, next) {
  const key = req.headers['idempotency-key'];
  if (!key) return next();
  const scope = crypto.createHash('sha256').update(`${req.user?._id || 'anon'}|${req.method}|${req.originalUrl}|${String(req.headers['x-plant'] || '')}|${key}`).digest('hex');
  const replay = (hit) => {
    res.setHeader('Idempotent-Replay', 'true');
    return res.status(hit.status).json(hit.body);
  };
  const hit = store.get(scope);
  if (hit) return replay(hit);

  const running = inflight.get(scope);
  if (running) {
    /* The first one answered successfully → same answer; it failed → this one runs on its own. */
    running.then(() => {
      const done = store.get(scope);
      if (done) replay(done);
      else next();
    });
    return undefined;
  }

  let finished;
  inflight.set(scope, new Promise((resolve) => { finished = resolve; }));
  const settle = () => {
    if (inflight.has(scope)) { inflight.delete(scope); finished(); }
  };
  res.on('finish', settle);
  res.on('close', settle);

  req.idempotencyKey = String(key);
  const json = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode < 400) store.set(scope, { status: res.statusCode, body, at: Date.now() });
    return json(body);
  };
  next();
}
