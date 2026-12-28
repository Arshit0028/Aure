import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { billEvidence, paise, settlement } from '../../src/services/procurement/paymentAmounts.js';
import { validatePayment, applyPaymentAllocations } from '../../src/services/procurementDesk.js';

const invoice = () => ({ _id: 'bill', number: 'VB-1', supplier: 'vendor', status: 'POSTED',
  grandTotal: 980986, amountPaid: 0, outstanding: 980986 });
const payment = amount => ({ supplier: 'vendor', amount, allocations: [{ bill: 'bill', amount }] });

function fixture(t, bill) {
  const old = mongoose.models.VendorBill;
  t.after(() => {
    if (old) mongoose.models.VendorBill = old;
    else delete mongoose.models.VendorBill;
  });
  mongoose.models.VendorBill = {
    find() { return { select() { return this; }, session() { return this; }, lean: async () => [{ ...bill }] }; },
    async updateOne(filter, update, options) {
      assert.equal(options.session, 'transaction');
      if (!Object.entries(filter).every(([key, value]) => bill[key] === value)) return { modifiedCount: 0 };
      Object.assign(bill, update.$set);
      return { modifiedCount: 1 };
    },
  };
}

test('two instalments leave one paise before final closure', async t => {
  const bill = invoice();
  fixture(t, bill);
  for (const [amount, expected, remaining] of [[300000.05,980986,680985.95],[680985.94,680985.95,0.01],[0.01,0.01,0]]) {
    const pay = payment(amount);
    const verified = await validatePayment(pay);
    await applyPaymentAllocations(pay, 'transaction', verified, expected);
    assert.equal(bill.outstanding, remaining);
    assert.equal(paise(bill.amountPaid) + paise(bill.outstanding), paise(bill.grandTotal));
    assert.equal(bill.status, remaining ? 'POSTED' : 'CLOSED');
    assert.equal(Boolean(bill.paidAt), !remaining);
  }
  await assert.rejects(validatePayment(payment(0.01)), /closed/);
});

test('rejects stale balance and concurrent writes even if enough remains', async t => {
  const bill = invoice();
  fixture(t, bill);
  const pay = payment(100);
  const checked = await validatePayment(pay);
  await assert.rejects(applyPaymentAllocations(pay, 'transaction', checked, 980985), /changed/);
  bill.amountPaid = 50;
  bill.outstanding -= 50;
  await assert.rejects(applyPaymentAllocations(pay, 'transaction', checked, 980986), /changed/);
  assert.equal(bill.amountPaid, 50);
});

test('no silent rounding, duplicate allocation, overpayment or cross-supplier payment', async t => {
  const bill = invoice();
  fixture(t, bill);
  for (const v of [0, -1, 1.005, '1e3', '3.141', '', Infinity, NaN, true, 980986.01]) {
    await assert.rejects(validatePayment(payment(v)));
  }
  await assert.rejects(validatePayment({ ...payment(10), supplier: 'other' }), /another supplier/);
  await assert.rejects(validatePayment({ ...payment(10), amount: 9.99 }), /more than/);
  await assert.rejects(validatePayment({ ...payment(10), amount: 20, allocations: [...payment(10).allocations, ...payment(10).allocations] }), /twice/);
  await assert.rejects(validatePayment({ ...payment(10), allocations: payment(-1).allocations }));
  assert.equal((await validatePayment({ ...payment(0.1), amount: 0.3 })).onAccount, 0.2);
  assert.throws(() => settlement({ ...bill, amountPaid: 1 }, 100), /reconcile/);
  assert.equal(settlement({ grandTotal: 0.3, amountPaid: 0.1, outstanding: 0.3 - 0.1 }, 0.2).outstanding, 0);
});

test('proof must belong to the selected bill and uploader', async () => {
  const id = 'a'.repeat(24);
  const FileAsset = { countDocuments: q => ({ session: () =>
    Number(q.entityType === 'VendorBill' && q.entityId === 'bill' && q.uploadedBy === 'accounts' && q.category === 'vendor-bills' && q._id.$in.includes(id)) }) };
  const args = { FileAsset, billId: 'bill', userId: 'accounts', ids: [id] };
  assert.deepEqual(await billEvidence(args), [id]);
  for (const override of [{ billId: 'other' }, { userId: 'other' }, { ids: [id, id] }, { ids: ['invalid'] }]) {
    await assert.rejects(billEvidence({ ...args, ...override }));
  }
});
