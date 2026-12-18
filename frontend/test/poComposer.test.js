import { test } from "node:test";
import assert from "node:assert/strict";
import { filterRequisitions, requisitionPage } from "../src/pages/purchase/poComposer.js";

const groups = Array.from({ length: 13 }, (_, n) => ({
  item: { _id: String(n), sku: `P-${n}`, name: n === 5 ? "Surge protection device" : `Item ${n}`, hsnSac: n === 8 ? "853690" : "", uom: "NOS" },
  lines: [{ materialRequestNumber: `PR-${100+n}`, workOrderNumber: `WO-${200+n}`, uomCode: "NOS", open: n+1 }],
  approvedSuppliers: n % 2 === 0 ? ["A"] : ["B"],
}));

test("search matches text, SKU, HSN and requisition/work-order reference across all pages", () => {
  assert.deepEqual(filterRequisitions(groups, { query: "SURGE p-5" }), [groups[5]]);
  assert.deepEqual(filterRequisitions(groups, { query: "  WO-211  pr-111 " }), [groups[11]]);
  assert.deepEqual(filterRequisitions(groups, { query: "853690" }), [groups[8]]);
  assert.deepEqual(filterRequisitions(groups, { query: "no such item" }), []);
});

test("selected filtering does not alter allocations, including those on another page", () => {
  const picked = { "1": { alloc: { a: "1.25" } }, "12": { alloc: { b: "5" } } };
  const before = structuredClone(picked);
  assert.deepEqual(filterRequisitions(groups, { mode: "selected", picked }), [groups[1], groups[12]]);
  assert.deepEqual(filterRequisitions(groups, { query: "P-5", picked }), [groups[5]]);
  assert.deepEqual(picked, before);
  assert.equal(groups[12].lines[0].open, 13);
});

test("supplier approved is display-only; all and selected still show other suppliers' items", () => {
  assert.deepEqual(filterRequisitions(groups, { mode: "approved", supplier: "B" }), groups.filter((g) => g.approvedSuppliers.includes("B")));
  assert.deepEqual(filterRequisitions(groups, { mode: "approved" }), groups);
  assert.deepEqual(filterRequisitions(groups, { mode: "selected", supplier: "B", picked: { "0": {} } }), [groups[0]]);
});

test("pagination limits results, covers every item and clamps after shrinking", () => {
  const a = requisitionPage(groups, 0), b = requisitionPage(groups, 1), c = requisitionPage(groups, 2);
  assert.deepEqual([...a.rows, ...b.rows, ...c.rows], groups);
  assert.equal(a.pageCount, 3);
  assert.equal(c.start, 12);
  assert.equal(c.end, 13);
  assert.deepEqual(requisitionPage(groups.slice(0, 1), 8).rows, [groups[0]]);
  assert.deepEqual(requisitionPage([], 2), { page: 0, pageCount: 1, start: 0, end: 0, rows: [] });
});
