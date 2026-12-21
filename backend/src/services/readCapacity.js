// Admission control for authenticated API reads on this process. Queues hold
// waiters, never business data. Resolve a promise so execution resumes in
// the caller's own plant, permissions and performance context.
export function createLane({ limit, maxQueued = limit * 4, waitMs = 2500 }) {
  const queues = new Map();
  let active = 0;
  let queued = 0;
  let stats;
  function reset() {
    stats = { admitted: 0, waited: 0, refused: 0, expired: 0, cancelled: 0, maxWaitMs: 0, peak: active };
  }
  reset();

  function start(res) {
    active++;
    stats.admitted++;
    stats.peak = Math.max(stats.peak, active);
    function release() {
      res.off('finish', release);
      res.off('close', release);
      active--;
      // FIFO per account. Return that queue to the tail after one turn.
      while (active < limit && queues.size) {
        const [key, queue] = queues.entries().next().value;
        queues.delete(key);
        const resume = queue.shift();
        if (queue.length) queues.set(key, queue);
        resume();
      }
    }
    res.once('finish', release);
    res.once('close', release);
    return 'admitted';
  }

  function enter(key, res) {
    if (res.destroyed || res.writableEnded) return 'cancelled';
    if (active < limit) return start(res);
    const queue = queues.get(key) || [];
    // Even a single user with many tabs must leave queue space for others.
    if (queued >= maxQueued || queue.length >= Math.ceil(maxQueued / 2)) {
      stats.refused++;
      return 'busy';
    }
    const since = performance.now();
    queued++;
    return new Promise(resolve => {
      function cancel() { settle('cancelled'); }
      function resume() { settle(res.destroyed || res.writableEnded ? 'cancelled' : 'admitted'); }
      function settle(state) {
        clearTimeout(timer);
        res.off('close', cancel);
        queued--;
        const index = queue.indexOf(resume);
        if (index !== -1) queue.splice(index, 1);
        if (!queue.length) queues.delete(key);
        const elapsed = performance.now() - since;
        stats.maxWaitMs = Math.max(stats.maxWaitMs, Math.round(elapsed));
        // An event loop stall can delay the expiration timer.
        if (state === 'admitted' && elapsed >= waitMs) state = 'expired';
        if (state === 'admitted') {
          stats.waited++;
          resolve(start(res));
        } else {
          stats[state]++;
          resolve(state === 'expired' ? 'busy' : state);
        }
      }
      const timer = setTimeout(() => settle('expired'), waitMs);
      res.once('close', cancel);
      queue.push(resume);
      queues.set(key, queue);
    });
  }
  return { enter, reset, snapshot: () => ({ limit, maxQueued, waitMs, active, queued, ...stats }) };
}

function setting(value, fallback, max) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n <= max ? n : fallback;
}
const waitMs = setting(process.env.API_READ_WAIT_MS, 2500, 10000);
const lanes = {
  interactive: createLane({ limit: setting(process.env.API_READ_LIMIT, 32, 256), waitMs }),
  reports: createLane({ limit: setting(process.env.API_REPORT_LIMIT, 4, 32), waitMs }),
  documents: createLane({ limit: setting(process.env.API_DOCUMENT_LIMIT, 3, 16), waitMs }),
};
const enabled = process.env.API_READ_BALANCING !== 'off';
const admitted = Symbol('readAdmitted');

export function readLane(req) {
  if (req.method !== 'GET') return null;
  const path = (req.originalUrl || '').split('?')[0].toLowerCase();
  if (!path.startsWith('/api/') || /^\/api\/(auth|meta|admin\/performance|plant-access|biometric)(\/|$)/.test(path)) return null;
  if (/\/(pdf|print|download|export|xlsx|csv)(\/|$)|\.(pdf|xlsx|csv)$/.test(path)) return 'documents';
  if (/\/(reports?|profit|analytics|dashboard|mrp)(\/|$)/.test(path)) return 'reports';
  return 'interactive';
}

export async function admitRead(req, res, userId) {
  if (!enabled || req[admitted]) return true;
  const lane = readLane(req);
  if (!lane) return true;
  const since = performance.now();
  const result = await lanes[lane].enter(String(userId), res);
  if (req.perf) req.perf.queueMs = performance.now() - since;
  if (res.destroyed || res.writableEnded || result === 'cancelled') return false;
  if (result === 'busy') {
    res.set('Retry-After', '1').status(503).json({
      data: null, meta: null, error: { code: 'READ_CAPACITY', message: 'The server is busy. Please retry shortly.' },
    });
    return false;
  }
  req[admitted] = true;
  return true;
}

export function capacitySnapshot() {
  return { enabled, lanes: Object.entries(lanes).map(([name, lane]) => ({ name, ...lane.snapshot() })) };
}
export function resetCapacity() {
  for (const lane of Object.values(lanes)) lane.reset();
}
