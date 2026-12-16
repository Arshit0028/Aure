/** Catch undefined identifiers before Vite emits a bundle (Vite transpiles JSX
 * successfully even when a variable will throw ReferenceError in the browser).
 * Keep the explicit browser-global allowlist small; do NOT whitelist app variables.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const { parseSync, traverse } = createRequire(import.meta.url)("@babel/core");
const root = fileURLToPath(new URL("../src", import.meta.url));
const globals = new Set([
  "__PUSH_CONFIGURED__", // injected by vite.config.js
  "AbortController", "alert", "Array", "atob", "Blob", "Boolean", "btoa",
  "clearInterval", "clearTimeout", "console", "crypto", "CustomEvent", "Date",
  "decodeURIComponent", "document", "encodeURIComponent", "Error", "fetch", "File",
  "FormData", "globalThis", "Image", "Infinity", "Intl", "JSON", "localStorage",
  "Map", "Math", "NaN", "navigator", "Number", "Object", "Promise", "requestAnimationFrame",
  "ResizeObserver", "sessionStorage", "Set", "setInterval", "setTimeout", "String",
  "structuredClone", "Symbol", "TextEncoder", "Uint8Array", "undefined", "URL",
  "URLSearchParams", "window",
]);
const failures = [];
let count = 0;
function scan(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const filename = path.join(dir, entry.name);
    if (entry.isDirectory()) { scan(filename); continue; }
    if (!/\.jsx?$/.test(filename)) continue;
    count++;
    const relative = path.relative(root, filename);
    try {
      const ast = parseSync(fs.readFileSync(filename, "utf8"), {
        filename, sourceType: "module", configFile: false, babelrc: false,
        parserOpts: { plugins: ["jsx"] },
      });
      traverse(ast, {
        ReferencedIdentifier(p) {
          const name = p.node.name;
          if (!globals.has(name) && !p.scope.hasBinding(name, { noGlobals: true })) {
            failures.push(relative + ":" + p.node.loc.start.line + ": unresolved identifier " + name);
          }
        },
      });
    } catch (err) { failures.push(relative + ": " + err.message); }
  }
}
scan(root);
if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
} else {
  console.log("Frontend binding check passed for " + count + " JavaScript/JSX files.");
}
