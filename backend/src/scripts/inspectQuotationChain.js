/**
 * Dumps the revision chain fields for one quotation, as the running application sees them.
 *
 * Runs applySalesUpgrade() first — without it this reports the pre-upgrade schema, which is
 * not what the server has and led to a wrong diagnosis once already.
 *
 * Shows each field twice: hydrated through the model, and raw from the collection. Where the
 * two disagree, strict mode is dropping the path. Where both are absent, the value was never
 * written.
 */

import "dotenv/config";
import mongoose from "mongoose";
import "../models/index.js";
import applySalesUpgrade from "../models/salesUpgrade.js";

const MONGO_URI =
  process.env.MONGO_URI ||
  process.env.MONGODB_URI ||
  "mongodb://127.0.0.1:27017/factory_erp";

const NUMBER = process.argv[2] || "QT/2026/00022";

const FIELDS = [
  "number",
  "revisionNo",
  "rootQuotation",
  "revisionOf",
  "isLatestRevision",
  "supersededBy",
  "status",
  "customerDecision",
  "isLocked",
  "deletedAt",
];

const show = (v) =>
  v === undefined ? "(undefined)" : v === null ? "null" : String(v);

async function run() {
  await mongoose.connect(MONGO_URI);
  applySalesUpgrade();

  const Quotation = mongoose.model("Quotation");
  console.log(
    `schema paths after upgrade: ${Object.keys(Quotation.schema.paths).length}`,
  );
  console.log(
    `rootQuotation declared: ${Boolean(Quotation.schema.path("rootQuotation"))}`,
  );
  console.log(
    `isLatestRevision declared: ${Boolean(Quotation.schema.path("isLatestRevision"))}\n`,
  );

  /* The whole family: this number and anything whose number starts with it. */
  const raws = await Quotation.collection
    .find({
      number: new RegExp(`^${NUMBER.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}`),
    })
    .toArray();

  if (!raws.length) {
    console.log(`no quotation matching ${NUMBER}`);
    await mongoose.disconnect();
    return;
  }

  for (const raw of raws) {
    const doc = await Quotation.findById(raw._id);
    console.log(`--- ${raw.number}  (${raw._id})`);
    for (const f of FIELDS) {
      const hydrated = show(doc?.[f]);
      const stored = show(raw[f]);
      const flag = hydrated !== stored ? "   <-- MISMATCH" : "";
      console.log(
        `  ${f.padEnd(18)} model=${hydrated.padEnd(28)} db=${stored}${flag}`,
      );
    }

    /* Exactly the query the acceptance guard runs. */
    const chainId = raw.rootQuotation || raw._id;
    const newer = await Quotation.collection
      .find({
        $or: [{ rootQuotation: chainId }, { _id: chainId }],
        _id: { $ne: raw._id },
        revisionNo: { $gt: raw.revisionNo ?? 0 },
        status: { $ne: "CANCELLED" },
        deletedAt: null,
      })
      .project({ number: 1, revisionNo: 1 })
      .toArray();

    console.log(`  chainId ${chainId}`);
    console.log(
      `  newer revisions found: ${newer.length}${newer.length ? " -> " + newer.map((n) => n.number).join(", ") : ""}`,
    );
    console.log(`  guard verdict: ${newer.length ? "REFUSE" : "ALLOW"}\n`);
  }

  await mongoose.disconnect();
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
