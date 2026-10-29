/**
 * Seals passwords before they leave the browser (server: backend/src/services/passwordSeal.js).
 *
 * The request carries `sealed` — the password encrypted to the server's key with a one-time
 * challenge (ECDH P-256 → HKDF-SHA256 → AES-256-GCM) — never the password itself, so the browser's
 * Network tab, an extension or a proxy log shows an opaque string that expires in two minutes and
 * opens once. Nothing is stored in the browser.
 *
 * Plain WebCrypto, no library; it also runs in Node (the tests import this file). Where the page is
 * not a secure context (plain http on a LAN address) there is no WebCrypto: the fields go as they
 * are, and the server takes them only while PASSWORD_PLAIN_TRANSPORT is on.
 */
const INFO = "aure-erp password seal v1";
const enc = new TextEncoder();

const b64 = (bytes) => {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const unb64 = (s) => {
  const t = String(s).replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(t + "===".slice((t.length + 3) % 4)), (c) => c.charCodeAt(0));
};

export const canSeal = () => Boolean(globalThis.crypto?.subtle && globalThis.isSecureContext !== false);

/** Seals `fields` ({ password } or { currentPassword, newPassword }) for one submission of `purpose`. */
export async function sealFields(fields, purpose, { base = "/api", fetchImpl = globalThis.fetch } = {}) {
  const res = await fetchImpl(`${base}/auth/seal`, { headers: { accept: "application/json" }, cache: "no-store" });
  /* An API not yet carrying the seal (the frontend deploys first, the API later) answers 404. */
  if (res.status === 404) throw Object.assign(new Error("Sealing not offered by this server."), { code: "SEAL_NOT_OFFERED" });
  const seal = (await res.json().catch(() => null))?.data;
  if (!res.ok || !seal?.publicKey || !seal?.challenge) throw Object.assign(new Error("Could not reach the server to sign in securely. Try again."), { code: "SEAL_UNAVAILABLE" });
  const subtle = globalThis.crypto.subtle;
  const server = await subtle.importKey("raw", unb64(seal.publicKey), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const mine = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const minePublic = new Uint8Array(await subtle.exportKey("raw", mine.publicKey));
  const shared = await subtle.deriveBits({ name: "ECDH", public: server }, mine.privateKey, 256);
  const hkdf = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const key = await subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: minePublic, info: enc.encode(INFO) }, hkdf, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const box = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(`${INFO}|${purpose}`) }, key, enc.encode(JSON.stringify({ c: seal.challenge, f: fields })));
  return `v1.${seal.kid}.${b64(minePublic)}.${b64(iv)}.${b64(box)}`;
}

/* Plain only where sealing is impossible: no WebCrypto, or an API from before sealing (404). Any
   other failure to fetch a seal stops the submission rather than sending the password as it is. */
const sealOrPlain = async (fields, purpose, opts) => {
  if (!canSeal()) return { ...fields };
  try { return { sealed: await sealFields(fields, purpose, opts) }; }
  catch (err) { if (err?.code === "SEAL_NOT_OFFERED") return { ...fields }; throw err; }
};

/**
 * Sends `fields` sealed: `send(body)` gets `{ sealed }` and does the request. A seal that went
 * stale while the form sat open is renewed once.
 */
export async function sendSealed(fields, purpose, send, opts = {}) {
  for (let attempt = 0; ; attempt += 1) {
    const body = await sealOrPlain(fields, purpose, opts);
    try {
      return await send(body);
    } catch (err) {
      if (attempt === 0 && /^SEAL_(EXPIRED|KEY_CHANGED|REUSED|INVALID)$/.test(err?.code || "")) continue;
      throw err;
    }
  }
}
