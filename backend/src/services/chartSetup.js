import mongoose from 'mongoose';
import { recordAudit } from './audit.js';

/**
 * The standard chart of accounts, set up without touching what is there.
 *
 * Postings look accounts up by code — a sale credits 4000 and 2200 and debits
 * 1200, a vendor bill debits 1300 / 1400 and credits 2000, a receipt credits
 * 1200 — so a chart without those codes stops every posting with "the chart of
 * accounts has no …". This creates the codes that are missing and nothing else:
 *
 *   - an existing code is never renamed, retyped or moved (its name may differ);
 *   - nothing is deleted;
 *   - running it twice changes nothing the second time.
 *
 * Bank and cash accounts must be an ASSET (a cash-credit / overdraft account may
 * be a LIABILITY). One created as INCOME would put every receipt on the income
 * side. Such an account is retyped only when asked, and only while nothing has
 * been posted to it; one with postings is reported for a correcting journal.
 */
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id || v || '');
const MONEY_TYPES = ['ASSET', 'LIABILITY'];
const BANKISH = /\bbank\b|\bcash\b|current a\/c|savings|\bsbi\b|\bhdfc\b|\bicici\b|\baxis\b|\bpnb\b|\bkotak\b|\bcanara\b|\bbaroda\b|\byes bank\b|\bidbi\b|\bunion bank\b/i;

/** code, name, type, extra, and whether postings depend on it. */
export const STANDARD_CHART = [
  ['1000', 'Cash in hand', 'ASSET', { isBank: true }, true],
  ['1200', 'Trade receivables (debtors)', 'ASSET', {}, true],
  ['1300', 'Inventory (raw material, WIP, finished goods)', 'ASSET', {}, true],
  ['1400', 'Input tax credit (GST)', 'ASSET', { taxTag: 'GST_INPUT' }, true],
  ['1410', 'TDS receivable', 'ASSET', { taxTag: 'TDS_RECEIVABLE' }, false],
  ['1500', 'Plant and machinery', 'ASSET', {}, false],
  ['1510', 'Furniture and fixtures', 'ASSET', {}, false],
  ['1520', 'Vehicles', 'ASSET', {}, false],
  ['1530', 'Computers and office equipment', 'ASSET', {}, false],
  ['1600', 'Security deposits', 'ASSET', {}, false],
  ['1700', 'Advances to suppliers', 'ASSET', {}, false],
  ['2000', 'Trade payables (creditors)', 'LIABILITY', {}, true],
  ['2200', 'Output tax payable (GST)', 'LIABILITY', { taxTag: 'GST_OUTPUT' }, true],
  ['2300', 'Salaries and wages payable', 'LIABILITY', {}, false],
  ['2400', 'TDS payable', 'LIABILITY', { taxTag: 'TDS' }, false],
  ['2500', 'PF / ESI payable', 'LIABILITY', {}, false],
  ['2600', 'Advances from customers', 'LIABILITY', {}, false],
  ['2700', 'Borrowings', 'LIABILITY', {}, false],
  ['3000', 'Capital', 'EQUITY', {}, false],
  ['3100', 'Retained earnings', 'EQUITY', {}, false],
  ['4000', 'Sales revenue', 'INCOME', {}, true],
  ['4100', 'Scrap sales', 'INCOME', {}, false],
  ['4200', 'Other income', 'INCOME', {}, false],
  ['5000', 'Cost of materials consumed', 'EXPENSE', {}, false],
  ['5100', 'Wages and direct labour', 'EXPENSE', {}, false],
  ['5200', 'Factory overheads', 'EXPENSE', {}, false],
  /* Service purchase orders (job work, installation, testing …) are booked here, not to inventory. */
  ['5250', 'Job work and service charges', 'EXPENSE', {}, false],
  ['5300', 'Repairs and maintenance', 'EXPENSE', {}, false],
  ['5400', 'Freight outward', 'EXPENSE', {}, false],
  ['5500', 'Administrative expenses', 'EXPENSE', {}, false],
  ['5600', 'Power and fuel', 'EXPENSE', {}, false],
  ['5700', 'Rent', 'EXPENSE', {}, false],
  ['5800', 'Bank charges', 'EXPENSE', {}, false],
  ['5900', 'Depreciation', 'EXPENSE', {}, false],
];

async function postedCount(accountId) {
  return M('JournalEntry').countDocuments({ 'lines.account': accountId }).setOptions({ skipPlantScope: true });
}

