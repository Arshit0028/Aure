import { createBurstReader } from "./burstReader.js";
import { api, accessToken, get, getWorkingPlant } from "./client.js";

/**
 * The reads every screen needs and nobody changes while they work.
 *
 * Opening the app fires the same seven requests every time: who am I, what may I see, which
 * plants am I in, am I in sales, have I finished onboarding, my notifications. Several of them
 * twice over, because two components each ask for themselves — the top bar and the profile card
 * both want the plant list, the session and the live channel both want the person. On a server in
 * Singapore and a desk in India that is seven round trips of ~200 ms before the first screen can
 * draw, repeated on every reload.
 *
 * None of it changes between one screen and the next. So:
 *
 *   - two callers asking at the same moment share one request (this alone removes three of the
 *     seven on a cold load, and it is always correct — it is the same answer either way);
 *   - the answer is kept for ninety seconds, in the tab, so pressing reload draws immediately
 *     instead of waiting for the network again;
 *   - anything that writes clears the lot, so a change to someone's access or plants is read
 *     afresh on the next screen rather than ninety seconds later.
 *
 * What is deliberately *not* cached: every list, document and dashboard in the ERP. Those are the
 * records people are working on and must always be read from the server. Only the fixed facts of
 * the session are held here, and only for as long as a person takes to move between screens.
 */

/* Identity: held in the tab, so a reload does not ask again. */
const SESSION_READS = new Set([
  "/auth/me",
  "/access/me",
  "/plant-access/me",
  "/sales/whoami",
  "/hr/me/onboarding",
]);

/* Held only long enough to stop two components asking at once; never across a reload. */
const BRIEF_READS = new Set(["/notifications"]);

const SESSION_TTL = 90_000;
const BRIEF_TTL = 4_000;
const STORE_KEY = "ferp.session.v1";

/**
 * Proves the stored answers belong to the person — and the plant — in force now. The plant
 * switcher reloads the page, so the plant has to be part of this: without it, switching plant
 * would redraw the new plant's screens from the old plant's access.
 */
const fingerprint = () => {
  const t = accessToken();
  return `${t ? String(t).slice(-12) : ""}|${getWorkingPlant() || ""}`;
};

const keyOf = (url, params, config) => {
  const p = params && Object.keys(params).length ? JSON.stringify(params) : "";
  /* The silent flag is part of the key: a request shared with a screen that shows its own error
     must not take away another screen's error toast. */
  const q = config?.silent ? "#silent" : "";
  return `${p ? `${url}?${p}` : url}${q}`;
};

const ttlFor = (url) =>
  SESSION_READS.has(url) ? SESSION_TTL : BRIEF_READS.has(url) ? BRIEF_TTL : 0;

/** In-flight requests, by key — shared by every caller that wants the same answer. */
const inFlight = new Map();
/** Answers, by key: { at, value, keep } */
let cache = new Map();
let generation = 0;
let activeFingerprint = fingerprint();

function persist() {
  try {
    const rows = [];
    for (const [k, v] of cache) if (v.keep) rows.push([k, v.at, v.value]);
    if (!rows.length) sessionStorage.removeItem(STORE_KEY);
    else sessionStorage.setItem(STORE_KEY, JSON.stringify({ tok: fingerprint(), rows }));
  } catch {
    /* storage blocked or full: the cache simply does not survive the reload */
  }
}

function hydrate() {
  try {
    const raw = sessionStorage.getItem(STORE_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    /* A different person is signed in now — their answers are not this person's. */
    if (!saved || saved.tok !== fingerprint()) {
      sessionStorage.removeItem(STORE_KEY);
      return;
    }
    const now = Date.now();
    for (const [k, at, value] of saved.rows || [])
      if (now - at < SESSION_TTL) cache.set(k, { at, value, keep: true });
  } catch {
    /* unreadable: start empty */
  }
}

/** Forgets everything. Called on sign-in, sign-out and after any write. */
export function invalidateSession() {
  generation += 1;
  activeFingerprint = fingerprint();
  cache = new Map();
  inFlight.clear();
  burst.clear();
  try {
    sessionStorage.removeItem(STORE_KEY);
  } catch {
    /* nothing to clear */
  }
}

/**
 * `get`, with the two savings above for the session's own reads. Anything else goes straight
 * through, except that two identical requests already in the air are shared.
 */
/* `async`, so a cached answer is a promise too: callers use `.then()` as they would on `get`. */
const burst = createBurstReader();
export function liveGet(url, params) {
  if (fingerprint() !== activeFingerprint) invalidateSession();
  // A live event must not join a page read started before the write.
  return burst.read(JSON.stringify(["live",url,params]), () => get(url, params, {silent:true}));
}
export async function cachedGet(url, params, config) {
  const identity = fingerprint();
  if (identity !== activeFingerprint) invalidateSession();
  const ttl = ttlFor(url);
  const key = keyOf(url, params, config);

  if (ttl) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit.value;
  }

  // Only combine simultaneous screen reads. Explicit refreshes always reach the server.
  if (!ttl) {
    if (params?.refresh || !accessToken()) return get(url, params, config);
    return burst.read(JSON.stringify([url,params,!!config?.silent]), () => get(url, params, config));
  }

  const live = inFlight.get(key);
  if (live) return live;

  const started = generation;
  const p = get(url, params, config)
    .then((value) => {
      // A pre-invalidation response must never repopulate a later session.
      if (started === generation && identity === fingerprint()) {
        cache.set(key, { at: Date.now(), value, keep: SESSION_READS.has(url) });
        if (SESSION_READS.has(url)) persist();
      }
      return value;
    })
    .finally(() => {
      if (inFlight.get(key) === p) inFlight.delete(key);
    });
  inFlight.set(key, p);
  return p;
}

/* Signing in or out changes every answer above. (A plant change reloads the page, and the
   fingerprint above refuses the previous plant's answers on the way back up.) */
if (typeof window !== "undefined") {
  window.addEventListener("ferp:tokens", invalidateSession);

  /*
   * Any successful write clears the cache, so a change to roles, plants or onboarding is read
   * again on the next screen. Registered as an interceptor from here, so the client itself needs
   * no knowledge of this file.
   */
  api.interceptors.response.use(
    (res) => {
      const method = String(res?.config?.method || "get").toLowerCase();
      if (method !== "get" && method !== "head") invalidateSession();
      return res;
    },
    (err) => Promise.reject(err),
  );
}

hydrate();

export default { cachedGet, invalidateSession };
