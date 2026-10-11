import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Mounts procure-to-pay control in app.js: one import, one call.
 *
 *   node src/seed/patchAppProcurement.js
 *
 * The call goes right after installBusinessDocuments(app) — or, without it,
 * after installSalesLifecycle(app). Both run early, before the /api/store and
 * /api/purchase routers, which is where these checks must sit.
 * Backs up app.js, changes nothing if no anchor is found, restores if the
 * result does not parse, safe to run twice.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const file = path.resolve(here, '../app.js');
let code = fs.readFileSync(file, 'utf8');
if (code.includes('installProcurementControl')) { console.log('✔ app.js already mounts procurement control.'); process.exit(0); }

let call = /^([ \t]*)installBusinessDocuments\(\s*app\s*\);?[^\n]*$/m.exec(code) || /^([ \t]*)installSalesLifecycle\(\s*app\s*\);?[^\n]*$/m.exec(code);
const imp = /^import\s*\{[^}]*\b(installBusinessDocuments|installSalesLifecycle)\b[^}]*\}\s*from\s*(["'])[^"']+\2;?[^\n]*$/m.exec(code);
if (!call || !imp) {
  console.error('✘ Not changed — app.js calls neither installBusinessDocuments(app) nor installSalesLifecycle(app).\n  Add by hand, before the /api routers:\n\n    import { installProcurementControl } from "./modules/procurement/install.js";\n    installProcurementControl(app);\n');
  process.exit(1);
}
const q = imp[2];
const ind = call[1];
const callEnd = call.index + call[0].length;
code = `${code.slice(0, callEnd)}

${ind}/*
${ind}  Procure-to-pay control (/api/procurement): receipts checked against the PO,
${ind}  incoming QC before stock, short-close, three-way invoice match. Its checks
${ind}  sit in front of the /api/store and /api/purchase routes, so it goes here.
${ind}*/
${ind}installProcurementControl(app);${code.slice(callEnd)}`;
const impEnd = imp.index + imp[0].length;
code = `${code.slice(0, impEnd)}\nimport { installProcurementControl } from ${q}./modules/procurement/install.js${q};${code.slice(impEnd)}`;

const backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
fs.copyFileSync(file, backup);
fs.writeFileSync(file, code);
try { execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' }); } catch (e) {
  fs.copyFileSync(backup, file);
  console.error(`✘ Patched app.js did not parse; original restored.\n${e.stderr?.toString() || e.message}`);
  process.exit(1);
}
console.log(`✔ app.js — procurement control mounted.\n  backup: ${path.basename(backup)}\n  Restart the backend; the boot log prints "[procurement] mounted …".`);
