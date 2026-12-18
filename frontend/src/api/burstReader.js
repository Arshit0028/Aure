// Never retain a response. A slow request stops accepting followers after 100 ms.
export function createBurstReader(now = Date.now) {
  const pending = new Map();
  return {
    clear: () => pending.clear(),
    read(key, load) {
      const hit = pending.get(key);
      if (hit && now() - hit.at < 100) return hit.promise.then(value => structuredClone(value));
      if (pending.size >= 128) return load();
      const entry = { at: now() };
      entry.promise = load().finally(() => {
        if (pending.get(key) === entry) pending.delete(key);
      });
      pending.set(key, entry);
      return entry.promise;
    }
  };
}
