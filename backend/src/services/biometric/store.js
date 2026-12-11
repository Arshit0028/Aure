import crypto from 'node:crypto';
import mongoose from 'mongoose';

/**
 * Biometric staging (round 119) — what the OnTime bridge on the HR PC sends, kept as it came.
 *
 *   Secureye devices → OnTime (SQL Server on the HR PC) → sync.ps1 → POST /api/biometric/* → here
 *
 * The collections are the bridge's own (its handover names them) and are kept apart from the HR
 * employee records and HR attendance: nothing here creates or changes an ERP employee.
 *
 *   ontime_employees         one per OnTime employee        key (source, sourceEmployeeId)
 *   ontime_punches           one per raw punch               key (source, sourceRecordId); + IST day
 *   ontime_daily_batches     a daily snapshot, as uploaded   key (source, snapshotId, batch)
 *   ontime_daily_manifests   the published snapshot          _id = source
 *   ontime_daily             the published snapshot, one row per employee-day, indexed for HR screens
 *   ontime_sync_health       the agent's last heartbeat      _id = source
 *   ontime_settings          what HR says the codes, devices and IDs mean   _id = source
 *
 * Row checks follow the bridge's router, a little more forgiving where SQL column types are not
 * known yet: a device, direction or status code may arrive as text or as a number (kept as text).
 */

export const COLL = {
  employees: 'ontime_employees', punches: 'ontime_punches', batches: 'ontime_daily_batches',
  manifests: 'ontime_daily_manifests', daily: 'ontime_daily', health: 'ontime_sync_health', settings: 'ontime_settings',
};
const db = () => mongoose.connection.db;
export const col = (k) => db().collection(COLL[k]);

/* ------------------------------------------------------------------------------------------- *
 * Rows (pure — tested)
 * ------------------------------------------------------------------------------------------- */

const PUNCH = ['sourceRecordId', 'sourceEmployeeId', 'sourceCompanyId', 'punchTime', 'downloadedAt', 'rawPunchTime', 'deviceId', 'punchDirection', 'locationId', 'verificationMethod', 'shiftId', 'attendanceStatus'];
const EMPLOYEE = ['sourceEmployeeId', 'employeeCode', 'firstName', 'lastName', 'sourceCompanyId', 'departmentId', 'designationId', 'branchId', 'categoryId', 'shiftId', 'joiningDate', 'leavingDate', 'isActive', 'isDeleted'];
const DAILY = ['attendancePeriod', 'sourceEmployeeId', 'sourceCompanyId', 'inTime', 'outTime', 'workingMinutes', 'deviceId', 'shiftId', 'breakMinutes', 'overtimeMinutes', 'lateMinutes', 'earlyDepartureMinutes', 'dayStatus', 'workStatus', 'firstHalfStatus', 'secondHalfStatus'];
export const REQUIRED = {
  punches: ['sourceRecordId', 'sourceEmployeeId', 'sourceCompanyId', 'punchTime', 'deviceId'],
  employees: ['sourceEmployeeId', 'employeeCode', 'firstName'],
  daily: ['attendancePeriod', 'sourceEmployeeId', 'sourceCompanyId', 'deviceId'],
};
const FIELDS = { punches: PUNCH, employees: EMPLOYEE, daily: DAILY };
const INTEGER = new Set(['sourceEmployeeId', 'sourceCompanyId', 'locationId', 'departmentId', 'designationId', 'branchId', 'categoryId', 'shiftId', 'workingMinutes', 'breakMinutes', 'overtimeMinutes', 'lateMinutes', 'earlyDepartureMinutes']);
const TIMESTAMP = new Set(['punchTime', 'downloadedAt', 'rawPunchTime', 'inTime', 'outTime']);
const CODE = new Set(['deviceId', 'punchDirection', 'verificationMethod', 'attendanceStatus', 'dayStatus', 'workStatus', 'firstHalfStatus', 'secondHalfStatus', 'employeeCode']);
const BOOL = new Set(['isActive', 'isDeleted']);
const TS_RX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?([+-]\d{2}:\d{2}|Z)$/;
const DAY_RX = /^\d{4}-\d{2}-\d{2}/;