/** What would change. Writes nothing. */
export async function planChart() {
  const existing = await M('Account').find({}).select('code name type isBank isGroup currentBalance').lean();
  const byCode = new Map(existing.map((a) => [String(a.code).trim().toUpperCase(), a]));
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const accounts = STANDARD_CHART.map(([code, name, type, extra, required]) => {
    const have = byCode.get(code);
    const similar = have ? null : existing.find((a) => norm(a.name) && (norm(a.name).includes(norm(name).slice(0, 10)) || norm(name).includes(norm(a.name))));
    return {
      code, name, type, required, isBank: Boolean(extra.isBank),
      action: have ? 'EXISTS' : 'CREATE',
      existing: have ? { code: have.code, name: have.name, type: have.type, typeDiffers: have.type !== type } : null,
      similar: similar ? { code: similar.code, name: similar.name, type: similar.type } : null,
    };
  });
  /* Bank / cash accounts on the wrong side of the books. Only an account ticked "Cash or bank
     account" is ever retyped; an unticked asset that is plainly a bank account is only ticked.
     Names like "Bank charges" or "Bank loan" are expenses / borrowings and are left alone. */
  const NOT_MONEY = /charge|interest|commission|fee|loan|borrow|overdraft limit|guarantee/i;
  const bankIssues = [];
  for (const a of existing) {
    if (a.isGroup) continue;
    const wrongType = a.isBank && !MONEY_TYPES.includes(a.type);
    const notTicked = !a.isBank && a.type === 'ASSET' && BANKISH.test(a.name || '') && !NOT_MONEY.test(a.name || '');
    if (!wrongType && !notTicked) continue;
    const posted = wrongType ? await postedCount(a._id) : 0;
    bankIssues.push({
      _id: a._id, code: a.code, name: a.name, type: a.type, isBank: Boolean(a.isBank), posted,
      problem: wrongType ? `ticked as a bank / cash account but typed ${a.type} — it must be an ASSET` : 'looks like a bank / cash account but is not ticked',
      fix: wrongType ? (posted ? 'NEEDS_JOURNAL' : 'RETYPE') : 'TICK',
      fixText: wrongType
        ? (posted ? `${posted} journal line(s) already use it — correct with a journal, then retype` : 'set to ASSET (nothing posted to it yet)')
        : 'tick "Cash or bank account" so it can take receipts and payments',
    });
  }
  return {
    accounts, bankIssues,
    summary: {
      create: accounts.filter((a) => a.action === 'CREATE').length,
      exists: accounts.filter((a) => a.action === 'EXISTS').length,
      requiredMissing: accounts.filter((a) => a.required && a.action === 'CREATE').map((a) => a.code),
      bankFixable: bankIssues.filter((b) => b.fix !== 'NEEDS_JOURNAL').length,
      bankBlocked: bankIssues.filter((b) => b.fix === 'NEEDS_JOURNAL').length,
    },
  };
}

/**
 * Creates the missing standard accounts (insert-only, by code) and, when
 * fixBanks is true, retypes bank accounts that have nothing posted.
 */
export async function applyChart({ actor, fixBanks = false } = {}) {
  const plan = await planChart();
  const created = [];
  for (const a of plan.accounts.filter((x) => x.action === 'CREATE')) {
    const def = STANDARD_CHART.find((d) => d[0] === a.code);
    const res = await M('Account').updateOne(
      { code: a.code },
      { $setOnInsert: { code: a.code, name: def[1], type: def[2], ...def[3], isGroup: false, isActive: true, openingBalance: 0, currentBalance: 0, createdBy: actor?._id } },
      { upsert: true },
    );
    if (res.upsertedCount) created.push(`${a.code} ${def[1]}`);
  }
  const retyped = [];
  if (fixBanks) {
    for (const b of plan.bankIssues.filter((x) => x.fix === 'RETYPE')) {
      /* Re-checked at the moment of change: still ticked, still the wrong type, still nothing posted. */
      if (await postedCount(b._id)) continue;
      const res = await M('Account').updateOne({ _id: b._id, isBank: true, type: { $nin: MONEY_TYPES } }, { $set: { type: 'ASSET', updatedBy: actor?._id } });
      if (res.modifiedCount) retyped.push(`${b.code} ${b.name} (${b.type} → ASSET)`);
    }
    for (const b of plan.bankIssues.filter((x) => x.fix === 'TICK')) {
      const res = await M('Account').updateOne({ _id: b._id, type: 'ASSET', isBank: { $ne: true } }, { $set: { isBank: true, updatedBy: actor?._id } });
      if (res.modifiedCount) retyped.push(`${b.code} ${b.name} (ticked cash / bank)`);
    }
  }
  if (created.length || retyped.length) {
    await recordAudit({
      action: 'UPDATE', module: 'accounts', entityType: 'Account', actor,
      message: `Standard chart of accounts: created ${created.length}${created.length ? ` (${created.join(', ')})` : ''}${retyped.length ? `; bank accounts retyped: ${retyped.join(', ')}` : ''}`,
    }).catch(() => {});
  }
  return { created, retyped, plan: await planChart() };
}

/** Account create / update guard: money accounts on the balance sheet; no retyping once posted. */
export async function assertAccountChange({ before = null, after }) {
  const type = after.type ?? before?.type;
  const isBank = after.isBank ?? before?.isBank;
  if (isBank && !MONEY_TYPES.includes(type)) {
    throw Object.assign(new Error(`A bank or cash account is an ASSET (or a LIABILITY for a cash-credit / overdraft account), not ${type}.`), { status: 400, statusCode: 400, expose: true, code: 'ACCOUNT_TYPE' });
  }
  if (before && after.type && after.type !== before.type && await postedCount(before._id)) {
    throw Object.assign(new Error(`${before.code} ${before.name} already has postings — its type cannot change. Post a correcting journal to a new account instead.`), { status: 409, statusCode: 409, expose: true, code: 'ACCOUNT_POSTED' });
  }
  if (before && after.code && String(after.code).trim() !== String(before.code) && await postedCount(before._id)) {
    throw Object.assign(new Error(`${before.code} already has postings — its code cannot change.`), { status: 409, statusCode: 409, expose: true, code: 'ACCOUNT_POSTED' });
  }
}

export default { STANDARD_CHART, planChart, applyChart, assertAccountChange };
