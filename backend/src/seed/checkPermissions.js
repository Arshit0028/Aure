/**
 * Permission coverage audit.
 *
 *   node src/seed/checkPermissions.js
 *
 * Walks the mounted route tree, collects every permission the API demands, and
 * checks each one against the role templates. Needs no database — it reads the
 * Express app and `ROLE_TEMPLATES`, both of which are code.
 *
 * It exists because permission bugs are silent in the direction that matters.
 * A route demanding a permission no role grants works perfectly for the
 * administrator who wrote it and 403s for everyone else, with an error message
 * that says "forbidden" and not "nobody in this plant has ever been able to do
 * this". The notification layer has the same failure more quietly still: an
 * approval request mailed to the holders of a permission nobody holds is mailed
 * to nobody, and no error is raised anywhere.
 *
 * Exits non-zero when something is wrong, so it can sit in CI.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ROLE_TEMPLATES,
  ALL_PERMISSIONS,
  expand,
  rolesWith,
  MODULE_META,
} from "../utils/permissions.js";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Every permission string the API demands, read from the source.
 *
 * The obvious approach — walk `app._router` and inspect the handlers — does not
 * work, and fails quietly enough to be worth warning about. `requirePermission`
 * returns a closure; its arguments live in the closure scope, not in the
 * function body, so `toString()` on the mounted middleware shows the wrapper and
 * none of the keys. The first version of this script reported two permissions
 * for the whole API and declared coverage complete.
 *
 * Reading the files finds all of them, needs no app boot, and is fast.
 */
function collectFromSource(dir = join(SRC, "modules")) {
  const found = new Set();

  const walk = (path) => {
    for (const entry of readdirSync(path)) {
      const full = join(path, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.endsWith(".js")) continue;

      const text = readFileSync(full, "utf8");
      for (const call of text.matchAll(/requirePermission\(([^)]*)\)/g)) {
        for (const m of call[1].matchAll(/'([a-z]+\.[a-z]+)'/g)) {
          if (ALL_PERMISSIONS.includes(m[1])) found.add(m[1]);
        }
      }
      /* crudRouter takes `module: 'purchase'` and derives `<module>.<action>`
         from it, so those guards never spell the key out. */
      for (const m of text.matchAll(/module:\s*'([a-z]+)'/g)) {
        for (const a of ["read", "create", "update", "delete"]) {
          const key = `${m[1]}.${a}`;
          if (ALL_PERMISSIONS.includes(key)) found.add(key);
        }
      }
    }
  };

  walk(dir);
  return [...found];
}

function main() {
  const demanded = collectFromSource();

  const problems = [];

  console.log(`\nPermissions demanded by the API: ${demanded.length}\n`);

  /* 1. Demanded but granted to nobody except the administrator. */
  const adminOnly = demanded.filter(
    (p) => rolesWith(p).filter((r) => r !== "ADMIN").length === 0,
  );

  /* Deletion is administrator-only by design across every module, and that is a
     deliberate choice rather than an oversight: a plant with an append-only
     stock ledger and an append-only audit log should not hand out `delete` to a
     desk. Reported, not failed on. Anything *else* reaching only the
     administrator is a hole — some desk cannot do its job. */
  const byDesign = (p) =>
    p.endsWith(".delete") || p.startsWith("admin.") || p.startsWith("ai.");
  const expected = adminOnly.filter(byDesign);
  const unexpected = adminOnly.filter((p) => !byDesign(p));

  if (expected.length) {
    console.log(
      `Administrator-only by design (${expected.length}): ${expected.join(", ")}\n`,
    );
  }

  if (unexpected.length) {
    problems.push("admin-only");
    console.log(
      "Granted to ADMIN only, and should not be — every other role gets a 403:",
    );
    for (const p of unexpected)
      console.log(`  ${p}  (demanded by a route, held by no desk role)`);
    console.log("");
  }

  /* 2. Granted by a role but demanded by nothing. Dead grants are not dangerous,
        but they make a role look more capable than it is on the roles screen. */
  const granted = new Set();
  for (const perms of Object.values(ROLE_TEMPLATES)) {
    if (perms.includes("*")) continue;
    for (const p of expand(perms)) granted.add(p);
  }
  const unused = [...granted].filter((p) => !demanded.includes(p)).sort();
  if (unused.length) {
    console.log(
      `Granted by a role but demanded by no route (${unused.length}):`,
    );
    const byModule = {};
    for (const p of unused) {
      const [m] = p.split(".");
      (byModule[m] ||= []).push(p.split(".")[1]);
    }
    for (const [m, actions] of Object.entries(byModule)) {
      console.log(
        `  ${(MODULE_META[m]?.label || m).padEnd(16)} ${actions.join(", ")}`,
      );
    }
    console.log("");
  }

  /* 3. Roles that can raise a document and approve it themselves. The whole
        point of an approval gate is that someone else looks at it. */
  const selfApproving = [];
  for (const [role, perms] of Object.entries(ROLE_TEMPLATES)) {
    if (role === "ADMIN") continue;
    const set = expand(perms);
    for (const p of set) {
      if (!p.endsWith(".approve")) continue;
      const mod = p.split(".")[0];
      if (set.has(`${mod}.create`))
        selfApproving.push(`${role} can both raise and approve in ${mod}`);
    }
  }
  if (selfApproving.length) {
    console.log("Roles that approve their own work:");
    for (const s of selfApproving) console.log(`  ${s}`);
    console.log(
      "  (Legitimate for a small plant, but it should be a deliberate choice.)\n",
    );
  }

  /* 4. Who approves what — the table someone always asks for. */
  console.log("Approvers by module:");
  for (const p of demanded.filter((x) => x.endsWith(".approve")).sort()) {
    const holders = rolesWith(p).filter((r) => r !== "ADMIN");
    console.log(`  ${p.padEnd(22)} ${holders.join(", ") || "*** NOBODY ***"}`);
  }

  console.log("");
  if (problems.length) {
    console.log("FAILED — see above.\n");
    process.exit(1);
  }
  console.log(
    "Coverage is complete: every permission the API demands is held by a real role.\n",
  );
  process.exit(0);
}

main();
