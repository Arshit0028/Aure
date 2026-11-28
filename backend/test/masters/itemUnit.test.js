import test from "node:test";
import assert from "node:assert/strict";

import { unitTargets } from "../../src/services/itemUnit.js";

/*
 * Round 112: changing an item's unit on the Item Master carries it to every document line of the
 * item. Which documents carry a unit is read from the models — these pin the ones that must be
 * there, so a model change that drops one (or a new line type without an item reference) shows up.
 */
test("every document that keeps a unit next to an item is found", async () => {
  const t = await unitTargets();
  const keys = new Set(t.map((x) => `${x.model}${x.array ? `.${x.array}` : ""}`));
  for (const k of [
    "MaterialRequest.lines", "Rfq.lines", "SupplierQuotation.lines", "PurchaseOrder.lines", "VendorBill.lines",
    "GateEntry.lines", "StockMovement.lines", "Bom", "Bom.components", "WorkOrder.components",
    "MaterialIssue.lines", "MroIssue.lines", "GatePass.lines", "StoreRequisition.lines",
    "Quotation.lines", "SalesOrder.lines", "SalesInvoice.lines", "CreditNote.lines", "ProformaInvoice.lines",
    "Shipment.lines", "DeliveryChallan.lines", "PurchaseComparison.lines", "OrderInquiry.lines", "CostingRequest",
  ]) assert.ok(keys.has(k), `${k} is covered`);
});

test("the item itself, and measurement units on quality checks, are not targets", async () => {
  const t = await unitTargets();
  assert.ok(!t.some((x) => x.model === "Item"), "the item is changed on its own, not as a document");
  assert.ok(!t.some((x) => x.model === "InspectionPlan" || x.model === "Inspection"), "mm / kV on inspections are not item units");
});

test("units kept as text are updated as text, units on the unit master as references", async () => {
  const t = await unitTargets();
  const kind = (m, a) => t.find((x) => x.model === m && x.array === a)?.kind;
  assert.equal(kind("Shipment", "lines"), "text");
  assert.equal(kind("DeliveryChallan", "lines"), "text");
  assert.equal(kind("PurchaseOrder", "lines"), "ref");
  assert.equal(kind("Bom", null), "ref");
  assert.ok(t.every((x) => x.label && !/^[A-Z][a-z]+[A-Z]/.test(x.label)), "every document type has a readable label");
});
