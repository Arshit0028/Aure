import test from 'node:test';
import assert from 'node:assert/strict';
import { inquiryQuoteProblems, isFullInquiryOrder } from '../../src/services/inquiryQuotationPolicy.js';
const inquiry = { customer: 'c', lines: [{ _id: 'i', product: 'p', quantity: 2, description: 'Product', costingRequest: 'cost', costingVersion: 1, minimumPrice: 90 }] };
const line = { _id: 'q', inquiryLine: 'i', item: 'p', quantity: 2, rate: 100, costingRequest: 'cost', costingVersion: 1 };
const quote = { customer: 'c', lines: [line] };
test('inquiry quotation rejects wrong customer, item, quantity, costing and floor', () => {
  assert.deepEqual(inquiryQuoteProblems(inquiry, quote), []);
  assert.ok(inquiryQuoteProblems(inquiry, {...quote, customer:'other'}).length);
  for (const patch of [{ item:'x' },{ quantity:1 },{ costingVersion:2 },{ discountPercent:20 },{ inquiryLine:'bad' }]) assert.ok(inquiryQuoteProblems(inquiry, {...quote,lines:[{...line,...patch}]}).length);
  assert.ok(inquiryQuoteProblems(inquiry, {...quote,lines:[line,line]}).length);
});
test('only full linked order; standalone quotation policy unchanged', () => {
  assert.equal(isFullInquiryOrder({takesAll:true,lines:[{quotationLine:'q',quantity:2}]},quote),true);
  assert.equal(isFullInquiryOrder({takesAll:false,lines:[{quotationLine:'q',quantity:1}]},quote),false);
});
