import test from "node:test";
import assert from "node:assert/strict";
import XLSX from "xlsx";

import { groupFromText, groupOf } from "../../src/services/productCatalog.js";
import { shopfloorOf } from "../../src/services/shopfloors.js";
import { inspectBomSheet, parseWorkbook } from "../../src/services/bomIngest.js";

/* Round 113: a product's group, and so its shop floor, read from how people actually write it. */
test("the floor's own names and common spellings find the right group", () => {
  const letter = (t) => groupFromText(t)?.letter || null;
  assert.equal(letter("HT Panel"), "C");
  assert.equal(letter("LT Panel"), "D");
  assert.equal(letter("MV (HT) Panel"), "C");
  assert.equal(letter("LV (LT) Panels"), "D");
  assert.equal(letter("Distribution Transformer"), "A");
  assert.equal(letter("Transformers"), "A");
  assert.equal(letter("Busduct"), "E");
  assert.equal(letter("CSS"), "B");
  assert.equal(letter("Compact Sub-Station with transformer"), "B", "the specific group wins over 'transformer'");
  assert.equal(letter("Medical"), "F");
  assert.equal(letter("Powder coating"), "G");
  assert.equal(letter("Cable lugs"), null);
  assert.equal(letter(""), null);
});

test("a Group spec letter still wins; category and sub-category are read when it is missing", () => {
  assert.equal(groupOf({ specSheet: [{ label: "Group", value: "C – MV (HT) Panel" }], category: "Transformer" }).letter, "C");
  assert.equal(groupOf({ specSheet: [{ label: "Group", value: "HT Panel" }] }).letter, "C");
  assert.equal(groupOf({ category: "LT Panel" }).letter, "D");
  assert.equal(groupOf({ category: "Panels", subCategory: "HT Panel" }).letter, "C");
  assert.equal(groupOf({ category: "Spares" }).name, "Other");
});

test("the shop floor follows: HT Panel and LT Panel products land on their floors, not Other", () => {
  assert.equal(shopfloorOf({ category: "HT Panel" }).key, "HT_PANEL");
  assert.equal(shopfloorOf({ category: "LT Panel" }).key, "LT_PANEL");
  assert.equal(shopfloorOf({ category: "Distribution Transformer" }).key, "TRANSFORMER");
  assert.equal(shopfloorOf({ category: "Bus Duct" }).key, "BUS_DUCT");
  assert.equal(shopfloorOf(null).key, "OTHER");
});

/* Round 113: the BOM sheet read wherever its table starts, headings and totals set aside. */
const sheet = (rows) => XLSX.utils.aoa_to_sheet(rows);
const book = (sheets) => { const wb = XLSX.utils.book_new(); for (const [n, r] of sheets) XLSX.utils.book_append_sheet(wb, sheet(r), n); return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }); };

test("a title block above the table: the header row is found by its meaning", () => {
  const t = inspectBomSheet(sheet([["NEMR ELECTRICALS"], ["BILL OF MATERIALS"], [], ["Sr. No.", "Material Code", "Description", "Req. Qty", "Unit"], [1, "A-1", "Steel", 2, "KG"]]));
  assert.equal(t.suitable, true);
  assert.equal(t.headerRow, 4);
  assert.equal(t.columns.sku, "Material Code");
  assert.equal(t.columns.quantity, "Req. Qty", "Sr. No. is never the quantity");
  assert.equal(t.rows[0].__row, 5);
});

test("a cover sheet first: the sheet with the BOM table is chosen", () => {
  const p = parseWorkbook(book([["Cover", [["Drawing set"], ["Rev 2"]]], ["Parts", [["Part No", "Description", "Qty"], ["A-1", "Steel", 3]]]]));
  assert.equal(p.sheet, "Parts");
  assert.equal(p.headerRow, 1);
});

test("no table anywhere: one clear message naming the sheets", () => {
  assert.throws(() => parseWorkbook(book([["Notes", [["hello"], ["world"]]]])), /No sheet has a BOM table.*Sheets: Notes/);
});


test("SS and Clean Room route separately in both verified catalogues", () => {
  const national = "national-fixture", first = "first-fixture";
  const owners={national,nemr:first};
  for(const plant of [national,first]){
    assert.equal(shopfloorOf({plant,category:"SS"},owners).key,"SS");
    assert.equal(shopfloorOf({plant,category:"Clean Room"},owners).key,"CLEAN_ROOM");
    assert.equal(groupOf({plant,category:"Clean Room"},owners).letter,"CLEAN_ROOM");
  }
  assert.equal(shopfloorOf({plant:"unrelated",category:"SS"},owners).key,"OTHER");
  assert.equal(shopfloorOf({category:"Clean Room"},owners).key,"OTHER");
  assert.equal(shopfloorOf({plant:national,name:"SS pipe"},owners).key,"OTHER");
  assert.equal(shopfloorOf({plant:first,category:"Transformer"},owners).key,"TRANSFORMER");
});