const bad = (m) => Object.assign(new Error(m), { status: 400 });

/** One row → the stored shape, or throws a 400 naming the field. */
export function cleanRow(kind, row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw bad('Invalid row');
  const out = {};
  for (const f of FIELDS[kind]) {
    let v = row[f];
    if (v === null || v === undefined || v === '') {
      if (REQUIRED[kind].includes(f)) throw bad(`Missing ${f}`);
      out[f] = null;
      continue;
    }
    if (f === 'sourceRecordId') {
      v = String(v);
      if (!/^[1-9]\d{0,18}$/.test(v)) throw bad('Invalid sourceRecordId');
    } else if (INTEGER.has(f)) {
      if (typeof v === 'string' && /^-?\d{1,15}$/.test(v.trim())) v = Number(v.trim());
      if (!Number.isSafeInteger(v)) throw bad(`Invalid ${f}`);
    } else if (TIMESTAMP.has(f)) {
      if (typeof v !== 'string' || !TS_RX.test(v) || !Number.isFinite(Date.parse(v))) throw bad(`Invalid timestamp in ${f}`);
      v = new Date(v);
    } else if (BOOL.has(f)) {
      if (v === 1 || v === 0) v = v === 1;
      if (typeof v !== 'boolean') throw bad(`Invalid ${f}`);
    } else if (CODE.has(f)) {
      if (typeof v === 'number' && Number.isFinite(v)) v = String(v);
      if (typeof v !== 'string' || v.length > 300) throw bad(`Invalid ${f}`);
      v = v.trim();
    } else {
      if (typeof v === 'number' && Number.isFinite(v)) v = String(v);
      if (typeof v !== 'string' || v.length > 300) throw bad(`Invalid ${f}`);
    }
    out[f] = v;
  }
  if (kind === 'daily' && !DAY_RX.test(out.attendancePeriod)) throw bad('Invalid attendancePeriod');
  return out;
}

/** Rows of a request body: 1–500, every one valid, or a 400. */
export function cleanRows(kind, body) {
  const rows = body?.rows;
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 500) throw bad('Expected 1–500 rows');
  return rows.map((r, i) => {
    try { return cleanRow(kind, r); } catch (e) { throw bad(`Row ${i + 1}: ${e.message}`); }
  });
}

/** The working day a moment falls on, in India (the plant's clock). */
export const istDay = (d) => new Date(new Date(d).getTime() + 5.5 * 3600e3).toISOString().slice(0, 10);
/** 00:00 IST of a 'YYYY-MM-DD', as a Date. */
export const istStart = (day) => new Date(`${day}T00:00:00.000+05:30`);

/* ------------------------------------------------------------------------------------------- *
 * Writes (the bridge's contract: idempotent upserts, acknowledged)
 * ------------------------------------------------------------------------------------------- */

let indexed = false;
export async function ensureIndexes() {
  if (indexed) return;
  await Promise.all([
    col('punches').createIndex({ source: 1, sourceRecordId: 1 }, { unique: true }),
    col('punches').createIndex({ source: 1, sourceEmployeeId: 1, punchTime: 1 }),
    col('punches').createIndex({ source: 1, day: 1 }),
    col('punches').createIndex({ source: 1, punchTime: -1 }),
    col('employees').createIndex({ source: 1, sourceEmployeeId: 1 }, { unique: true }),
    col('batches').createIndex({ source: 1, snapshotId: 1, batch: 1 }, { unique: true }),
    col('daily').createIndex({ source: 1, snapshotId: 1, day: 1 }),
    col('daily').createIndex({ source: 1, snapshotId: 1, sourceEmployeeId: 1, day: 1 }),
  ]);
  indexed = true;
}

