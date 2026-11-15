import mongoose from 'mongoose';
import { notFound, badRequest } from '../utils/errors.js';

/**
 * One party's account, the way an accountant reads it: every entry against that customer or
 * supplier in date order, with a running balance, and a statement of whether it ties to the
 * documents.
 *
 * The ERP already held all of this — every receivable and payable line of every journal carries
 * the party it belongs to — but nothing read it party by party. The ledger report showed one
 * ACCOUNT, so "Trade receivables" mixed every customer into a single running balance, and the only
 * per-customer figure anywhere was a total. There was no statement of account to send a customer
 * for confirmation, and no way to see how a balance was arrived at.
 *
 * It reads; it posts nothing. The balance it shows is the posted ledger, not a figure of its own:
 *
 *   debtor   (Customer, Trade receivables 1200)  debit − credit, so a positive balance is owed to us
 *   creditor (Supplier, Trade payables 2000)     credit − debit, so a positive balance is owed by us
 *
 * The tie-out at the end is the point of it. A party's ledger should equal their open documents —
 * invoices less receipts, or bills less payments. Where it does not, the difference is shown and
 * named rather than hidden, because the usual reason is a balance brought in by journal (an opening
 * balance from the previous system), which the documents do not know about.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const SIDES = {
  Customer: {
    control: '1200',
    master: 'Customer',
    /* A debtor's balance rises with a debit (an invoice) and falls with a credit (a receipt). */
    sign: 1,
    documents: [
      { model: 'SalesInvoice', label: 'Tax invoice', party: 'customer', date: 'date', open: 'outstanding', total: 'grandTotal' },
      { model: 'CustomerReceipt', label: 'Receipt', party: 'customer', date: 'date', total: 'amount' },
    ],
  },
  Supplier: {
    control: '2000',
    master: 'Supplier',
    /* A creditor's balance rises with a credit (a bill) and falls with a debit (a payment). */
    sign: -1,
    documents: [
      { model: 'VendorBill', label: 'Supplier invoice', party: 'supplier', date: 'date', open: 'outstanding', total: 'grandTotal' },
      { model: 'SupplierPayment', label: 'Payment', party: 'supplier', date: 'date', total: 'amount' },
    ],
  },
};

const dayStart = (v) => { const d = new Date(`${String(v).slice(0, 10)}T00:00:00.000Z`); return Number.isNaN(d.getTime()) ? null : d; };
const dayEnd = (v) => { const d = new Date(`${String(v).slice(0, 10)}T23:59:59.999Z`); return Number.isNaN(d.getTime()) ? null : d; };

/**
 * `partyType` is 'Customer' or 'Supplier'; `from`/`to` are optional yyyy-mm-dd.
 * Entries before `from` are added up into the opening balance, so the running balance is right
 * whatever window is asked for.
 */
