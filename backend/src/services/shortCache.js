/**
 * A few seconds of memory for figures many people ask for at once (dashboard
 * tiles). One computation serves every request with the same key while it is
 * fresh, and requests arriving during the computation wait for it rather than
 * starting their own. Keys must carry everything that changes the answer — for
 * plant-scoped data, the plant scope.
 */
const store = new Map(); // key → { at, value }
const pending = new Map(); // key → Promise

/**
 * `staleMs` — answer from the last computation while a new one runs behind it.
 *
 * For a figure that costs a second or more to work out, waiting for it is worse than reading it a
 * minute late: the live material check behind "short of material" reads the bill of materials and
 * the free stock of every open work order, and the first dashboard of the morning sat on it.
 * With a stale window, the first caller after the figure goes stale is answered from the last one
 * and the refresh happens behind them, so the next caller has a new figure and nobody waits twice.
 * Past the stale window the value is too old to stand for "now", and the caller waits for a fresh
 * one. Without `staleMs` this behaves exactly as before: stale means recompute and wait.
 */
export async function remember(key, ttlMs, compute, { staleMs = 0, cacheable = () => true } = {}) {
  const hit = store.get(key);
  const age = hit ? Date.now() - hit.at : Infinity;
  if (hit && age < ttlMs) return hit.value;

  const start = () => {
    if (pending.has(key)) return pending.get(key);
    const p = Promise.resolve()
      .then(compute)
      .then((value) => {
        // A refresh may have invalidated this computation while the database was busy.
        if (pending.get(key) !== p || !cacheable(value)) return value;
        if (store.size >= 2000 && !store.has(key)) store.delete(store.keys().next().value);
        store.set(key, { at: Date.now(), value });
        return value;
      })
      .finally(() => { if (pending.get(key) === p) pending.delete(key); });
    pending.set(key, p);
    return p;
  };

  if (hit && staleMs > 0 && age < ttlMs + staleMs) {
    /* Refresh behind the answer. A failure must not reject here and must not go unhandled: the
       caller already has a usable figure, and the next one will try again. */
    start().catch(() => {});
    return hit.value;
  }
  return start();
}

export function forget(prefix = '') {
  for (const k of pending.keys()) if (k.startsWith(prefix)) pending.delete(k);
  for (const k of store.keys()) if (k.startsWith(prefix)) store.delete(k);
}