export async function upsertEmployees(source, rows) {
  await ensureIndexes();
  const now = new Date();
  await col('employees').bulkWrite(rows.map((r) => ({
    updateOne: { filter: { source, sourceEmployeeId: r.sourceEmployeeId }, update: { $set: { ...r, source, syncedAt: now } }, upsert: true },
  })), { ordered: true });
  return rows.length;
}

export async function upsertPunches(source, rows) {
  await ensureIndexes();
  const now = new Date();
  await col('punches').bulkWrite(rows.map((r) => ({
    updateOne: { filter: { source, sourceRecordId: r.sourceRecordId }, update: { $set: { ...r, source, day: istDay(r.punchTime), syncedAt: now } }, upsert: true },
  })), { ordered: true });
  return rows.length;
}

export async function heartbeat(source) {
  await col('health').updateOne({ _id: source }, { $set: { lastSeenAt: new Date() } }, { upsert: true });
}

const SNAP_RX = /^[a-f0-9]{32}$/;
const conflict = (m) => Object.assign(new Error(m), { status: 409 });

export async function stageDailyBatch(source, body) {
  const { snapshotId, batch } = body || {};
  if (typeof snapshotId !== 'string' || !SNAP_RX.test(snapshotId) || !Number.isSafeInteger(batch) || batch < 0 || batch > 100000) throw bad('snapshotId (32 hex) and batch (0–100000) are required');
  const rows = cleanRows('daily', body);
  await ensureIndexes();
  const active = await col('manifests').findOne({ _id: source });
  if (active?.snapshotId === snapshotId) throw conflict('Snapshot already published');
  await col('batches').updateOne({ source, snapshotId, batch }, { $set: { rows, createdAt: new Date() } }, { upsert: true });
  return rows.length;
}

/** Publishes a snapshot once every batch is in; the HR copy is built right after, in the background. */
export async function completeDaily(source, body, { log = () => {} } = {}) {
  const { snapshotId, batchCount, rowCount } = body || {};
  if (typeof snapshotId !== 'string' || !SNAP_RX.test(snapshotId) || !Number.isSafeInteger(batchCount) || batchCount < 1 || batchCount > 100000 || !Number.isSafeInteger(rowCount) || rowCount < 1) throw bad('snapshotId, batchCount and rowCount are required');
  const active = await col('manifests').findOne({ _id: source });
  if (active?.snapshotId === snapshotId) {
    if (active.rowCount !== rowCount || active.batchCount !== batchCount) throw conflict('Snapshot published with other counts');
    return { published: true, rowCount };
  }
  const meta = await col('batches').aggregate([
    { $match: { source, snapshotId } }, { $project: { _id: 0, batch: 1, count: { $size: '$rows' } } }, { $sort: { batch: 1 } },
  ]).toArray();
  if (meta.length !== batchCount || meta.some((m, i) => m.batch !== i) || meta.reduce((t, m) => t + m.count, 0) !== rowCount) throw conflict('Incomplete snapshot');
  await col('manifests').updateOne({ _id: source }, { $set: { snapshotId, rowCount, batchCount, publishedAt: new Date() } }, { upsert: true });
  setImmediate(() => { materialize(source, { log }).catch((e) => log(`biometric: daily copy failed — ${e.message}`)); });
  return { published: true, rowCount };
}

/*
 * The published snapshot as one row per employee-day (ontime_daily), so the HR screens can ask for
 * a day or a month. Built from the batches; the previous copy stays in use until the new one is
 * complete, then it is removed. Started after publishing and at server start (a restart half way
 * picks it up again).
 *
 * The bridge sends a recent window (e.g. last month and this one) every hour, and the whole history
 * once. Days before the new snapshot's first day are carried over from the previous copy, so history
 * sent once stays readable. Carried rows are tagged carriedFrom until the new copy is live, so an
 * interrupted or overtaken build hands them back. Staging batches of older snapshots are removed.
 */
