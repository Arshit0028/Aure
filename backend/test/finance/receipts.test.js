import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settle } from '../../src/services/customerReceipts.js';

const invoices = [
  { _id: 'i1', number: 'INV/2026/00002', outstanding: 106200 },
  { _id: 'i2', number: 'INV/2026/00016', outstanding: 250000 },
];

test('oldest first: ₹2,00,000 settles INV-00002 fully and ₹93,800 of INV-00016', () => {
  const s = settle({ amount: 200000, invoices, autoAllocate: true });
  assert.deepEqual(s.allocations, [{ invoice: 'i1', amount: 106200 }, { invoice: 'i2', amount: 93800 }]);
  assert.deepEqual([s.allocated, s.onAccount], [200000, 0]);
});

test('more than the invoices owe stays on account as an advance', () => {
  const s = settle({ amount: 400000, invoices, autoAllocate: true });
  assert.deepEqual([s.allocated, s.onAccount], [356200, 43800]);
});

test('refused: zero, an invoice over-settled, a stranger invoice, allocations beyond the amount, an invoice twice', () => {
  assert.throws(() => settle({ amount: 0, invoices }), (e) => e.code === 'AMOUNT');
  assert.throws(() => settle({ amount: 200000, allocations: [{ invoice: 'i1', amount: 106201 }], invoices }), (e) => e.code === 'OVER_ALLOCATED');
  assert.throws(() => settle({ amount: 1000, allocations: [{ invoice: 'other', amount: 10 }], invoices }), (e) => e.code === 'BAD_INVOICE');
  assert.throws(() => settle({ amount: 1000, allocations: [{ invoice: 'i1', amount: 800 }, { invoice: 'i2', amount: 300 }], invoices }), (e) => e.code === 'OVER_RECEIPT');
  assert.throws(() => settle({ amount: 1000, allocations: [{ invoice: 'i1', amount: 100 }, { invoice: 'i1', amount: 100 }], invoices }), (e) => e.code === 'DUP_INVOICE');
});

/* ---------------- Quotation first: receipts against the accepted quotation ---------------- */
import { receiptJournalLines, quotationMoney } from '../../src/services/customerReceipts.js';

const acc = { bank: 'B', receivable: 'R1200', advance: 'A2600' };
const lines = (o) => receiptJournalLines({ number: 'RCPT/1', customer: 'C', mode: 'NEFT', referenceNo: 'UTR1', ...acc, ...o })
  .map((l) => [l.account, l.debit, l.credit, l.party || null]);

test('quotation advance: Dr bank · Cr 2600 Advances from customers (party: customer)', () => {
  assert.deepEqual(lines({ amount: 50000 }), [['B', 50000, 0, null], ['A2600', 0, 50000, 'C']]);
});

test('part settles an invoice already posted: that part credits 1200, the rest 2600', () => {
  assert.deepEqual(lines({ amount: 80000, settledNow: 30000 }), [['B', 80000, 0, null], ['R1200', 0, 30000, 'C'], ['A2600', 0, 50000, 'C']]);
});

test('fully against invoices, or an older receipt with no advance account: all to 1200 as before', () => {
  assert.deepEqual(lines({ amount: 30000, settledNow: 30000 }), [['B', 30000, 0, null], ['R1200', 0, 30000, 'C']]);
  assert.deepEqual(lines({ amount: 50000, advance: undefined }), [['B', 50000, 0, null], ['R1200', 0, 50000, 'C']]);
});

test('money on a quotation: partial receipts, drafts held back, cancelled ignored, order value wins', () => {
  const receipts = [
    { amount: 30000, status: 'POSTED', allocations: [{ amount: 10000, appliedAt: 1 }] },
    { amount: 20000, status: 'POSTED', allocations: [] },
    { amount: 15000, status: 'DRAFT' },
    { amount: 99999, status: 'CANCELLED' },
  ];
  const m = quotationMoney({ quotationValue: 100000, receipts });
  assert.deepEqual([m.contractValue, m.received, m.awaitingFinance, m.adjusted, m.advanceHeld, m.balanceReceivable, m.recordable, m.paymentStatus],
    [100000, 50000, 15000, 10000, 40000, 50000, 35000, 'PARTLY_RECEIVED']);
  /* The order was amended up to 1,20,000: that is what is left to receive against. */
  const o = quotationMoney({ quotationValue: 100000, orderValue: 120000, receipts });
  assert.deepEqual([o.contractValue, o.balanceReceivable, o.recordable], [120000, 70000, 55000]);
});

test('payment status: nothing yet, then fully received (round-off tolerated)', () => {
  assert.equal(quotationMoney({ quotationValue: 1000, receipts: [] }).paymentStatus, 'NOT_RECEIVED');
  assert.equal(quotationMoney({ quotationValue: 1000, receipts: [{ amount: 999.6, status: 'POSTED' }] }).paymentStatus, 'FULLY_RECEIVED');
  assert.equal(quotationMoney({ quotationValue: 1000, receipts: [{ amount: 1000, status: 'DRAFT' }] }).recordable, 0);
});
