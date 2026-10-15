import { round2 } from '../utils/totals.js';

/** Money received or paid and not yet set against an invoice / bill (advances, on-account, remainders). */
export const unappliedOf = (doc) => round2(Number(doc.amount || 0) - (doc.allocations || []).filter((a) => !a.reversedAt).reduce((t, a) => t + Number(a.amount || 0), 0));

/**
 * Ties an ageing report to its control account: open documents less money not yet
 * applied is what the ledger should hold. `difference` is the part of the ledger these
 * documents do not explain (opening balance, manual journal) — 0 when they agree.
 * `ledgerBalance` is in the account's natural direction (receivables debit, payables credit).
 */
export function tieOut({ openTotal, unapplied, ledgerBalance }) {
  const net = round2(openTotal - unapplied);
  return { net, difference: ledgerBalance == null ? null : round2(ledgerBalance - net) };
}
