import mongoose from 'mongoose';
import crypto from 'node:crypto';
import { conflict } from '../utils/errors.js';

/**
 * Short-lived named locks, shared by every API process (a document per lock
 * in `locks`, unique by name, with an expiry so a crashed request cannot hold
 * one forever).
 *
 * For check-then-create operations that a transaction alone does not protect
 * because the conflicting writes are *new* documents: "is anything still
 * short? then raise a requisition" run twice at once creates two requisitions
 * — neither transaction touches a document the other wrote. Holding a lock on
 * the work order makes the second caller wait its turn; when it runs, the
 * first one's requisition is already counted as "on request".
 */

const col = () => mongoose.connection.db.collection('locks');
let indexed = false;

async function ensureIndex() {
  if (indexed) return;
  indexed = true;
  /* MongoDB removes expired lock documents by itself (about once a minute). */
  await col().createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'lock_expiry' }).catch(() => {});
}

export async function acquire(name, { ttlMs = 30_000 } = {}) {
  await ensureIndex();
  const token = crypto.randomUUID();
  const now = new Date();
  try {
    await col().insertOne({ _id: name, token, expiresAt: new Date(now.getTime() + ttlMs), at: now });
    return token;
  } catch (err) {
    if (err?.code !== 11000) throw err;
    /* Held — unless it has expired and the TTL sweeper has not got to it yet. */
    const taken = await col().findOneAndUpdate(
      { _id: name, expiresAt: { $lt: now } },
      { $set: { token, expiresAt: new Date(now.getTime() + ttlMs), at: now } },
    );
    return taken ? token : null;
  }
}

export async function release(name, token) {
  if (token) await col().deleteOne({ _id: name, token }).catch(() => {});
}

/**
 * Runs `fn` holding the lock, waiting up to `waitMs` for it. Refuses with a
 * clear 409 if it stays busy, rather than letting the duplicate through.
 */
export async function withLock(name, fn, { ttlMs = 30_000, waitMs = 8_000, busyMessage } = {}) {
  /* No real database behind the connection (unit tests with stubbed models): nothing to lock. */
  let usable = false;
  try { usable = typeof col()?.insertOne === 'function'; } catch { usable = false; }
  if (!usable) return fn();
  const deadline = Date.now() + waitMs;
  let token = await acquire(name, { ttlMs });
  while (!token && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150 + Math.random() * 150));
    token = await acquire(name, { ttlMs });
  }
  if (!token) throw conflict(busyMessage || 'This is already being processed — try again in a moment.');
  try {
    return await fn();
  } finally {
    await release(name, token);
  }
}

export default { acquire, release, withLock };
