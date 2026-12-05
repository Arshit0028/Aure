import { withTransaction } from '../config/db.js';
import { JournalEntry, Account, FiscalPeriod } from '../models/index.js';
import { nextNumber } from './numberSeries.js';
import { recordAudit } from './audit.js';
import { badRequest, conflict } from '../utils/errors.js';

const round2 = (n) => Number(Number(n || 0).toFixed(2));

export function assertBalanced(lines) {
  if (!Array.isArray(lines) || !lines.length) throw badRequest('A journal entry needs at least one line');
  let debitSum = 0;
  let creditSum = 0;
  const amount = (v) => {
    if (v == null || v === '') return 0;
    if (typeof v !== 'number' && typeof v !== 'string') throw badRequest('Invalid journal line');
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw badRequest('Invalid journal line');
    return n;
  };
  for (const l of lines) {
    if (!l || typeof l !== 'object' || Array.isArray(l)) throw badRequest('Invalid journal line');
    const d = amount(l.debit);
    const c = amount(l.credit);
    if (d > 0 && c > 0) throw badRequest('A line cannot carry both a debit and a credit');
    if (d === 0 && c === 0) throw badRequest('Every line needs a debit or a credit amount');
    debitSum += d;
    creditSum += c;
  }
  if (!Number.isFinite(debitSum) || !Number.isFinite(creditSum)) throw badRequest('Invalid journal total');
  const debit = round2(debitSum);
  const credit = round2(creditSum);
  if (debit !== credit) {
    throw badRequest(`Journal is out of balance by ${round2(debit - credit)}. Debit ${debit}, credit ${credit}.`, { debit, credit });
  }
  return { debit, credit };
}

export async function assertPeriodOpen(date, session = null) {
  const period = await FiscalPeriod.findOne({ startDate: { $lte: date }, endDate: { $gte: date } }).session(session).lean();
  if (period?.isLocked) throw conflict(`Accounting period "${period.name}" is locked. Post to an open period or ask an admin to unlock it.`);
  return period;
}

/** Creates and posts a balanced journal entry, updating account balances. */
export async function postJournal({
  date = new Date(), type = 'JOURNAL', lines, narration,
  referenceType, referenceId, referenceNumber, user, idempotencyKey, number, id
}, session = null) {
  if (!session) return withTransaction(s => postJournal({ date, type, lines, narration, referenceType, referenceId, referenceNumber, user, idempotencyKey, number, id }, s));
  if (!session.inTransaction()) throw conflict('Journal posting requires an active transaction');
  if (idempotencyKey) {
    const existing = await JournalEntry.findOne({ idempotencyKey }).session(session);
    if (existing) return existing;
  }

  const { debit, credit } = assertBalanced(lines);
  // The arithmetic helper also serves previews/tests; posting must reference real accounts.
  if (lines.some(l => !l.account)) throw badRequest('Invalid journal line: account is required');
  await assertPeriodOpen(date, session);

  /*
   * Journal numbers never collide. A series counter that fell behind the numbers
   * already in the ledger (a reset, an import, a manual journal with its own
   * number) used to make posting fail with "JV/… already exists" — and the
   * invoice being posted was withdrawn. Taken numbers are now skipped.
   */
  let jvNumber = number;
  if (!jvNumber) {
    jvNumber = await nextNumber('JournalEntry', { date });
    for (let skips = 0; skips < 500 && await JournalEntry.exists({ number: jvNumber }).session(session); skips += 1) {
      jvNumber = await nextNumber('JournalEntry', { date });
    }
  }

  const je = {
    /* A draft being posted keeps its identity, so its approval, audit trail and links still point at it. */
    ...(id ? { _id: id } : {}),
    number: jvNumber,
    date, type, lines,
    totalDebit: debit, totalCredit: credit,
    narration, referenceType, referenceId, referenceNumber,
    status: 'POSTED',
    postedAt: new Date(),
    postedBy: user?._id,
    createdBy: user?._id,
    idempotencyKey
  };

  let entry;
  for (let attempt = 0; ; attempt += 1) {
    try {
      [entry] = await JournalEntry.create([je], session ? { session } : {});
      break;
    } catch (err) {
      /* Lost a race for the same number (no transaction to retry inside): take the next. */
      const numberClash = err?.code === 11000 && /number/.test(String(err?.message)) && !number && !session;
      if (!numberClash || attempt >= 5) throw err;
      je.number = await nextNumber('JournalEntry', { date });
    }
  }
  await applyToAccounts(entry.lines, 1, session);

  await recordAudit({
    action: 'POST', module: 'accounts', entityType: 'JournalEntry',
    entityId: entry._id, entityNumber: entry.number, actor: user,
    message: `Posted ${type} journal for ${round2(debit)}`
  }, session);

  return entry;
}

