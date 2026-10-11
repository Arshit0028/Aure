/**
 * Reports which paths the sales module writes that the Quotation schema does not declare.
 *
 * Mongoose's strict mode drops an unknown path on write and does not hydrate it on read,
 * both silently. The sales module extends a Quotation model this repo already owned, so any
 * field it sets that was never added to that schema vanishes twice over: the write is
 * discarded, and the read comes back undefined even when the value is sitting in the
 * collection.
 *
 * That is how rootQuotation went missing, and how a quotation with isLatestRevision:true in
 * MongoDB was refused as superseded on every acceptance attempt.
 *
 * Read-only. Run it before changing anything.
 */

import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import mongoose from "mongoose";

const MONGO_URI =
  process.env.MONGO_URI ||
  process.env.MONGODB_URI ||
  "mongodb://127.0.0.1:27017/factory-erp";

/** Every path quotationService.js, the routes and the PDF pipeline assign. */
const REQUIRED = [
  // revision chain — the group that broke acceptance
  "rootQuotation",
  "revisionNo",
  "revisionOf",
  "isLatestRevision",
  "supersededBy",
  "supersededAt",
  "revisionReason",
  "revisionRequestedBy",
  "revisionDiff",
  "revisionSummary",
  "duplicatedFrom",
  // immutability
  "isLocked",
  "lockedAt",
  "lockedBy",
  "lockReason",
  "contentHash",
  // customer decision
  "customerDecision",
  "decisionAt",
  "latestResponse",
  "customerPoNumber",
  "customerPoDate",
  // correspondence
  "sentAt",
  "sentBy",
  "lastEmail",
  "emailCount",
  "firstOpenedAt",
  "openCount",
  // pdf
  "pdfFile",
  "pdfGeneratedAt",
  "pdfPageCount",
  "pdfContentHash",
  // commercial
  "taxableValue",
  "cgstTotal",
  "sgstTotal",
  "igstTotal",
  "taxTotal",
  "freightCharges",
  "packingCharges",
  "otherCharges",
  "roundOff",
  "grandTotal",
  "amountInWords",
  "placeOfSupply",
  "bankAccount",
  "termsTemplate",
  "warrantyTerms",
  "terms",
  // downstream links
  "salesOrder",
  "proformaInvoice",
  // housekeeping
  "statusHistory",
  "attachments",
  "deletedAt",
  "deletedBy",
  "cancelledAt",
  "cancelledBy",
  "cancelReason",
  "owner",
  "updatedBy",
];

/**
 * Where the model files live, tried in order.
 *
 * Importing one model file by name was not enough: Quotation is registered somewhere other
 * than salesCrm.js, which produced MissingSchemaError rather than a useful report. Loading
 * the whole directory means this script does not need to know which file owns which model —
 * the same knowledge gap that let the sales module write to a schema it did not define.
 */
const MODEL_DIRS = ["../models", "../../models", "./models"]
  .map((rel) => path.resolve(import.meta.dirname, rel))
  .filter((dir) => fs.existsSync(dir));

/** Every .js file under a models directory, one level of nesting included. */
function modelFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...modelFiles(full));
    else if (/\.(js|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

async function loadModels() {
  if (!MODEL_DIRS.length) {
    console.error(
      "No models directory found next to this script. Set MODEL_DIRS by hand.",
    );
    process.exit(1);
  }

  const files = MODEL_DIRS.flatMap(modelFiles);
  let failed = 0;

  for (const file of files) {
    try {
      await import(pathToFileURL(file).href);
    } catch (error) {
      /* A model file that will not import is worth naming — it may be the one that owns
       * Quotation, in which case everything below is measuring the wrong thing. */
      failed += 1;
      console.warn(`  could not load ${path.basename(file)}: ${error.message}`);
    }
  }

  console.log(
    `loaded ${files.length - failed}/${files.length} model file(s) from ${MODEL_DIRS.join(", ")}; ` +
      `registry holds ${Object.keys(mongoose.models).length} model(s)`,
  );
}

async function run() {
  await mongoose.connect(MONGO_URI);
  await loadModels();

  if (!mongoose.models.Quotation) {
    console.error('\nNothing registered a model named "Quotation".');
    console.error(
      'Find the file that does:  grep -rn "model(.Quotation." src/',
    );
    console.error(
      "then add its directory to MODEL_DIRS at the top of this script.",
    );
    await mongoose.disconnect();
    process.exit(1);
  }

  const Quotation = mongoose.model("Quotation");
  const schema = Quotation.schema;

  const declared = (p) => Boolean(schema.path(p) || schema.nested?.[p]);
  const missing = REQUIRED.filter((p) => !declared(p));

  console.log(`\ndatabase: ${mongoose.connection.name}`);
  console.log(
    `Quotation schema: ${Object.keys(schema.paths).length} paths, strict = ${schema.options.strict}`,
  );

  if (!missing.length) {
    console.log(
      "\nEvery path the sales module writes is declared. The schema is not the problem.",
    );
  } else {
    console.log(
      `\n${missing.length} path(s) written by the sales module but NOT on the schema:`,
    );
    for (const p of missing) console.log(`  ${p}`);
    console.log("\nThese are dropped on save and read back as undefined.");
    console.log(
      "Add them to the Quotation schema before running the backfill, or the backfill",
    );
    console.log("will write values the application still cannot see.");
  }

  /*
   * The same fault from the other side: a field present in the collection but absent from
   * the schema. It looks correct in Compass and is invisible to the application.
   */
  const sample = await Quotation.collection.findOne(
    {},
    { projection: { _id: 0 } },
  );
  if (sample) {
    const undeclared = Object.keys(sample).filter(
      (k) => k !== "__v" && !declared(k),
    );
    if (undeclared.length) {
      console.log(
        `\nStored on documents but invisible to the application: ${undeclared.join(", ")}`,
      );
    }
  }

  const unrooted = await Quotation.collection.countDocuments({
    rootQuotation: { $in: [null, undefined] },
    deletedAt: null,
  });
  console.log(`\nQuotations with no rootQuotation: ${unrooted}`);

  await mongoose.disconnect();
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
