import { badRequest, conflict } from '../../utils/errors.js';

// The existing schema stores INR as Number. Only accept values that survive a paise round trip.
export function paise(value, label = 'Amount') {
  const raw = String(value).trim();
  if (!['number', 'string'].includes(typeof value) || !/^\d+(?:\.\d{1,2})?$/.test(raw)) {
    throw badRequest(`${label} must be a non-negative rupee amount with at most two decimal places.`);
  }
  const [whole, fraction = ''] = raw.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents > 2 ** 52 || Math.round((cents / 100) * 100) !== cents) {
    throw badRequest(`${label} is outside the supported range.`);
  }
  return cents;
}

// Earlier postings used floating-point increments. Allow only machine noise in stored balances.
export function storedPaise(value) {
  if (!Number.isFinite(value)) throw conflict('Missing bill balance. Reconcile the bill before posting.');
  const units = Math.round(value * 100);
  if (Math.abs(value * 100 - units) > 0.0001) throw conflict('Fractional paise on bill. Reconcile before posting.');
  return paise(units / 100, 'Stored amount');
}

export function settlement(bill, amount, expected) {
  const due = storedPaise(bill.outstanding);
  const paid = storedPaise(bill.amountPaid);
  const part = paise(amount);
  if (expected !== undefined && paise(expected) !== due) throw conflict('Outstanding changed. Refresh and review the remaining payable.');
  if (paid + due !== storedPaise(bill.grandTotal)) throw conflict('Paid and outstanding do not reconcile to the bill total.');
  if (!part || part > due) throw conflict('Payment must be positive and within the remaining payable.');
  return { amountPaid: (paid + part) / 100, outstanding: (due - part) / 100,
    ...(part === due ? { status: 'CLOSED', paidAt: new Date() } : {}) };
}

export async function billEvidence({ ids, billId, userId, FileAsset, session = null }) {
  if (!billId || !userId || !Array.isArray(ids) || ids.length > 50 || ids.some(id => typeof id !== 'string' || !/^[a-f0-9]{24}$/i.test(id))) {
    throw badRequest('Invalid payment evidence.');
  }
  const found = await FileAsset.countDocuments({ _id: { $in: ids }, entityType: 'VendorBill', entityId: billId,
    category: 'vendor-bills', uploadedBy: userId }).session(session);
  if (found !== ids.length) throw badRequest('Attach evidence uploaded to this bill by you.');
  return ids;
}
