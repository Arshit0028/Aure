/**
 * Route check.
 *
 *   node src/seed/checkRoutes.js            list every mounted route
 *   node src/seed/checkRoutes.js workflow   only those matching a word
 *
 * Boots the app in memory and walks the router tree. No database, no port, no
 * requests — it reports what the code on this disk actually mounts.
 *
 * It exists because a 404 from the browser has two very different causes that
 * look identical: the route was never written, or the file was written but the
 * process is still running the previous version. This tells you which, and it
 * takes a second.
 */

import { createApp } from "../app.js";

/* The endpoints the plant-flow screens call. If one of these is missing, the
   screen that depends on it fails in a way that reads like a frontend bug. */
const REQUIRED = [
  ["POST", "/api/workflow/orders/:id/accept", "Accept button on the board"],
  [
    "POST",
    "/api/workflow/bom/extract",
    "BOM upload — read and match the spreadsheet",
  ],
  [
    "POST",
    "/api/workflow/orders/:orderId/bom",
    "BOM upload — commit and open the work order",
  ],
  [
    "POST",
    "/api/workflow/orders/:orderId/work-orders",
    "Open work order directly",
  ],
  ["GET", "/api/workflow/orders", "The board"],
  ["GET", "/api/store/gate-entries", "Gate register"],
  ["POST", "/api/store/mro-issues", "MRO issues"],
  ["POST", "/api/store/gate-passes", "Gate passes"],
];

function collect(app) {
  const found = [];
  const walk = (stack, prefix = "") => {
    for (const layer of stack) {
      if (layer.route) {
        for (const method of Object.keys(layer.route.methods)) {
          found.push({
            method: method.toUpperCase(),
            path: prefix + layer.route.path,
          });
        }
      } else if (layer.name === "router" && layer.handle?.stack) {
        const src = layer.regexp?.source || "";
        const seg = src
          .replace("^\\/", "")
          .replace("\\/?(?=\\/|$)", "")
          .replace(/\\\//g, "/")
          .replace(/\$$/, "")
          .replace("(?=/|$)", "");
        walk(
          layer.handle.stack,
          prefix + (seg && seg !== "^/?$" ? `/${seg.replace(/^\//, "")}` : ""),
        );
      }
    }
  };
  walk(app._router?.stack || []);
  return found;
}

const app = createApp();
const routes = collect(app);
const filter = process.argv[2];

if (filter) {
  const hits = routes.filter(
    (r) =>
      r.path.includes(filter) ||
      r.method.toLowerCase() === filter.toLowerCase(),
  );
  console.log(`\n${hits.length} route(s) matching "${filter}":\n`);
  for (const r of hits) console.log(`  ${r.method.padEnd(6)} ${r.path}`);
}

console.log(`\nTotal mounted: ${routes.length}\n`);
console.log("Endpoints the plant-flow screens depend on:\n");

let missing = 0;
for (const [method, path, why] of REQUIRED) {
  const present = routes.some((r) => r.method === method && r.path === path);
  if (!present) missing += 1;
  console.log(
    `  ${present ? "ok     " : "MISSING"} ${method.padEnd(5)} ${path}`,
  );
  if (!present) console.log(`          └─ ${why}`);
}

console.log("");
if (missing) {
  console.log(
    `${missing} endpoint(s) are not mounted.\n\n` +
      "That is a file problem, not a runtime one — the code on this disk does not\n" +
      "contain them. Check the file each one lives in was actually replaced, then\n" +
      "restart the server. A 404 in the browser cannot tell you which of the two\n" +
      "went wrong; this can.\n",
  );
  process.exit(1);
}
console.log(
  "Every endpoint the screens call is mounted. If the browser still 404s,\nthe running process is older than these files — restart it.\n",
);
process.exit(0);
