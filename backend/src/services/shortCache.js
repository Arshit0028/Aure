/**
 * A few seconds of memory for figures many people ask for at once (dashboard
 * tiles). One computation serves every request with the same key while it is
 * fresh, and requests arriving during the computation wait for it rather than
 * starting their own. Keys must carry everything that changes the answer — for
 * plant-scoped data, the plant scope.
 */
const store = new Map(); // key → { at, value }
const pending = new Map(); // key → Promise

export async function remember(key, ttlMs, compute) {
  const hit = store.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  if (pending.has(key)) return pending.get(key);
  const p = Promise.resolve()
    .then(compute)
    .then((value) => {
      if (store.size > 2000) store.clear();
      store.set(key, { at: Date.now(), value });
      return value;
    })
    .finally(() => pending.delete(key));
  pending.set(key, p);
  return p;
}

export function forget(prefix = '') {
  for (const k of store.keys()) if (k.startsWith(prefix)) store.delete(k);
}
