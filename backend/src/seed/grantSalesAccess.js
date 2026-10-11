import mongoose from "mongoose";
import { SALES_ROLE_PRESETS } from "../config/salesPermissions.js";
import { pickField, describeSchema } from "./schemaSafe.js";

/**
 * Grants sales v2 permissions to the roles this repo already has.
 *
 * The sales module ships seven role presets of its own, but your seed created a different
 * twelve — SALES rather than SALESPERSON, ACCOUNTS rather than FINANCE, PRODUCTION_PLANNER
 * rather than PRODUCTION. Creating a parallel set would leave every existing user attached
 * to the wrong one, so this maps the presets onto your codes instead and merges the keys in.
 *
 *   node src/seed/grantSalesAccess.js                    map every role below
 *   node src/seed/grantSalesAccess.js --user sales@factory.local SALES_MANAGER
 *   node src/seed/grantSalesAccess.js --cleanup          remove the unused duplicate roles
 *   node src/seed/grantSalesAccess.js --list             show roles and their sales key count
 *
 * RE-RUN THIS AFTER EVERY `npm run seed`. Your seed sets `permissions` with
 * findOneAndUpdate, which replaces the array wholesale — it will wipe these keys out again.
 */

/**
 * Your role code → the sales preset whose permission set fits it.
 *
 * SALES maps to SALES_MANAGER rather than SALESPERSON deliberately: it is the only sales
 * role you have, so it needs to both raise quotations and be a plausible owner. Approval
 * still lands on MANAGEMENT and ACCOUNTS, and nobody can approve their own document.
 */
export const ROLE_MAP = {
  ADMIN: "ADMIN",
  MANAGEMENT: "MANAGEMENT",
  SALES: "SALES_MANAGER",
  ACCOUNTS: "FINANCE",
  PRODUCTION_PLANNER: "PRODUCTION",
  PRODUCTION_OPERATOR: "PRODUCTION",
  STORE: "STORE",
  DISPATCH: "STORE",
};

/** Roles that get read-only sight of the funnel so they can trace a job back to its order. */
export const VIEWER_ROLES = [
  "QUALITY",
  "DESIGN_ENGINEERING",
  "PURCHASE",
  "MAINTENANCE",
];

const VIEWER_KEYS = [
  "sales.lead.view",
  "sales.quotation.view",
  "sales.order.view",
  "sales.handoff.view",
  "sales.attachment.view",
];

/** Roles my seed created that duplicate yours and have nobody attached to them. */
const DUPLICATE_CODES = [
  "SALESPERSON",
  "SALES_MANAGER",
  "FINANCE",
  "PRODUCTION",
];

function permissionsFor(presetCode) {
  const preset = SALES_ROLE_PRESETS.find((p) => p.code === presetCode);
  if (!preset) throw new Error(`No sales preset called ${presetCode}.`);
  return preset.permissions;
}

async function mergeInto(role, keys, permField) {
  const before = (role[permField] || []).length;
  const existing = new Set((role[permField] || []).map(String));
  const merged = [...(role[permField] || [])];
  for (const key of keys) if (!existing.has(key)) merged.push(key);

  if (merged.length === before) return 0;
  role[permField] = merged;
  await role.save();
  return merged.length - before;
}

export async function grantAll() {
  const Role = mongoose.model("Role");
  const permField = pickField(Role, [
    "permissions",
    "perms",
    "permissionKeys",
    "grants",
  ]);
  if (!permField) {
    console.error(
      "[grant] Role schema has no permissions field. Seen — " +
        describeSchema(Role),
    );
    return 0;
  }

  let touched = 0;

  for (const [roleCode, presetCode] of Object.entries(ROLE_MAP)) {
    const role = await Role.findOne({ code: roleCode });
    if (!role) {
      console.warn(`[grant] role ${roleCode} not found — skipped`);
      continue;
    }
    const added = await mergeInto(role, permissionsFor(presetCode), permField);
    console.log(
      `[grant] ${roleCode.padEnd(20)} ← ${presetCode.padEnd(14)} +${added} key(s), ${role[permField].length} total`,
    );
    touched += 1;
  }

  for (const roleCode of VIEWER_ROLES) {
    const role = await Role.findOne({ code: roleCode });
    if (!role) continue;
    const added = await mergeInto(role, VIEWER_KEYS, permField);
    console.log(
      `[grant] ${roleCode.padEnd(20)} ← view only     +${added} key(s)`,
    );
    touched += 1;
  }

  console.log(
    "\n[grant] Sign out and back in — the token may carry a cached permission set.",
  );
  console.log(
    "[grant] Re-run this after every `npm run seed`; that seed replaces role.permissions.\n",
  );
  return touched;
}

