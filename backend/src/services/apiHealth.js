import mongoose from 'mongoose';

// A burst of load-balancer probes should cost at most one Mongo command.
// The driver's own timeout also bounds server selection and pool checkout.
export function createHealth(connection, { ttlMs = 1000, timeoutMS = 2000, now = Date.now } = {}) {
  let draining = false;
  let pending;
  let sample;
  let expires = 0;
  async function database() {
    if (connection.readyState !== 1) {
      expires = 0;
      return { state: 'disconnected', pingMs: null };
    }
    if (pending) return pending;
    if (sample && now() < expires) return sample;
    const start = now();
    let timer;
    const command = Promise.resolve().then(() => connection.db.admin().ping({ timeoutMS }));
    pending = Promise.race([
      command,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Ping timed out')), timeoutMS); }),
    ]).then(() => ({ state: 'connected', pingMs: Math.max(0, now() - start) }),
      () => ({ state: 'not answering', pingMs: null }))
      .then(result => {
        sample = result;
        expires = now() + ttlMs;
        return result;
      }).finally(() => { clearTimeout(timer); pending = undefined; });
    return pending;
  }
  return {
    database,
    drain() { draining = true; },
    async ready() {
      if (draining) return false;
      const result = await database();
      return !draining && connection.readyState === 1 && result.state === 'connected';
    },
  };
}
export const health = createHealth(mongoose.connection);

export function installProbes(app, monitor = health) {
  app.get('/health/live', (_req, res) => res.set('Cache-Control', 'no-store').json({ status: 'alive' }));
  app.get('/health/ready', async (_req, res) => {
    const ready = await monitor.ready();
    res.set('Cache-Control', 'no-store').status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'unavailable' });
  });
}
