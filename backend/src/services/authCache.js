/**
 * The signed-in person, with roles and resolved permissions, kept for a few
 * seconds (AUTH_CACHE_SECONDS, default 15; 0 turns it off).
 *
 * Every API request used to re-read the user, their roles and department from
 * the database — about 2 ms and three round trips each, on every one of the
 * dozen calls a screen makes. Under a plant-wide load that was the largest
 * single cost per request.
 *
 * Correctness: any change to a user or a role through the models clears the
 * cache at once (models/admin.js), and the two direct collection writes that
 * matter — access changes from HR and password resets — clear it themselves. A
 * change made outside this server (a script, another instance) is seen within
 * the TTL at the latest.
 */
const users = new Map(); // id → { at, gen, ugen, user }
const pending = new Map(); // id → Promise, so a screen's burst of calls loads the person once
let generation = 0; // bumped when everyone must be re-read (a role changed)
const userGen = new Map(); // id → bumped when that one person changed

const ttlMs = () => Math.max(0, Number(process.env.AUTH_CACHE_SECONDS ?? 15)) * 1000;

export async function cachedUser(id, load) {
  const key = String(id);
  const ttl = ttlMs();
  if (!ttl) return load(key);
  const hit = users.get(key);
  if (hit && hit.gen === generation && hit.ugen === (userGen.get(key) || 0) && Date.now() - hit.at < ttl) return hit.user;
  if (pending.has(key)) return pending.get(key);
  const gen = generation;
  const ugen = userGen.get(key) || 0;
  const p = load(key)
    .then((user) => {
      /* Stored only if nothing changed while it loaded. */
      if (user && gen === generation && ugen === (userGen.get(key) || 0)) {
        if (users.size > 5000) users.clear();
        users.set(key, { at: Date.now(), gen, ugen, user });
      }
      if(gen!==generation || ugen!==(userGen.get(key)||0)) return cachedUser(key,load);
      return user;
    })
    .finally(() => {if(pending.get(key)===p) pending.delete(key);});
  pending.set(key, p);
  return p;
}

/** A role changed (or an unknown set of users): every cached person is re-read on their next request. */
export function forgetUsers() {
  generation += 1;
  users.clear();
  pending.clear();
}

/** One person changed: only they are re-read. */
export function forgetUser(id) {
  const key = String(id);
  userGen.set(key, (userGen.get(key) || 0) + 1);
  users.delete(key);
  pending.delete(key);
}