export async function partyLedger({ partyType, partyId, from, to } = {}) {
  const side = SIDES[partyType];
  if (!side) throw badRequest("Ask for a 'Customer' or a 'Supplier'.");
  if (!mongoose.isValidObjectId(String(partyId))) throw notFound(`${partyType} not found.`);

  const party = await M(side.master).findById(partyId).select('code name gstin phone email paymentTermDays creditLimit creditHold outstanding').lean();
  if (!party) throw notFound(`${partyType} not found.`);
  const control = await M('Account').findOne({ code: side.control }).select('code name type').lean();
  if (!control) throw badRequest(`The chart of accounts has no ${partyType === 'Customer' ? 'Trade receivables (1200)' : 'Trade payables (2000)'}. Add it with Finance › Chart of accounts › Standard accounts.`);

  const fromAt = from ? dayStart(from) : null;
  const toAt = to ? dayEnd(to) : null;

  /* Every posted journal that touches this party on the control account. */
  const entries = await M('JournalEntry').find({
    status: 'POSTED',
    lines: { $elemMatch: { account: control._id, party: partyId } },
    ...(toAt ? { date: { $lte: toAt } } : {}),
  }).select('number date type narration referenceType referenceNumber lines').sort({ date: 1, number: 1 }).lean();

  let opening = 0;
  const rows = [];
  for (const je of entries) {
    const mine = (je.lines || []).filter((l) => S(l.account) === S(control._id) && S(l.party) === S(partyId));
    for (const l of mine) {
      const debit = r2(l.debit);
      const credit = r2(l.credit);
      const move = r2(side.sign * (debit - credit));
      if (fromAt && new Date(je.date) < fromAt) { opening = r2(opening + move); continue; }
      rows.push({
        date: je.date,
        journal: { number: je.number, type: je.type },
        document: je.referenceType ? { type: je.referenceType, number: je.referenceNumber || null } : null,
        narration: l.narration || je.narration || null,
        debit, credit, movement: move,
      });
    }
  }
  let running = opening;
  for (const r of rows) { running = r2(running + r.movement); r.balance = running; }
  const closing = running;

  /* The documents, for the tie-out and so the statement shows what is still open. */
  const documents = {};
  let documentBalance = 0;
  for (const d of side.documents) {
    const model = M(d.model);
    if (!model) { documents[d.model] = []; continue; }
    const q = { [d.party]: partyId, status: { $in: ['POSTED', 'PARTIAL', 'CLOSED'] }, ...(toAt ? { [d.date]: { $lte: toAt } } : {}) };
    const list = await model.find(q).select(`number ${d.date} ${d.total} ${d.open || ''} amountPaid allocations status dueDate`).sort({ [d.date]: 1 }).lean();
    documents[d.model] = list.map((x) => ({
      label: d.label, number: x.number, date: x[d.date], status: x.status,
      total: r2(x[d.total]), outstanding: d.open ? r2(x[d.open]) : null, dueDate: x.dueDate || null,
      unapplied: d.open ? null : r2(Number(x[d.total] || 0) - (x.allocations || []).reduce((t, a) => t + Number(a.amount || 0), 0)),
    }));
    if (d.open) documentBalance = r2(documentBalance + list.reduce((t, x) => t + Number(x[d.open] || 0), 0));
    else documentBalance = r2(documentBalance - list.reduce((t, x) => t + Math.max(0, Number(x[d.total] || 0) - (x.allocations || []).reduce((s, a) => s + Number(a.amount || 0), 0)), 0));
  }

  const difference = r2(closing - documentBalance);
  return {
    party: { _id: party._id, type: partyType, code: party.code, name: party.name, gstin: party.gstin || null, phone: party.phone || null, email: party.email || null, paymentTermDays: party.paymentTermDays ?? null, creditLimit: party.creditLimit ?? null, creditHold: Boolean(party.creditHold), masterOutstanding: r2(party.outstanding) },
    control: { code: control.code, name: control.name },
    period: { from: from || null, to: to || null },
    opening: r2(opening),
    rows,
    closing,
    documents,
    tieOut: {
      ledger: closing,
      documents: documentBalance,
      difference,
      /* Said in words, because a difference almost always has one of two causes. */
      note: Math.abs(difference) < 0.02
        ? 'The ledger agrees with the open documents.'
        : `The ledger is ${difference > 0 ? 'above' : 'below'} the open documents by ${Math.abs(difference)}. A balance brought in by journal — an opening balance from a previous system — is in the ledger but not in any document, which is the usual reason.`,
    },
  };
}

/** Every party with a balance, for the list the ledger is opened from. */
export async function partyBalances({ partyType, search, limit = 200 } = {}) {
  const side = SIDES[partyType];
  if (!side) throw badRequest("Ask for a 'Customer' or a 'Supplier'.");
  const control = await M('Account').findOne({ code: side.control }).select('_id').lean();
  const q = {};
  if (search) {
    const rx = new RegExp(String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    q.$or = [{ name: rx }, { code: rx }];
  }
  const parties = await M(side.master).find(q).select('code name outstanding creditHold').sort({ name: 1 }).limit(Math.min(Number(limit) || 200, 500)).lean();

  /* One pass over the posted journals: the ledger balance of every party at once. */
  const byParty = new Map();
  if (control) {
    const entries = await M('JournalEntry').find({ status: 'POSTED', 'lines.account': control._id }).select('lines').lean();
    for (const je of entries) {
      for (const l of je.lines || []) {
        if (S(l.account) !== S(control._id) || !l.party) continue;
        const k = S(l.party);
        byParty.set(k, r2((byParty.get(k) || 0) + side.sign * (Number(l.debit || 0) - Number(l.credit || 0))));
      }
    }
  }
  const rows = parties.map((p) => ({
    _id: p._id, code: p.code, name: p.name, creditHold: Boolean(p.creditHold),
    ledger: r2(byParty.get(S(p._id)) || 0),
    master: r2(p.outstanding),
    difference: r2((byParty.get(S(p._id)) || 0) - Number(p.outstanding || 0)),
  })).filter((r) => Math.abs(r.ledger) > 0.005 || Math.abs(r.master) > 0.005);
  return {
    rows,
    totals: {
      ledger: r2(rows.reduce((t, r) => t + r.ledger, 0)),
      master: r2(rows.reduce((t, r) => t + r.master, 0)),
    },
  };
}

export default { partyLedger, partyBalances };
