import mongoose from 'mongoose';

/**
 * Bank and cash accounts — where money comes in (customer receipts) and goes
 * out (supplier payments).
 *
 * An account is a money account when it is ticked "Cash or bank account"
 * (isBank) in Finance › Chart of accounts. Older charts that never ticked it
 * keep working: an asset account named bank / cash / current a/c / savings, or
 * one of the usual codes, still counts. Group (header) accounts never do — a
 * posting belongs on a ledger account.
 *
 * Posting always names the account the money moved through. With exactly one
 * money account in the chart there is nothing to choose; with more, the user
 * must choose — money is never parked silently on whichever account sorts first.
 */
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id || v || '');
const E = (status, message, code) => Object.assign(new Error(message), { status, statusCode: status, expose: true, code });

export const MONEY_FILTER = {
  isActive: { $ne: false },
  isGroup: { $ne: true },
  $or: [
    /* Ticked, and on the balance sheet: an ASSET, or a LIABILITY for a cash-credit / overdraft account.
       An account ticked but typed INCOME is left out — Finance › Chart of accounts › Standard accounts retypes it. */
    { isBank: true, type: { $in: ['ASSET', 'LIABILITY'] } },
    { type: 'ASSET', name: /bank|cash|current a\/c|savings/i },
    { type: 'ASSET', code: { $in: ['1000', '1010', '1020', '1100', '1110', '1120'] } },
  ],
};

export async function moneyAccounts(session = null) {
  return M('Account').find(MONEY_FILTER).select('code name type isBank').sort({ code: 1 }).session(session).lean();
}

/**
 * The account a receipt or payment posts to. `chosen` is what the user picked
 * (may be empty). Throws 400 ACCOUNT when it is not a money account, or when
 * nothing was picked and there is more than one to choose from.
 */
export async function resolveMoneyAccount(chosen, { session = null, purpose = 'the money moved through' } = {}) {
  const list = await moneyAccounts(session);
  if (chosen) {
    const hit = list.find((a) => S(a._id) === S(chosen));
    if (!hit) throw E(400, 'That account is not a bank or cash account. Tick "Cash or bank account" on it in Finance › Chart of accounts, or choose another.', 'ACCOUNT');
    return hit;
  }
  if (list.length === 1) return list[0];
  if (!list.length) throw E(400, 'There is no bank or cash account. Add one in Finance › Chart of accounts and tick "Cash or bank account".', 'ACCOUNT');
  throw E(400, `Choose the bank or cash account ${purpose}.`, 'ACCOUNT');
}

export default { MONEY_FILTER, moneyAccounts, resolveMoneyAccount };