let building = null;
export async function materialize(source, { log = () => {} } = {}) {
  if (building) return building;
  building = (async () => {
    let result = { built: false };
    /* A newer snapshot published while one was being copied: copy that one next. */
    for (let round = 0; round < 3; round += 1) {
      const m = await col('manifests').findOne({ _id: source });
      if (!m?.snapshotId || m.materializedSnapshotId === m.snapshotId) return result;
      await ensureIndexes();
      const snap = m.snapshotId;
      const prev = m.materializedSnapshotId || null;
      const giveBack = async () => {
        if (prev) await col('daily').updateMany({ source, snapshotId: snap, carriedFrom: prev }, { $set: { snapshotId: prev }, $unset: { carriedFrom: '' } });
        await col('daily').deleteMany({ source, snapshotId: snap });
      };
      await giveBack(); // a half-built copy from before a restart
      let rows = 0;
      const cursor = col('batches').find({ source, snapshotId: snap }).sort({ batch: 1 });
      for await (const b of cursor) {
        const docs = (b.rows || []).map((r) => ({ ...r, source, snapshotId: snap, day: String(r.attendancePeriod).slice(0, 10) }));
        if (docs.length) await col('daily').insertMany(docs, { ordered: false });
        rows += docs.length;
      }
      if (rows !== m.rowCount) throw new Error(`copied ${rows} of ${m.rowCount} rows`);
      /* History before this snapshot's first day comes over from the copy HR reads now. */
      let carried = 0;
      if (prev && prev !== snap) {
        const first = await col('daily').find({ source, snapshotId: snap }).project({ _id: 0, day: 1 }).sort({ day: 1 }).limit(1).next();
        if (first?.day) {
          const moved = await col('daily').updateMany({ source, snapshotId: prev, day: { $lt: first.day } }, { $set: { snapshotId: snap, carriedFrom: prev } });
          carried = moved.modifiedCount || 0;
        }
      }
      const done = await col('manifests').updateOne({ _id: source, snapshotId: snap }, { $set: { materializedSnapshotId: snap, materializedAt: new Date() } });
      if (!done.matchedCount) { await giveBack(); continue; } // overtaken
      /* HR now reads this copy; the one before goes, and so do the staging batches of older uploads. */
      await col('daily').updateMany({ source, snapshotId: snap, carriedFrom: { $exists: true } }, { $unset: { carriedFrom: '' } });
      await col('daily').deleteMany({ source, snapshotId: { $ne: snap } });
      if (m.publishedAt) await col('batches').deleteMany({ source, snapshotId: { $ne: snap }, createdAt: { $lt: m.publishedAt } });
      log(`biometric: daily snapshot ready for HR — ${rows} rows, ${carried} earlier rows kept`);
      result = { built: true, rows, carried };
    }
    return result;
  })().finally(() => { building = null; });
  return building;
}

/* ------------------------------------------------------------------------------------------- *
 * The sync token
 * ------------------------------------------------------------------------------------------- */

/** BIOMETRIC_SYNC_TOKEN (64 hex) and BIOMETRIC_SOURCE_ID, or null — the endpoint is off without them. */
export function syncConfig(env = process.env) {
  const token = String(env.BIOMETRIC_SYNC_TOKEN || '');
  const source = String(env.BIOMETRIC_SOURCE_ID || '');
  if (!/^[a-f0-9]{64}$/i.test(token) || !/^[A-Za-z0-9_-]{1,80}$/.test(source)) return null;
  return { token, source };
}

/** Constant-time check of "Authorization: Bearer <token>". */
export function tokenMatches(header, token) {
  const a = crypto.createHash('sha256').update(String(header || '')).digest();
  const b = crypto.createHash('sha256').update(`Bearer ${token}`).digest();
  return crypto.timingSafeEqual(a, b);
}

export default { COLL, col, cleanRow, cleanRows, istDay, istStart, ensureIndexes, upsertEmployees, upsertPunches, heartbeat, stageDailyBatch, completeDaily, materialize, syncConfig, tokenMatches };
