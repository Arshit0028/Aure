#!/usr/bin/env node
/**
 * Splitting the two masters, once.
 *
 * The Item Master and the Product Master share a collection — deliberately,
 * because every BOM component, stock balance, quotation line and ledger row
 * points at Item, and a parallel Product collection would be two records that
 * have to agree and never do.
 *
 * What they do not share is a screen. `isProduct` is the flag that tells them
 * apart, and it defaults to false, which means that until this runs the Product
 * Master is empty and every row is a material.
 *
 * This decides which existing rows are products. It is a one-time migration,
 * safe to run twice, and it changes nothing else — no flags that govern what
 * may be done with a row, only which catalogue it appears in.
 *
 *   node src/seed/splitCatalogues.js            # show what it would do
 *   node src/seed/splitCatalogues.js --apply    # do it
 *   node src/seed/splitCatalogues.js --apply --types FG,SPARE
 */

import mongoose from "mongoose";
import { env } from "../config/env.js";
import { Item, Bom } from "../models/index.js";

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const typesArg = args.find((a) => a.startsWith("--types="))?.split("=")[1];

/*
 * What counts as a product, in order of how confident we can be:
 *
 *   1. anything with a BOM — production builds it, so it is a product by
 *      definition, whatever its type says
 *   2. anything already marked saleable or manufactured — somebody decided
 *   3. finished goods, which is what FG means
 *
 * Raw materials, consumables and WIP are left alone. A plant that sells spares
 * over the counter passes --types=FG,SPARE and gets those too; that is a
 * commercial fact about the plant and not something to guess.
 */
const DEFAULT_TYPES = ["FG"];
const TYPES = typesArg ? typesArg.split(",").map((t) => t.trim().toUpperCase()) : DEFAULT_TYPES;

async function main() {
  await mongoose.connect(env.mongoUri);
  console.log(`\nConnected to ${mongoose.connection.name}\n`);

  const withBom = await Bom.distinct("item");
  const bomIds = new Set(withBom.map(String));

  const all = await Item.find({})
    .select("sku name type isProduct isSaleable isManufactured productStatus")
    .lean();

  const reasons = new Map();
  for (const item of all) {
    if (item.isProduct) continue;
    if (bomIds.has(String(item._id))) reasons.set(String(item._id), "has a BOM");
    else if (item.isSaleable) reasons.set(String(item._id), "already marked saleable");
    else if (item.isManufactured) reasons.set(String(item._id), "already marked manufactured");
    else if (TYPES.includes(item.type)) reasons.set(String(item._id), `type is ${item.type}`);
  }

  const promoting = all.filter((i) => reasons.has(String(i._id)));
  const staying = all.filter((i) => !reasons.has(String(i._id)) && !i.isProduct);
  const already = all.filter((i) => i.isProduct);

  console.log(`Items in the collection    ${all.length}`);
  console.log(`Already products           ${already.length}`);
  console.log(`Would become products      ${promoting.length}`);
  console.log(`Stay as materials          ${staying.length}\n`);

  if (promoting.length) {
    console.log("Becoming products:");
    const byReason = {};
    for (const item of promoting) {
      const r = reasons.get(String(item._id));
      (byReason[r] ||= []).push(item);
    }
    for (const [reason, items] of Object.entries(byReason)) {
      console.log(`\n  ${reason} — ${items.length}`);
      for (const i of items.slice(0, 12)) console.log(`    ${i.sku.padEnd(20)} ${i.name}`);
      if (items.length > 12) console.log(`    … and ${items.length - 12} more`);
    }
    console.log("");
  }

  /* The count that matters for the other screen: a material master that still
     has ten thousand rows after this has not really been separated. */
  const byType = staying.reduce((acc, i) => {
    acc[i.type] = (acc[i.type] || 0) + 1;
    return acc;
  }, {});
  console.log("Staying in the Item Master, by type:");
  for (const [t, n] of Object.entries(byType).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(n).padStart(6)}  ${t}`);
  }

  if (!APPLY) {
    console.log(
      `\nNothing written. Re-run with --apply to make the change.` +
      (TYPES.length === 1
        ? `\nSelling spares over the counter? Add them: --apply --types=FG,SPARE\n`
        : "\n"),
    );
    await mongoose.disconnect();
    return;
  }

  const ids = promoting.map((i) => i._id);
  if (ids.length) {
    /* productStatus is only seeded where it is missing — a product somebody has
       already activated must not be knocked back to draft by a migration. */
    await Item.updateMany({ _id: { $in: ids } }, { $set: { isProduct: true } });
    await Item.updateMany(
      { _id: { $in: ids }, productStatus: { $in: [null, undefined, ""] } },
      { $set: { productStatus: "DRAFT" } },
    );
  }

  console.log(`\n${ids.length} item(s) are now products.\n`);
  console.log("They are drafts and not yet quotable — `isSaleable` is a separate");
  console.log("decision and stays where it was. Open the Product Master and mark");
  console.log("the ones Sales should be able to quote.\n");

  await mongoose.disconnect();
}

main().catch((err) => {
  console.error("\nsplitCatalogues failed:", err.message, "\n");
  process.exit(1);
});
