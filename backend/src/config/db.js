import mongoose from 'mongoose';
import { env, mongoUriSource } from './env.js';
import { logger } from './logger.js';

let transactionsSupported = null;

/**
 * The database to use. A connection string copied from Atlas has no database in
 * it (…mongodb.net/?retryWrites=true) and the driver would then quietly use one
 * called "test" — an empty ERP with no users. Without a name in the string, the
 * ERP's own database is used (DB_NAME, default factory_erp); a name in the
 * string always wins.
 */
export function dbNameFor(uri, fallback = process.env.DB_NAME || 'factory_erp') {
  const m = String(uri || '').match(/^mongodb(?:\+srv)?:\/\/[^/?]+(?:\/([^?]*))?/);
  const named = m?.[1] ? decodeURIComponent(m[1]) : '';
  return named || fallback;
}

/* user:password never reaches a log line. */
const hostsOf = (uri) => String(uri || '').replace(/^mongodb(?:\+srv)?:\/\//, '').replace(/^[^@/]*@/, '').replace(/[/?].*$/, '');

// Share in-flight connects across module reloads, keyed by the actual Mongoose connection.
const key = Symbol.for('aure.mongo.connections');
const connections = globalThis[key] ??= new WeakMap();
const intOption = (value, fallback, minimum) => {
  const n = Number(value);
  return value && Number.isSafeInteger(n) && n >= minimum ? n : fallback;
};

export function connectDb(uri = env.mongoUri) {
  const conn = mongoose.connection;
  const cached = connections.get(conn);
  if (cached && (cached.pending || conn.readyState === 1)) {
    if (cached.uri !== uri || cached.database !== dbNameFor(uri)) {
      return Promise.reject(new Error('Disconnect before changing databases.'));
    }
    return cached.promise;
  }
  transactionsSupported = null;
  const entry = { uri, database: dbNameFor(uri), pending: true };
  entry.promise = openConnection(uri).then(result => {
    entry.pending = false;
    return result;
  }, error => {
    connections.delete(conn);
    throw error;
  });
  connections.set(conn, entry);
  return entry.promise;
}

async function openConnection(uri) {
  mongoose.set('strictQuery', true);
  const dbName = dbNameFor(uri);
  const maxPoolSize = intOption(process.env.MONGO_POOL_SIZE, 30, 1);
  try {
    await mongoose.connect(uri, {
      autoIndex: true, dbName, bufferCommands: false,
      serverSelectionTimeoutMS: intOption(process.env.MONGO_SELECTION_MS, 10000, 1),
      maxPoolSize,
      minPoolSize: Math.min(maxPoolSize, intOption(process.env.MONGO_POOL_MIN, 0, 0)),
      maxIdleTimeMS: 60_000,
      /* The driver's command events: every request's database time and query count (services/perf.js). */
      monitorCommands: true,
    });
    (await import('../services/perf.js')).attachClient(mongoose.connection.getClient());
  } catch (err) {
    const host = hostsOf(uri);
    const local = /^(localhost|127\.0\.0\.1)(:|$)/.test(host);
    logger.error(local
      ? (!mongoUriSource && uri === env.mongoUri
        ? `MONGO_URI is not set in backend/.env, so the default address on this computer (${host}) was tried and nothing answers there. For Atlas add a line MONGO_URI=mongodb+srv://<user>:<password>@<cluster>.mongodb.net/factory_erp to backend/.env; for the local database start it (macOS: brew services start mongodb-community).`
        : `Cannot reach MongoDB on this computer (${host}). Start it (macOS: brew services start mongodb-community), or — if the data is on Atlas now — set MONGO_URI in backend/.env to the Atlas string (mongodb+srv://…/factory_erp).`)
      : `Cannot reach MongoDB at ${host}. On Atlas check: Network Access lists this computer's / server's IP; the database user and password in MONGO_URI are right (special characters in the password URL-encoded, e.g. @ as %40); the cluster is not paused.`);
    throw err;
  }
  logger.info({ db: mongoose.connection.name, host: hostsOf(uri), from: uri === env.mongoUri ? mongoUriSource || 'default' : 'argument' }, 'mongo connected');
  return mongoose.connection;
}

/**
 * Transactions require a replica set or sharded cluster. Never degrade to partial writes.
 */
export async function supportsTransactions() {
  if (transactionsSupported !== null) return transactionsSupported;
  try {
    const admin = mongoose.connection.db.admin();
    const info = await admin.command({ hello: 1 });
    transactionsSupported = Boolean(info.setName || info.msg === 'isdbgrid');
  } catch (err) {
    logger.warn({ err: err.message }, 'MongoDB transaction capability could not be verified');
    return false;
  }
  return transactionsSupported;
}

/**
 * Runs fn(session) inside a required transaction.
 */
export async function withTransaction(fn) {
  if (!(await supportsTransactions())) {
    throw Object.assign(new Error('Posting requires a MongoDB replica set or sharded cluster; no changes were made.'), { status: 503, statusCode: 503, expose: true, code: 'TRANSACTIONS_REQUIRED' });
  }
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