/** Attaches one preset to one user's roles, for a person who needs more than their role gives. */
export async function grantUser(email, presetCode = "SALES_MANAGER") {
  const User = mongoose.model("User");
  const Role = mongoose.model("Role");
  const permField = pickField(Role, [
    "permissions",
    "perms",
    "permissionKeys",
    "grants",
  ]);

  const user = await User.findOne({ email }).lean();
  if (!user) throw new Error(`No user with email ${email}.`);

  const roleIds = []
    .concat(user.roles || [])
    .concat(user.role || [])
    .filter(Boolean);
  if (!roleIds.length) throw new Error(`${email} has no role attached.`);

  const roles = await Role.find({ _id: { $in: roleIds } });
  for (const role of roles) {
    const added = await mergeInto(role, permissionsFor(presetCode), permField);
    console.log(`[grant] ${email} → role ${role.code}: +${added} key(s)`);
  }
  return roles.length;
}

/**
 * Removes the four roles the sales seed created that duplicate yours. Refuses to touch any
 * role that has a user attached, because an empty-looking role in a live system is usually
 * someone's access rather than a leftover.
 */
export async function cleanupDuplicates() {
  const Role = mongoose.model("Role");
  const User = mongoose.model("User");
  let removed = 0;

  for (const code of DUPLICATE_CODES) {
    const role = await Role.findOne({ code });
    if (!role) continue;

    const holders = await User.countDocuments({
      $or: [{ roles: role._id }, { role: role._id }],
    });
    if (holders > 0) {
      console.warn(
        `[grant] ${code} has ${holders} user(s) attached — left alone.`,
      );
      continue;
    }
    await Role.deleteOne({ _id: role._id });
    console.log(`[grant] removed unused duplicate role ${code}`);
    removed += 1;
  }
  return removed;
}

export async function listRoles() {
  const Role = mongoose.model("Role");
  const User = mongoose.model("User");
  const permField = pickField(Role, [
    "permissions",
    "perms",
    "permissionKeys",
    "grants",
  ]);

  const roles = await Role.find({}).lean();
  console.log("\nROLE                  SALES KEYS  TOTAL  USERS  ID");
  for (const r of roles.sort((a, b) =>
    String(a.code).localeCompare(String(b.code)),
  )) {
    const perms = r[permField] || [];
    const salesCount = perms.filter((p) =>
      String(p).startsWith("sales."),
    ).length;
    const holders = await User.countDocuments({
      $or: [{ roles: r._id }, { role: r._id }],
    });
    console.log(
      `${String(r.code || r.name).padEnd(22)}${String(salesCount).padStart(10)}` +
        `${String(perms.length).padStart(7)}${String(holders).padStart(7)}  ${r._id}`,
    );
  }
  console.log("");
}

export default grantAll;

if (process.argv[1]?.endsWith("grantSalesAccess.js")) {
  const uri =
    process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/factory-erp";
  await mongoose.connect(uri);
  await import("../models/index.js").catch(() => {});
  await import("../models/salesCrm.js");
  (await import("../models/salesUpgrade.js")).default();

  const args = process.argv.slice(2);
  try {
    if (args.includes("--list")) await listRoles();
    else if (args.includes("--cleanup")) await cleanupDuplicates();
    else if (args.includes("--user")) {
      const i = args.indexOf("--user");
      await grantUser(args[i + 1], args[i + 2] || "SALES_MANAGER");
    } else {
      await grantAll();
    }
  } catch (err) {
    console.error(`[grant] ${err.message}`);
  }
  await mongoose.disconnect();
}
