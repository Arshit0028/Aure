import test from "node:test";
import assert from "node:assert/strict";
import { invoiceLines, receiptRows } from "../src/components/receiptLines.js";

const po = [1,6,40,0,0,0,4,0,0,0,10,10,10,2,0].map((outstandingQty, i) =>
  ({ _id: String(i + 1), outstandingQty }));

test("partial delivery shows all 15 lines in PO order with eight countable balances", () => {
  const gate = po.filter(l => l.outstandingQty).reverse().map(l =>
    ({ _id: "gate" + l._id, purchaseOrderLine: l._id, toCount: l.outstandingQty }));
  const rows = receiptRows(po, gate);
  assert.equal(rows.length, 15);
  assert.equal(rows.filter(r => r.line).length, 8);
  assert.equal(rows[6].line.toCount, 4);
  assert.equal(rows[3].line, null);
  assert.equal(rows.reduce((n,r) => n + (r.line?.toCount || 0), 0), 83);
});

test("blank and zero quantities never reserve the entire order", () => {
  assert.deepEqual(invoiceLines(po, {}), []);
  assert.deepEqual(invoiceLines(po, {1: "", 2: "0", 7: "2"}), [{purchaseOrderLine: "7", documentQty: 2}]);
  for (const qty of [{7: 5},{4: 1},{2: -1},{1: "abc"}]) assert.throws(() => invoiceLines(po, qty));
});

test("duplicate materials and legacy gate lines keep their own identifiers", () => {
  const lines = [{_id:"A",item:"X",purchaseOrderLine:"2"},{_id:"B",item:"X",purchaseOrderLine:"1"},{_id:"C"}];
  assert.deepEqual(receiptRows(po.slice(0,2), lines).map(r => r.line._id), ["B","A","C"]);
  assert.equal(receiptRows([], lines).length, 3);
});
