import mongoose from "mongoose";

/**
 * The single answer to "which revision is current?".
 *
 * Three mechanisms tried to answer that and drifted apart: the stored isLatestRevision flag,
 * the supersededBy pointer, and a query over the chain. The failure that cost a day was the
 * third — the chain query returned an empty array for a document whose rootQuotation had
 * been silently dropped on save, and every consumer read "no chain" as "you are superseded".
 *
 * The rules that follow:
 *
 *   - Absent is not unknown. A quotation with no rootQuotation is its own root, a chain of
 *     one, and current.
 *   - Currency is decided by comparing revision NUMBERS, never by comparing the newest
 *     member's id to this document's id. The id comparison mis-reads an empty chain; the
 *     number comparison cannot.
 *   - A cancelled revision supersedes nothing. Raising a revision and abandoning it must not
 *     strand the document it came from.
 *
 * This module imports no other sales service, and no sales service is imported by it, so
 * nothing here can cycle.
 */

const Q = () => mongoose.model("Quotation");

const CHAIN_SELECT = [
  "number",
  "revisionNo",
  "status",
  "customerDecision",
  "grandTotal",
  "currency",
  "isLocked",
  "lockReason",
  "isLatestRevision",
  "supersededBy",
  "sentAt",
  "decisionAt",
  "createdAt",
  "revisionReason",
  "revisionSummary",
  "revisionDiff",
  "createdBy",
  "salesOrder",
].join(" ");

/** The chain a quotation belongs to. Its own id when it has no root. */
export const chainIdOf = (quote) => quote?.rootQuotation || quote?._id;

/**
 * Guarantees a document has a rootQuotation, healing it in place if not.
 *
 * Writes through the raw collection deliberately. If the path is missing from the compiled
 * schema this is the only way the value lands, and a repair that silently does nothing is
 * worse than no repair — it looks like it worked.
 */
export async function ensureRooted(quote, session) {
  if (!quote || quote.rootQuotation) return quote;

  quote.rootQuotation = quote._id;
  await Q().collection.updateOne(
    { _id: quote._id },
    { $set: { rootQuotation: quote._id } },
    session ? { session } : {},
  );
  return quote;
}

/**
 * Every live member of a chain, oldest revision first.
 *
 * The `$or` matters: a document repaired by the backfill has rootQuotation, one not yet
 * reached does not, and both belong in the chain. Matching on rootQuotation alone is what
 * made a chain look empty.
 */
export async function loadChain(chainId, session) {
  if (!chainId) return [];

  return Q()
    .find({
      $or: [{ rootQuotation: chainId }, { _id: chainId }],
      deletedAt: null,
    })
    .select(CHAIN_SELECT)
    .sort({ revisionNo: 1, createdAt: 1 })
    .populate("createdBy", "name")
    .session(session || null)
    .lean();
}

/**
 * Where a document sits in its chain.
 *
 * Returns the chain itself so a caller that also renders it does not query twice.
 */
export async function revisionState(quote, session) {
  const chain = await loadChain(chainIdOf(quote), session);
  const myRev = quote.revisionNo ?? 0;

  const newer = chain.filter(
    (r) =>
      (r.revisionNo ?? 0) > myRev &&
      r.status !== "CANCELLED" &&
      String(r._id) !== String(quote._id),
  );

  const current = newer.length ? newer[newer.length - 1] : null;

  return {
    chain,
    isCurrent: newer.length === 0,
    newer,
    currentId:
      current?._id || (newer.length ? quote.supersededBy : null) || null,
    currentNumber: current?.number || null,
    currentRevisionNo: current?.revisionNo ?? null,
  };
}

/**
 * Refuses an action only the current revision may take.
 *
 * `verb` completes the sentence the user reads, so the refusal names what they were doing
 * rather than an internal rule.
 */
export async function assertCurrentRevision(
  quote,
  verb = "record a response against",
  session,
) {
  const state = await revisionState(quote, session);
  if (state.isCurrent) return state;

  const target = state.currentNumber
    ? `${state.currentNumber} (Rev-${state.currentRevisionNo})`
    : "the current revision";

  const error = new Error(
    `${quote.number} Rev-${quote.revisionNo ?? 0} has been superseded. You can only ${verb} ${target}.`,
  );
  error.status = 409;
  throw error;
}

/** Marks every other member of the chain superseded by `revision`. */
export async function supersedeSiblings(revision, chainId, session) {
  await Q().updateMany(
    {
      $or: [{ rootQuotation: chainId }, { _id: chainId }],
      _id: { $ne: revision._id },
    },
    {
      $set: {
        isLatestRevision: false,
        supersededBy: revision._id,
        supersededAt: new Date(),
      },
    },
    session ? { session } : {},
  );
}

export default {
  chainIdOf,
  ensureRooted,
  loadChain,
  revisionState,
  assertCurrentRevision,
  supersedeSiblings,
};