async function applyToAccounts(lines, sign, session) {
  for (const l of lines) {
    const account = await Account.findById(l.account).session(session);
    if (!account) throw badRequest(`Journal account ${l.account} was not found or is outside your access`);
    // Assets/expenses increase on debit; liabilities/equity/income increase on credit.
    const natural = ['ASSET', 'EXPENSE'].includes(account.type) ? 1 : -1;
    const delta = natural * ((l.debit || 0) - (l.credit || 0)) * sign;
    account.currentBalance = round2(account.currentBalance + delta);
    await account.save({ session });
  }
}

/**
 * Historical postings are never mutated. A correction is a new, dated reversal
 * entry that points back at the original.
 */
export async function reverseJournal({ journalId, user, date = new Date(), reason }, session = null) {
  if (!session) return withTransaction(s => reverseJournal({ journalId, user, date, reason }, s));
  const original = await JournalEntry.findById(journalId).session(session);
  if (!original) throw badRequest('Journal entry not found');
  if (original.status !== 'POSTED') throw conflict('Only posted entries can be reversed');
  if (original.reversedBy) throw conflict('This entry has already been reversed');

  await assertPeriodOpen(date, session);

  const flipped = original.lines.map((l) => ({
    account: l.account, debit: l.credit || 0, credit: l.debit || 0,
    costCenter: l.costCenter, party: l.party, partyType: l.partyType,
    narration: `Reversal: ${l.narration || ''}`.trim()
  }));

  const reversal = await postJournal({
    date, type: 'REVERSAL', lines: flipped,
    narration: reason || `Reversal of ${original.number}`,
    referenceType: 'JournalEntry', referenceId: original._id, referenceNumber: original.number,
    user
  }, session);

  reversal.reverses = original._id;
  await reversal.save({ session });
  original.reversedBy = reversal._id;
  await original.save({ session });

  await recordAudit({
    action: 'REVERSE', module: 'accounts', entityType: 'JournalEntry',
    entityId: original._id, entityNumber: original.number, actor: user,
    message: `Reversed by ${reversal.number}: ${reason || ''}`
  }, session);

  return reversal;
}

/* A report date picked as YYYY-MM-DD is a whole India-time day, inclusive at both ends. */
export const dayStartIST = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(String(d)) ? new Date(`${d}T00:00:00.000+05:30`) : new Date(d));
export const dayEndIST = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(String(d)) ? new Date(`${d}T23:59:59.999+05:30`) : new Date(d));

export async function trialBalance({ from, to } = {}) {
  const match = { status: 'POSTED' };
  if (from || to) {
    match.date = {};
    if (from) match.date.$gte = dayStartIST(from);
    if (to) match.date.$lte = dayEndIST(to);
  }
  const rows = await JournalEntry.aggregate([
    { $match: match },
    { $unwind: '$lines' },
    { $group: { _id: '$lines.account', debit: { $sum: '$lines.debit' }, credit: { $sum: '$lines.credit' } } },
    { $lookup: { from: 'accounts', localField: '_id', foreignField: '_id', as: 'account' } },
    { $unwind: '$account' },
    { $project: { code: '$account.code', name: '$account.name', type: '$account.type', debit: 1, credit: 1, balance: { $subtract: ['$debit', '$credit'] } } },
    { $sort: { code: 1 } }
  ]);
  const totals = rows.reduce((a, r) => ({ debit: round2(a.debit + r.debit), credit: round2(a.credit + r.credit) }), { debit: 0, credit: 0 });
  return { rows, totals, balanced: totals.debit === totals.credit };
}
