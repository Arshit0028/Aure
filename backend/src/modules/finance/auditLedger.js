import mongoose from 'mongoose';
import { FinanceAuditLog } from '../../models/financePortal.js';
import { withLock } from '../../services/locks.js';
import { recordAudit, redact } from '../../services/audit.js';
import { GENESIS_HASH, computeAuditHash } from './cryptoAndDecimal.js';

/**
 * Tamper-evident, per-plant SHA-256 hash-chained audit ledger for the
 * Enterprise Finance Portal. Also mirrors entries to global `AuditEvent`
 * so Setup › Audit log reflects Finance Portal governance actions.
 */

const S = (v) => String(v?._id || v || '');
const OID = (v) => new mongoose.Types.ObjectId(S(v));

function buildChainPayload(doc) {
  return {
    plant: S(doc.plant),
    action: doc.action,
    entityType: doc.entityType,
    entityId: doc.entityId ? S(doc.entityId) : null,
    entityNumber: doc.entityNumber || null,
    actor: doc.actor ? S(doc.actor) : null,
    actorName: doc.actorName || null,
    actorEmail: doc.actorEmail || null,
    before: doc.before ?? null,
    after: doc.after ?? null,
    reason: doc.reason || null,
    metadata: doc.metadata ?? null,
    createdAt: doc.createdAt instanceof Date ? doc.createdAt.toISOString() : String(doc.createdAt),
  };
}

export async function appendFinanceAudit({
  plant,
  action,
  entityType,
  entityId = null,
  entityNumber = null,
  actor = null,
  ip = null,
  requestId = null,
  before = null,
  after = null,
  reason = null,
  metadata = null,
}) {
  if (!plant) throw new Error('plant is required for finance audit entry');
  const plantId = OID(plant);
  const safeBefore = before ? redact(before) : null;
  const safeAfter = after ? redact(after) : null;
  const safeMeta = metadata ? redact(metadata) : null;
  const now = new Date();

  const created = await withLock(`finance-audit:${S(plantId)}`, async () => {
    const last = await FinanceAuditLog.collection.findOne(
      { plant: plantId },
      { sort: { sequence: -1 }, projection: { sequence: 1, entryHash: 1 } },
    );
    const sequence = (last?.sequence || 0) + 1;
    const prevHash = last?.entryHash || GENESIS_HASH;

    const record = {
      plant: plantId,
      sequence,
      prevHash,
      action: String(action || 'UPDATE').toUpperCase().slice(0, 60),
      entityType: String(entityType || 'Finance').slice(0, 60),
      entityId: entityId ? OID(entityId) : null,
      entityNumber: entityNumber ? String(entityNumber).slice(0, 100) : null,
      actor: actor?._id ? OID(actor._id) : null,
      actorName: actor?.name || (actor ? null : 'system'),
      actorEmail: actor?.email || null,
      ip: ip || null,
      requestId: requestId || null,
      before: safeBefore,
      after: safeAfter,
      reason: reason ? String(reason).slice(0, 1000) : null,
      metadata: safeMeta,
      createdAt: now,
    };
    record.entryHash = computeAuditHash(prevHash, sequence, buildChainPayload(record));
    const inserted = await FinanceAuditLog.collection.insertOne(record);
    return { ...record, _id: inserted.insertedId };
  }, { ttlMs: 15_000, waitMs: 5_000 });

  // Mirror to global ERP AuditEvent (best effort, never blocks Finance write).
  const mappedAction = ['CREATE', 'UPDATE', 'DELETE', 'SUBMIT', 'APPROVE', 'REJECT', 'CANCEL', 'POST', 'UPLOAD', 'EXPORT', 'AMEND', 'SEND', 'DENY'].includes(created.action)
    ? created.action
    : 'UPDATE';
  recordAudit({
    action: mappedAction,
    module: 'finance',
    entityType: created.entityType,
    entityId: created.entityId,
    entityNumber: created.entityNumber,
    ...(actor?._id ? { actor } : { actorName: created.actorName || 'system' }),
    ip,
    requestId,
    before: safeBefore,
    after: safeAfter,
    message: `[Finance #${created.sequence}] ${created.action} ${created.entityType}${created.entityNumber ? ` ${created.entityNumber}` : ''}${created.reason ? ` — ${created.reason}` : ''}`,
  }).catch(() => {});

  return created;
}

/**
 * Walks the entire FinanceAuditLog hash chain for a plant and verifies
 * monotonic sequence numbering, prevHash continuity and recomputed SHA-256 hashes.
 */
export async function verifyFinanceAuditChain(plant) {
  const plantId = OID(plant);
  const cursor = FinanceAuditLog.collection.find({ plant: plantId }).sort({ sequence: 1 });
  let expectedSeq = 1;
  let expectedPrev = GENESIS_HASH;
  let checkedCount = 0;
  let headHash = GENESIS_HASH;

  for await (const row of cursor) {
    if (row.sequence !== expectedSeq) {
      return {
        valid: false,
        checkedCount,
        headSequence: expectedSeq - 1,
        headHash,
        brokenAtSequence: row.sequence,
        reason: `Sequence gap: expected #${expectedSeq}, found #${row.sequence}`,
      };
    }
    if (row.prevHash !== expectedPrev) {
      return {
        valid: false,
        checkedCount,
        headSequence: expectedSeq - 1,
        headHash,
        brokenAtSequence: row.sequence,
        reason: `Previous hash mismatch at sequence #${row.sequence}`,
      };
    }
    const recomputed = computeAuditHash(row.prevHash, row.sequence, buildChainPayload(row));
    if (recomputed !== row.entryHash) {
      return {
        valid: false,
        checkedCount,
        headSequence: expectedSeq - 1,
        headHash,
        brokenAtSequence: row.sequence,
        reason: `Tampered payload detected at sequence #${row.sequence} (hash mismatch)`,
      };
    }
    checkedCount += 1;
    expectedSeq += 1;
    expectedPrev = row.entryHash;
    headHash = row.entryHash;
  }

  return {
    valid: true,
    checkedCount,
    headSequence: checkedCount,
    headHash,
    brokenAtSequence: null,
    reason: null,
  };
}

export default { appendFinanceAudit, verifyFinanceAuditChain };
