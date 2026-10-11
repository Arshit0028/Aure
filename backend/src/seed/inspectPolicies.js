import mongoose from "mongoose";

/**
 * Shows every sales approval policy as the engine actually sees it, and explains which one
 * a given amount would resolve to.
 *
 * Two things make approval behaviour surprising, and both are visible here:
 *
 *   1. A policy with zero steps auto-approves. That is intentional for the small-deal fast
 *      path, but it also happens accidentally when the seeded `steps` were stripped because
 *      your ApprovalPolicy.steps subschema does not match what the seed wrote. The two look
 *      identical from the outside — a quotation that approves itself instantly.
 *
 *   2. Priority beats value band. A high-priority conditional policy matches before any
 *      amount-based one.
 *
 *   node src/seed/inspectPolicies.js
 *   node src/seed/inspectPolicies.js 250000            what a 2.5 lakh quotation resolves to
 *   node src/seed/inspectPolicies.js 250000 SalesOrder
 */

export async function inspectPolicies(amount, documentType = "Quotation") {
  const Policy = mongoose.models.ApprovalPolicy;
  if (!Policy) {
    console.error("[policies] ApprovalPolicy model is not registered.");
    return;
  }

  console.log("\nAPPROVAL POLICY SUBSCHEMA");
  const stepPath = Policy.schema.path("steps");
  const stepFields = stepPath?.schema
    ? Object.keys(stepPath.schema.paths).filter((k) => k !== "_id")
    : null;
  console.log(
    stepFields
      ? `  steps[] declares: ${stepFields.join(", ")}`
      : "  steps is not a declared subschema — anything the seed wrote may have been dropped.",
  );
  console.log(
    `  policy declares: ${Object.keys(Policy.schema.paths)
      .filter((k) => k !== "__v")
      .join(", ")}`,
  );

  const all = await Policy.find({ module: "sales" })
    .sort({ documentType: 1, priority: -1 })
    .lean();

  console.log(`\nSALES POLICIES (${all.length})`);
  for (const p of all) {
    const steps = p.steps || [];
    const band = `${Number(p.minAmount || 0).toLocaleString("en-IN")} – ${
      p.maxAmount >= Number.MAX_SAFE_INTEGER
        ? "∞"
        : Number(p.maxAmount || 0).toLocaleString("en-IN")
    }`;
    const flag = steps.length === 0 ? "  ⚠ ZERO STEPS — auto-approves" : "";

    console.log(`\n  ${p.name}`);
    console.log(
      `    type ${p.documentType} · priority ${p.priority ?? 0} · band ${band}` +
        `${p.enabled === false ? " · DISABLED" : ""}${p.isActive === false ? " · INACTIVE" : ""}`,
    );
    console.log(`    steps: ${steps.length}${flag}`);
    for (const s of steps) {
      console.log(
        `      ${s.order}. ${s.name || "(unnamed)"} — ${s.approverType || "?"}` +
          `${s.role ? ` role ${s.role}` : ""}${s.slaHours ? ` · ${s.slaHours}h` : ""}`,
      );
    }
    if (p.condition?.field)
      console.log(
        `    condition: ${p.condition.field} ${p.condition.op} ${p.condition.value}`,
      );
  }

  if (amount == null) {
    console.log(
      "\nPass an amount to see what it would resolve to, e.g. node src/seed/inspectPolicies.js 250000\n",
    );
    return;
  }

  /* ------------------------- Resolution for one amount ------------------------ */

  const { resolvePolicy } = await import("../services/salesApprovals.js");
  const fake = {
    grandTotal: amount,
    subTotal: amount,
    discountTotal: 0,
    lines: [{}],
    revisionNo: 0,
    toObject() {
      return { ...this };
    },
  };

  const chosen = await resolvePolicy({ documentType, doc: fake });

  console.log("\n" + "=".repeat(70));
  console.log(
    `A ${documentType} worth ${Number(amount).toLocaleString("en-IN")} resolves to:`,
  );
  console.log("=".repeat(70));

  if (!chosen) {
    console.log("  NO POLICY MATCHED — the document auto-approves.");
    console.log("  Nothing covers that value band for this document type.");
  } else if (!chosen.steps?.length) {
    console.log(
      `  "${chosen.name}" — but it has ZERO STEPS, so the document auto-approves.`,
    );
    console.log(
      "  If that policy was meant to require sign-off, its steps were stripped on save.",
    );
  } else {
    console.log(`  "${chosen.name}" — ${chosen.steps.length} level(s):`);
    for (const s of chosen.steps) console.log(`    ${s.order}. ${s.name}`);
  }
  console.log("");
}

export default inspectPolicies;

if (process.argv[1]?.endsWith("inspectPolicies.js")) {
  const uri =
    process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/factory-erp";
  await mongoose.connect(uri);
  await import("../models/index.js").catch(() => {});
  await import("../models/salesCrm.js");
  (await import("../models/salesUpgrade.js")).default();

  const [amount, docType] = process.argv.slice(2);
  await inspectPolicies(amount ? Number(amount) : null, docType || "Quotation");
  await mongoose.disconnect();
}
