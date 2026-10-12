import mongoose from 'mongoose';
import { env } from './env.js';
import { logger } from './logger.js';

let transactionsSupported = null;

export async function connectDb(uri = env.mongoUri) {
  mongoose.set('strictQuery', true);
  await mongoose.connect(uri, { autoIndex: true });
  logger.info({ db: mongoose.connection.name }, 'mongo connected');
  return mongoose.connection;
}

/**
 * Transactions need a replica set. In single-node dev setups we degrade to a
 * non-transactional path instead of crashing — every caller is written so the
 * same code runs with or without a session.
 */
export async function supportsTransactions() {
  if (transactionsSupported !== null) return transactionsSupported;
  try {
    const admin = mongoose.connection.db.admin();
    const info = await admin.command({ hello: 1 });
    transactionsSupported = Boolean(info.setName || info.msg === 'isdbgrid');
  } catch {
    transactionsSupported = false;
  }
  return transactionsSupported;
}

/**
 * Runs `fn(session)` inside a transaction when available, otherwise inline.
 * Business services must never assume a session exists.
 */
export async function withTransaction(fn) {
  if (!(await supportsTransactions())) return fn(null);
  const session = await mongoose.startSession();
  try {
    let out;
    await session.withTransaction(async () => {
      /* Numbered attempts: after-commit hooks registered by an attempt that was
         retried (write conflict) must not fire for it (services/realtime.js). */
      session.$attempt = (session.$attempt || 0) + 1;
      out = await fn(session);
    });
    return out;
  } finally {
    await session.endSession();
  }
}
