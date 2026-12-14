import test from "node:test";
import assert from "node:assert/strict";
import { lineValue, orderTotals, initialLines, rateState, createBlockers, createBody, discountInput, repriceTotals, qtySource, inr, inrShort } from "../src/lib/boqOrderPricing.js";

/* Round 118 — the BOQ order screen's figures match what the server will total. */

test("a line's value: qty × rate less the discount, rounded to paise as the order does", () => {
  assert.equal(lineValue(492210.2, 7, 0), 3445471.4);
  assert.equal(lineValue(856036.9, 12, 14.5460590587), 8778207.2, "the discount is taken off the line's value, not each panel's rate");
  assert.equal(lineValue("", 3), 0);
});

test("order totals: gross, discount, net and the lines without a rate", () => {
  const t = orderTotals([{ rate: 10617148.6, quantity: 1 }, { rate: 856036.9, quantity: 12 }, { rate: 0, quantity: 1 }], 14.5460590587);
  assert.equal(t.gross, 20889591.4);
  assert.equal(t.unpriced, 1);
  assert.equal(t.units, 14);
  assert.equal(t.net, r(lineValue(10617148.6, 1, 14.5460590587) + lineValue(856036.9, 12, 14.5460590587)));
  assert.equal(t.discount, r(t.gross - t.net));
});
const r = (n) => Math.round(n * 100) / 100;

test("lines start ordered with the listed rate; a removed one off; a close match unconfirmed", () => {
  const s = initialLines([
    { sheet: "A", quantity: 7, price: { rate: 492210.2, how: "EXACT" } },
    { sheet: "B", quantity: 1, price: { rate: 1, how: "CLOSE" } },
    { sheet: "C", quantity: 1, price: { rate: 2, how: "EXACT", excluded: true } },
    { sheet: "D", quantity: 3, price: null },
  ]);
  assert.deepEqual(s.A, { include: true, quantity: 7, rate: "492210.2", confirmed: true });
  assert.equal(s.B.confirmed, false);
  assert.equal(s.C.include, false);
  assert.equal(s.D.rate, "");
});

test("where a rate came from", () => {
  const price = { rate: 660890.65, row: 66, how: "EXACT" };
  assert.equal(rateState({ rate: "660890.65" }, price).key, "LISTED");
  assert.equal(rateState({ rate: "650000" }, price).key, "TYPED");
  assert.equal(rateState({ rate: "" }, price).key, "NONE");
  assert.equal(rateState({ rate: "5", confirmed: false }, { rate: 5, row: 2, how: "CLOSE" }).key, "CLOSE");
  assert.equal(rateState({ rate: "5", confirmed: true }, { rate: 5, row: 2, how: "CLOSE" }).key, "LISTED");
});

test("what stops the order being created", () => {
  assert.deepEqual(createBlockers({ customer: "c", rows: [{ name: "X", state: { key: "LISTED" } }] }), []);
  const b = createBlockers({ customer: "", missingTypes: ["LDB"], rows: [{ name: "X", state: { key: "CLOSE" } }], badQty: ["Y"] });
  assert.equal(b.length, 4);
  assert.match(b[3], /Confirm the close price matches: X/);
  assert.deepEqual(createBlockers({ customer: "c", rows: [] }), ["Tick at least one panel."]);
});

test("the request body: a blank rate is null, the discount a number, quantities numbers", () => {
  const body = createBody({ head: { customer: "c" }, products: { LDB: "p" }, panels: [{ sheet: "A", quantity: 3 }, { sheet: "B", quantity: 1 }], lines: { A: { include: true, quantity: "3", rate: "1,000.50" }, B: { include: false, quantity: "", rate: "" } }, discountPercent: "14.5" });
  assert.deepEqual(body.lines, [{ sheet: "A", include: true, quantity: 3, rate: 1000.5 }, { sheet: "B", include: false, quantity: 1, rate: null }]);
  assert.equal(body.discountPercent, 14.5);
  assert.ok(Number.isNaN(discountInput("120")));
  assert.equal(discountInput(""), null);
});

test("re-pricing totals: before, after, lines that change", () => {
  const rows = [
    { lineId: "1", quantity: 7, current: { rate: 0, discountPercent: 0, value: 0 }, proposed: { rate: 492210.2, discountPercent: 0 } },
    { lineId: "2", quantity: 3, current: { rate: 660890.65, discountPercent: 0, value: 1982671.95 }, proposed: { rate: 660890.65, discountPercent: 0 } },
  ];
  assert.deepEqual(repriceTotals(rows), { before: 1982671.95, after: 5428143.35, changed: 1, delta: 3445471.4 });
  assert.equal(repriceTotals(rows, { 2: { rate: "650000" } }).changed, 2);
  assert.equal(repriceTotals(rows, {}, 10).changed, 2);
});

test("labels", () => {
  assert.equal(qtySource("RANGE").label, "Range");
  assert.equal(qtySource("DEFAULT").label, "Assumed 1");
  assert.equal(qtySource("SHEET").label, "Panel sheet");
  assert.equal(inrShort(216519829), "₹21.65 Cr");
  assert.equal(inrShort(856036.9), "₹8.56 L");
  assert.equal(inrShort(45373.1), `₹${(45373).toLocaleString("en-IN")}`);
  assert.equal(inr(214725474.85), `₹${(214725474.85).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
});
